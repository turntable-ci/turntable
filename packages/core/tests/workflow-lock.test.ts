import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PlanError,
  WORKFLOW_LOCK_FEATURE,
  WORKFLOW_LOCK_PATH,
  planJob,
  tarDirectory,
  type ActionRefResolver,
  type JobPlan,
} from "@turntable/act-runner";
import type { Db } from "../src/db";
import { MovedTagError, resolvePlanActions, type ResolvePlanOptions } from "../src/pins";
import { UnsafePathError } from "../src/run/safe-read";
import type { RepoIdentity } from "../src/pins/repo-identity";
import { seedWorld, type Tenant } from "./ops-helpers";

// The fixture: a workflow onboarded to a GitHub workflow lockfile, with a tag, a subpath action,
// a remote composite two levels deep (pinned by sha inside) and a local composite.
const FIX = join(import.meta.dir, "fixtures", "workflow-lock");
const WORKFLOW = await Bun.file(join(FIX, "ci.yml")).text();
const LOCK = await Bun.file(join(FIX, "actions.lock")).text();
const LOCAL_ACTION = await Bun.file(join(FIX, "notify-local.action.yml")).text();
const WF_PATH = ".github/workflows/ci.yml";

const SHA = (c: string) => c.repeat(40);

/** What a GitHub that agrees with the lock answers. */
const TAGS: Record<string, string> = {
  "actions/checkout@v5.1.0": SHA("1"),
  "actions/setup-node@v5.0.0": SHA("2"),
  "acme/tools@v2.3.0": SHA("3"),
  "acme/scan-action@v0.36.0": SHA("4"),
  "acme/notify@v1.0.0": SHA("7"),
};
const IDS: Record<string, RepoIdentity> = {
  "actions/checkout": { ownerId: 1001, repoId: 2001 },
  "actions/setup-node": { ownerId: 1001, repoId: 2002 },
  "acme/tools": { ownerId: 1002, repoId: 2003 },
  "acme/scan-action": { ownerId: 1002, repoId: 2004 },
  "acme/setup-scan": { ownerId: 1002, repoId: 2005 },
  "actions/cache": { ownerId: 1001, repoId: 2006 },
  "acme/notify": { ownerId: 1002, repoId: 2007 },
};
/** The locked commit of every action the job uses, by its `uses:`. */
const LOCKED: Record<string, string> = {
  "actions/checkout@v5.1.0": SHA("1"),
  "actions/setup-node@v5.0.0": SHA("2"),
  "acme/tools/lint@v2.3.0": SHA("3"),
  "acme/scan-action@v0.36.0": SHA("4"),
  [`acme/setup-scan@${SHA("5")}`]: SHA("5"),
  [`actions/cache@${SHA("6")}`]: SHA("6"),
  "acme/notify@v1.0.0": SHA("7"),
};

const tmp = mkdtempSync(join(tmpdir(), "tt-workflow-lock-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function actionTgz(name: string, yml: string, sub = ""): Promise<Uint8Array> {
  const top = `${name}-abc123`;
  const d = mkdtempSync(join(tmp, "t-"));
  const dir = join(d, top, sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "action.yml"), yml);
  return tarDirectory(d, [top]);
}
const composite = (...uses: string[]): string =>
  `name: c\nruns:\n  using: composite\n  steps:\n${uses.map((u) => `    - uses: ${u}\n`).join("")}    - shell: bash\n      run: echo hi\n`;
const nodeAction = "name: n\nruns:\n  using: node20\n  main: index.js\n";

const TARBALLS: Record<string, Uint8Array> = {
  [`actions/setup-node@${SHA("2")}`]: await actionTgz("setup-node", nodeAction),
  [`actions/setup-node@${SHA("9")}`]: await actionTgz("setup-node", nodeAction),
  [`acme/tools@${SHA("3")}`]: await actionTgz("tools", nodeAction, "lint"),
  [`acme/scan-action@${SHA("4")}`]: await actionTgz(
    "scan-action",
    composite(`acme/setup-scan@${SHA("5")}`),
  ),
  [`acme/setup-scan@${SHA("5")}`]: await actionTgz(
    "setup-scan",
    composite(`actions/cache@${SHA("6")}`),
  ),
  [`actions/cache@${SHA("6")}`]: await actionTgz("cache", nodeAction),
  [`acme/notify@${SHA("7")}`]: await actionTgz("notify", nodeAction),
};

let db: Db;
let a: Tenant;
beforeEach(async () => {
  ({ db, a } = await seedWorld());
});

interface World {
  tags?: Record<string, string>;
  ids?: Record<string, RepoIdentity>;
  lock?: string | undefined;
  workflowPath?: string;
}

function world(w: World = {}) {
  const tags = { ...TAGS, ...w.tags };
  const ids = { ...IDS, ...w.ids };
  const lock = "lock" in w ? w.lock : LOCK;
  const resolved: string[] = [];
  const identities: string[] = [];
  const files: Record<string, string | undefined> = {
    [WF_PATH]: WORKFLOW,
    ".github/actions/notify-local/action.yml": LOCAL_ACTION,
    [WORKFLOW_LOCK_PATH]: lock,
  };
  const readFile = (p: string): string | undefined => files[p];
  const base: ActionRefResolver = async (o, r, ref) => {
    resolved.push(`${o}/${r}@${ref}`);
    const sha = tags[`${o}/${r}@${ref}`];
    if (!sha) throw new PlanError("action ref", `cannot resolve ${o}/${r}@${ref}: HTTP 404`);
    return sha;
  };
  const warnings: string[] = [];
  const opts: ResolvePlanOptions = {
    db,
    scope: a.scope,
    klass: "protected",
    base,
    readFile,
    reachable: async () => true,
    repoIdentity: async (o, r) => (identities.push(`${o}/${r}`), ids[`${o}/${r}`]),
    fetchTarball: async (repo, sha) => {
      const t = TARBALLS[`${repo}@${sha}`];
      if (!t) throw new PlanError("nested-action", `no tarball for ${repo}@${sha}`);
      return t;
    },
    warn: (m) => warnings.push(m),
  };
  const plan = (): JobPlan =>
    planJob(WORKFLOW, "build", { workflowPath: w.workflowPath ?? WF_PATH, readFile });
  return { opts, plan, resolved, identities, warnings };
}

async function lockError(p: Promise<unknown>): Promise<PlanError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PlanError);
  expect((err as PlanError).feature).toBe(WORKFLOW_LOCK_FEATURE);
  return err as PlanError;
}

describe("a workflow onboarded to a lockfile", () => {
  test("the plan uses the locked sha for every action, nested composites included", async () => {
    const w = world();
    const plan = await resolvePlanActions(w.plan(), w.opts);
    const shas = Object.fromEntries(plan.actions.map((x) => [x.uses, x.sha]));
    expect(shas).toEqual(LOCKED);
    // act sees only the locked commits: the workflow and the local action are rewritten to them.
    const wf = plan.files.find((f) => f.path === WF_PATH)!.text;
    expect(wf).toContain(`actions/checkout@${SHA("1")}`);
    expect(wf).toContain(`actions/setup-node@${SHA("2")}`);
    expect(wf).toContain(`acme/tools/lint@${SHA("3")}`);
    expect(wf).toContain(`acme/scan-action@${SHA("4")}`);
    const local = plan.files.find((f) => f.path === ".github/actions/notify-local/action.yml")!;
    expect(local.text).toContain(`acme/notify@${SHA("7")}`);
    for (const sha of Object.values(LOCKED)) {
      expect(plan.argv.some((x) => x.includes(`@${sha}=`))).toBe(true);
    }
    // Every locked repository's ids were checked, once each.
    expect(new Set(w.identities)).toEqual(new Set(Object.keys(IDS)));
    expect(w.warnings).toEqual([]);
  });

  test("a tag that moved since the lock was written fails, naming both commits", async () => {
    const w = world({ tags: { "actions/setup-node@v5.0.0": SHA("9") } });
    const err = await lockError(resolvePlanActions(w.plan(), w.opts));
    expect(err.message).toBe(
      `actions/setup-node@v5.0.0 resolves to ${SHA("9")}, but ${WORKFLOW_LOCK_PATH} locks actions/setup-node@v5.0.0 to ${SHA("2")}; run \`gh actions-lock\` and commit the result if the change is intended`,
    );
  });

  test("a nested action whose sha disagrees with its locked entry fails", async () => {
    // The composite now names a cache commit the lock does not record under it.
    const lock = LOCK.replace(`'actions/cache@${SHA("6")}':`, `'actions/cache@${SHA("8")}':`)
      .replace(`- 'actions/cache@${SHA("6")}'`, `- 'actions/cache@${SHA("8")}'`)
      .replace(`commit: 'sha1-${SHA("6")}'`, `commit: 'sha1-${SHA("8")}'`);
    const w = world({ lock });
    const err = await lockError(resolvePlanActions(w.plan(), w.opts));
    expect(err.message).toContain(
      `actions/cache@${SHA("6")} is used by acme/setup-scan@${SHA("5")} but ${WORKFLOW_LOCK_PATH} does not lock it under that action`,
    );
  });

  test("an action the lock does not record for the workflow fails", async () => {
    const lock = LOCK.replace("    - 'acme/notify@v1.0.0'\n", "");
    const w = world({ lock });
    const err = await lockError(resolvePlanActions(w.plan(), w.opts));
    expect(err.message).toContain(
      `acme/notify@v1.0.0 is used by ${WF_PATH} but ${WORKFLOW_LOCK_PATH} does not lock it for that workflow`,
    );
  });

  test("a repository that is not the one locked (recreated or transferred) fails", async () => {
    const w = world({ ids: { "acme/tools": { ownerId: 1002, repoId: 9999 } } });
    const err = await lockError(resolvePlanActions(w.plan(), w.opts));
    expect(err.message).toContain("acme/tools is not the repository");
    const gone = world({ ids: { "acme/notify": undefined as unknown as RepoIdentity } });
    expect((await lockError(resolvePlanActions(gone.plan(), gone.opts))).message).toContain(
      "acme/notify is locked in",
    );
  });

  test("a lock it cannot honour fails before anything is resolved", async () => {
    const w = world({ lock: LOCK.replace("version: 'v0.0.3'", "version: 'v2.0.0'") });
    const err = await lockError(resolvePlanActions(w.plan(), w.opts));
    expect(err.message).toContain("is not a lockfile version Turntable reads");
    expect(w.resolved).toEqual([]);
  });

  test("a lock key that can never match refuses the plan before anything is resolved", async () => {
    const w = world({ lock: LOCK.replace(WF_PATH, "ci.yml") });
    const err = await lockError(resolvePlanActions(w.plan(), w.opts));
    expect(err.message).toContain("is not a workflow path");
    expect(w.resolved).toEqual([]);
  });

  test("a lock that is a symlink or too large is a policy refusal, not an infrastructure error", async () => {
    const w = world();
    const readFile = (p: string): string | undefined => {
      if (p === WORKFLOW_LOCK_PATH) throw new UnsafePathError(p, "is a symlink");
      return undefined;
    };
    const err = await lockError(resolvePlanActions(w.plan(), { ...w.opts, readFile }));
    expect(err.message).toContain(`${WORKFLOW_LOCK_PATH} cannot be read`);
    expect(err.message).toContain("is a symlink");
    expect(w.resolved).toEqual([]);
    // Any other read failure still propagates unchanged.
    const boom = (): never => {
      throw new Error("disk");
    };
    await expect(resolvePlanActions(w.plan(), { ...w.opts, readFile: boom })).rejects.toThrow(
      "disk",
    );
  });

  test("a whole-workflow job, planned under a generated path, is checked against the real one", async () => {
    const w = world({
      workflowPath: ".turntable/jobs/build.yml",
      tags: { "actions/setup-node@v5.0.0": SHA("9") },
    });
    await lockError(resolvePlanActions(w.plan(), { ...w.opts, lockWorkflowPath: WF_PATH }));
  });

  test("Turntable's own pins stay on top: a moved tag fails a protected run even when the lock agrees", async () => {
    const first = world();
    await resolvePlanActions(first.plan(), first.opts);
    // The tag moved and the lock was regenerated to follow it: the pin store still refuses.
    const lock = LOCK.replace(`commit: 'sha1-${SHA("2")}'`, `commit: 'sha1-${SHA("9")}'`);
    const moved = world({ lock, tags: { "actions/setup-node@v5.0.0": SHA("9") } });
    const err = await resolvePlanActions(moved.plan(), moved.opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MovedTagError);
  });

  test("the impostor check stays on top: a locked commit that only a fork has fails", async () => {
    const w = world();
    const err = await resolvePlanActions(w.plan(), {
      ...w.opts,
      reachable: async (_o, r) => r !== "setup-node",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlanError);
    expect((err as PlanError).feature).toBe("unreachable-sha");
  });
});

describe("a workflow the lockfile does not list", () => {
  test("runs without the lock, as on GitHub, and says so", async () => {
    const lock = LOCK.replace(`'${WF_PATH}':`, "'.github/workflows/other.yml':");
    const w = world({ lock, tags: { "actions/setup-node@v5.0.0": SHA("9") } });
    const plan = await resolvePlanActions(w.plan(), w.opts);
    expect(plan.actions.find((x) => x.uses === "actions/setup-node@v5.0.0")?.sha).toBe(SHA("9"));
    expect(w.warnings).toEqual([
      `${WORKFLOW_LOCK_PATH} does not list ${WF_PATH}, so its actions are not locked (as on GitHub, a workflow that is not onboarded runs without the lock)`,
    ]);
    expect(w.identities).toEqual([]);
  });

  test("a repository without a lockfile is unchanged", async () => {
    const w = world({ lock: undefined });
    const plan = await resolvePlanActions(w.plan(), w.opts);
    expect(plan.actions).toHaveLength(Object.keys(LOCKED).length);
    expect(w.warnings).toEqual([]);
  });
});
