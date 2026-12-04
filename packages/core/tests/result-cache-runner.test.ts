// The result cache in shadow mode at runner level (#870, slice 1): every job still runs in a
// sandbox, the shadow record gets the job's real conclusion, a second run of the same tree would
// have hit, and a project with the cache off records nothing. SQLite, with a fake provider and act.
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex, staticResolver, tarDirectory } from "@turntable/act-runner";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import { eq } from "drizzle-orm";
import {
  type Db,
  ensureLocalTenant,
  listAttempts,
  listJobs,
  listRuns,
  openDatabase,
  type Scope,
} from "../src/db";
import { putStoredSetting } from "../src/db/repos/settings";
import { setProjectSandboxSettings } from "../src/db/repos/project-settings";
import { putSandboxImage } from "../src/db/repos/sandbox-images";
import * as s from "../src/db/schema";
import { GithubClient, pollConfigSchema, pollRepo, type PollRepoConfig } from "../src/poll";
import { createActRunner, Scheduler } from "../src/scheduler";
import { resultCacheSetting } from "../src/settings/definitions";
import { storeTarget } from "../src/settings/resolve";
import { makeGithub } from "./github-stub";

setDefaultTimeout(30_000);

const tmp = mkdtempSync(join(tmpdir(), "tt-result-cache-"));
const world = new FakeWorld({ hostPaths: [tmp], exec: { tickSeconds: 1 } });
const opened: Db[] = [];
afterAll(() => {
  world.dispose();
  for (const d of opened) d.close();
  rmSync(tmp, { recursive: true, force: true });
});

const TREE = "7".repeat(40);
const DIGEST = `sha256:${createHash("sha256").update("img").digest("hex")}`;

const actScript = (result: string): string => String.raw`#!/bin/sh
J=""
while [ $# -gt 0 ]; do
  case "$1" in -j) J=$2; shift;; esac
  shift
done
printf '{"jobID":"%s","jobResult":"${result}","msg":"ok","time":"t"}\n' "$J"
`;

const CFG = (): PollRepoConfig =>
  pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode: "allowlist",
        prBaseline: false,
        authors: ["octocat"],
      },
    ],
  }).repos[0] as PollRepoConfig;

const DEFAULT_WF =
  "name: t\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";

describe("result cache shadow at runner level", () => {
  let db: Db;
  let scope: Required<Scope>;
  let root: string;
  beforeEach(async () => {
    db = openDatabase(":memory:");
    opened.push(db);
    scope = await ensureLocalTenant(db);
    root = join(mkdtempSync(join(tmp, "root-")), "tt");
    await putSandboxImage(db, {
      name: "snap-1",
      image: `ghcr.io/turntable-ci/default@${DIGEST}`,
      digest: DIGEST,
      source: "turntable",
      provider: "fake",
      state: "ready",
      registeredBy: "t",
      registeredAt: 1,
    });
    await setProjectSandboxSettings(db, scope, { sandboxSnapshot: "snap-1" });
  });

  const setMode = (mode: string) =>
    putStoredSetting(
      db,
      storeTarget(resultCacheSetting, { orgId: scope.orgId, projectId: scope.projectId }),
      "result_cache",
      mode,
      "t",
      1,
    );

  /** Polls a push at `sha` and runs its one job to the end. Returns the job's state and attempt count. */
  async function runOnce(sha: string, result: string, WF: string = DEFAULT_WF) {
    const gh = makeGithub();
    gh.state.files.set("*", WF);
    gh.state.head.sha = sha;
    await pollRepo(
      {
        db,
        github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
        provider: "fake",
      },
      CFG(),
    );
    const runs = await listRuns(db, scope);
    const run = runs.find((r) => r.sha === sha) ?? runs[0]!;
    const hash = createHash("sha256").update(WF).digest("hex");
    await db.run((h) =>
      h.orm
        .update(s.runs)
        .set({ trust: JSON.stringify({ class: "protected", workflowHash: hash }) })
        .where(eq(s.runs.id, run.id)),
    );
    const d = mkdtempSync(join(tmp, "a-"));
    writeFileSync(join(d, "act"), actScript(result), { mode: 0o755 });
    const bytes = await tarDirectory(d, ["act"]);
    const r = mkdtempSync(join(tmp, "r-"));
    writeFileSync(join(r, "README.md"), "hi\n");
    const tarball = await tarDirectory(r, ["README.md"]);
    const provider = world.provider();
    const start = provider.exec.start.bind(provider.exec);
    provider.exec.start = (id, x) =>
      x.argv.includes("canary") ? start(id, { ...x, argv: ["sh", "-c", "exit 0"] }) : start(id, x);
    const sched = new Scheduler({
      db,
      providers: () => provider,
      runner: createActRunner({
        db,
        source: {
          checkout: async () => ({
            tarball,
            treeSha: TREE,
            readFile: (p: string) => (p === ".github/workflows/ci.yml" ? WF : undefined),
          }),
        },
        resolver: staticResolver({}),
        act: { bytes, sha256: sha256Hex(bytes) },
        planRoot: root,
        pollMs: 30,
      }),
      globalCap: 1,
      perOrgCap: 1,
      leaseMs: 60_000,
      pollMs: 20,
    });
    await sched.tick();
    await sched.idle();
    const [job] = await listJobs(db, scope, run.id);
    const attempts = await listAttempts(db, scope, job!.id);
    return {
      state: job!.state,
      attempts: attempts.length,
      sandboxed: attempts.every((a) => a.sandboxId !== null),
    };
  }

  test("shadow: every job still runs, and the second run of the same tree would have hit", async () => {
    await setMode("shadow");
    const one = await runOnce("a".repeat(40), "success");
    expect(one).toMatchObject({ state: "success" });
    expect(one.sandboxed).toBe(true);
    const two = await runOnce("b".repeat(40), "success");
    // Nothing is reused: the second job ran in its own sandbox too.
    expect(two).toMatchObject({ state: "success", attempts: 1 });
    expect(two.sandboxed).toBe(true);
    const rows = await db.orm.select().from(s.jobResultShadow);
    expect(rows.length).toBe(2);
    const sorted = rows.toSorted((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1));
    expect(sorted.map((r) => [r.eligible, r.wouldHit, r.conclusion])).toEqual([
      [1, 0, "success"],
      [1, 1, "success"],
    ]);
    expect(sorted[0]!.reason).toBe("no_entry");
    expect((await db.orm.select().from(s.jobResults)).length).toBe(1);
  });

  test("a failing job's would-hit is a false hit and stores nothing new", async () => {
    await setMode("shadow");
    await runOnce("a".repeat(40), "success");
    const two = await runOnce("b".repeat(40), "failure");
    expect(two.state).not.toBe("success");
    const rows = await db.orm.select().from(s.jobResultShadow);
    expect(
      rows.filter((r) => r.wouldHit === 1 && r.conclusion !== "success" && r.conclusion !== null)
        .length,
    ).toBe(1);
  });

  test("with the cache off nothing is recorded", async () => {
    const one = await runOnce("a".repeat(40), "success");
    expect(one.state).toBe("success");
    expect((await db.orm.select().from(s.jobResultShadow)).length).toBe(0);
    expect((await db.orm.select().from(s.jobResults)).length).toBe(0);
  });

  test("an invalid TURNTABLE_RESULT_CACHE value fails the job at plan time, with no sandbox", async () => {
    await setMode("shadow");
    const bad = DEFAULT_WF.replace("jobs:", "env:\n  TURNTABLE_RESULT_CACHE: forever\njobs:");
    const r = await runOnce("a".repeat(40), "success", bad);
    expect(r.state).toBe("failure");
    expect(r.sandboxed).toBe(false);
    expect((await db.orm.select().from(s.jobResultShadow)).length).toBe(0);
  });

  test("a valid duration runs normally and is recorded", async () => {
    await setMode("shadow");
    const ok = DEFAULT_WF.replace("jobs:", "env:\n  TURNTABLE_RESULT_CACHE: 12h\njobs:");
    expect((await runOnce("a".repeat(40), "success", ok)).state).toBe("success");
    expect((await db.orm.select().from(s.jobResultShadow)).length).toBe(1);
  });
});
