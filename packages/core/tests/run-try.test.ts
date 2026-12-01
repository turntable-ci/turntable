// `run_try` (#737): a workflow on a base commit plus an uncommitted patch. Always untrusted_pr
// whatever the role, posts nothing to the forge, visible only to its caller, and size and rate
// limited. The forge is the fake GitHub of github-stub.ts.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { APPLY_PATCH_SH } from "@turntable/act-runner";
import {
  bindRepo,
  createOrg,
  createProject,
  getRun,
  isRunSuperseded,
  supersedeKind,
  listNewerCheckedJobs,
  listJobs,
  listRuns,
  openDatabase,
  setProjectChecksMode,
  setProjectSandboxSettings,
  type Db,
  type Scope,
} from "../src/db";
import * as s from "../src/db/schema";
import { dispatch, registry } from "../src/ops";
import { Poller, pollConfigSchema } from "../src/poll";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import type { CheckRunsApi } from "../src/checks/client";
import {
  isApprovalExemptTryRun,
  isTryRun,
  MAX_TRIES_PER_HOUR,
  MAX_TRY_PATCH_BYTES,
  patchOf,
  patchPaths,
  patchProblem,
  patchTouchesPlan,
  tryPatchOf,
  tryPlanOf,
} from "../src/run/try-run";
import { loadSettingsRuntime } from "../src/settings/boot";
import { settingsRegistry } from "../src/settings/definitions";
import { mintToken } from "./ops-helpers";
import { makeGithub, SHA } from "./github-stub";

const CI = `name: CI
on:
  push:
    branches: [main]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
  test:
    needs: lint
    runs-on: ubuntu-latest
    steps:
      - run: echo test
  docs:
    runs-on: ubuntu-latest
    steps:
      - run: echo docs
`;

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-export const a = 1;
+export const a = 2;
`;

let db: Db;
let now = 1_800_000_000_000;

beforeEach(() => {
  db = openDatabase(":memory:");
  now = 1_800_000_000_000;
});

async function world() {
  const o = await createOrg(db, { slug: "acme", name: "acme" });
  const p = await createProject(db, { orgId: o.id }, { slug: "app", name: "App" });
  const scope = { orgId: o.id, projectId: p.id } as Required<Scope>;
  const gh = makeGithub("acme/web", ".github/workflows/ci.yml");
  gh.state.files.set("*", CI);
  const cfg = pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        org: "acme",
        project: "app",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
      },
    ],
  });
  await bindRepo(db, scope, {
    forge: "github",
    owner: "acme",
    repo: "web",
    installationId: "9001",
  });
  const poller = new Poller({ db, config: cfg, fetch: gh.fetch, now: () => now });
  const env = {
    registry,
    db,
    now: () => now,
    runDispatcher: (
      sc: Required<Scope>,
      r: string | undefined,
      q: Parameters<typeof poller.dispatch>[2],
    ) => poller.dispatch(sc, r, q),
  };
  const token = (role: "reader" | "operator" | "release_operator") =>
    mintToken(db, scope, role, { kind: "person" }).then((t) => t.secret);
  return { scope, gh, env, token };
}

const tryCall = (
  w: Awaited<ReturnType<typeof world>>,
  tok: string,
  input: Record<string, unknown> = {},
) =>
  dispatch(w.env, { kind: "bearer", token: tok }, "run_try", {
    project: "app",
    base_sha: SHA("a"),
    patch: PATCH,
    workflow: ".github/workflows/ci.yml",
    ...input,
  });

const ok = async (r: ReturnType<typeof tryCall>) => {
  const res = await r;
  if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
  return res.output as { run_id: string; repo: string; sha: string; trust_class: string };
};
const refused = async (r: ReturnType<typeof tryCall>) => {
  const res = await r;
  if (res.ok) throw new Error("expected a refusal");
  return res.error;
};

describe("class and approval", () => {
  test("every role that may call it gets untrusted_pr, never held, never a secret-bearing class", async () => {
    const w = await world();
    for (const role of ["operator", "release_operator"] as const) {
      const out = await ok(tryCall(w, await w.token(role)));
      expect(out).toMatchObject({ trust_class: "untrusted_pr", sha: SHA("a") });
      const run = (await getRun(db, w.scope, out.run_id))!;
      expect(run.status).toBe("queued");
      expect(JSON.parse(run.trust!).class).toBe("untrusted_pr");
      expect(JSON.parse(run.plan!).trust).toBe("untrusted_pr");
      expect(isTryRun(run.plan)).toBe(true);
      expect(tryPatchOf(run.plan)).toBe(PATCH);
      expect(patchOf(run.plan)).toEqual({ patch: PATCH });
    }
  });

  test("a reader is refused and nothing is created", async () => {
    const w = await world();
    const err = await refused(tryCall(w, await w.token("reader")));
    expect(err.code).toBe("forbidden");
    expect(await listRuns(db, w.scope, { limit: 10 })).toEqual([]);
  });

  test("the trigger filter is not applied, and `jobs` brings the jobs they need", async () => {
    const w = await world();
    const out = await ok(tryCall(w, await w.token("operator"), { jobs: ["test"] }));
    const keys = (await listJobs(db, w.scope, out.run_id)).map((j) => j.jobKey).sort();
    expect(keys).toEqual(["lint", "test"]);
    const all = await ok(tryCall(w, await w.token("operator")));
    expect((await listJobs(db, w.scope, all.run_id)).map((j) => j.jobKey).sort()).toEqual([
      "docs",
      "lint",
      "test",
    ]);
  });

  test("an unknown job, a bad workflow path and an unknown base are refused", async () => {
    const w = await world();
    const tok = await w.token("operator");
    expect((await refused(tryCall(w, tok, { jobs: ["nope"] }))).code).toBe("invalid_input");
    expect((await refused(tryCall(w, tok, { workflow: "ci.yml" }))).code).toBe("invalid_input");
    w.gh.state.files.delete("*");
    expect((await refused(tryCall(w, tok))).code).toBe("not_found");
  });
});

describe("untrusted_run_approval applies as for an untrusted pull request", () => {
  const agentToken = (w: Awaited<ReturnType<typeof world>>) =>
    mintToken(db, w.scope, "operator", { kind: "agent" }).then((t) => t.secret);
  const policies = [
    { policy: "no_agents", agent: true, person: false },
    { policy: "human", agent: true, person: true },
    { policy: "any", agent: false, person: false },
  ] as const;
  for (const c of policies) {
    test(`under ${c.policy}: an agent token's run is ${c.agent ? "held" : "not held"}, a person's is ${c.person ? "held" : "not held"}`, async () => {
      const w = await world();
      await setProjectSandboxSettings(db, w.scope, { untrustedRunApproval: c.policy });
      for (const who of ["agent", "person"] as const) {
        const tok = who === "agent" ? await agentToken(w) : await w.token("operator");
        const out = await ok(tryCall(w, tok, { patch: PATCH }));
        const held = who === "agent" ? c.agent : c.person;
        expect(out).toMatchObject({ trust_class: "untrusted_pr", held });
        const run = (await getRun(db, w.scope, out.run_id))!;
        expect(run.status === "queued").toBe(!held);
        expect(JSON.parse(run.trust!).class).toBe("untrusted_pr");
        expect(tryPlanOf(run.plan)?.approvalExempt).toBe(!held);
        expect(isApprovalExemptTryRun(run.plan)).toBe(!held);
        const jobs = await listJobs(db, w.scope, run.id);
        expect(jobs.every((j) => (j.state === "awaiting_approval") === held)).toBe(true);
      }
    });
  }

  test("an untrusted_run_approval set in turntable.toml holds a person's token", async () => {
    const w = await world();
    const settings = loadSettingsRuntime({
      registry: settingsRegistry,
      env: {},
      config: "turntable.toml",
      read: () => `[orgs.acme.projects.app]\nuntrusted_run_approval = "human"\n`,
    });
    const tok = await w.token("operator");
    const res = await dispatch({ ...w.env, settings }, { kind: "bearer", token: tok }, "run_try", {
      project: "app",
      base_sha: SHA("a"),
      patch: PATCH,
      workflow: ".github/workflows/ci.yml",
    });
    expect(res.ok && res.output).toMatchObject({ held: true });
  });

  test("no_agents holds a person's token over MCP, as approve_run refuses it there", async () => {
    const w = await world();
    await setProjectSandboxSettings(db, w.scope, { untrustedRunApproval: "no_agents" });
    const tok = await w.token("operator");
    const via = (transport: "mcp" | "rest") =>
      dispatch({ ...w.env, transport }, { kind: "bearer", token: tok }, "run_try", {
        project: "app",
        base_sha: SHA("a"),
        patch: PATCH,
        workflow: ".github/workflows/ci.yml",
      });
    const mcp = await via("mcp");
    if (!mcp.ok) throw new Error(mcp.error.message);
    expect((mcp.output as { held: boolean }).held).toBe(true);
    const run = (await getRun(db, w.scope, (mcp.output as { run_id: string }).run_id))!;
    expect(run.status).not.toBe("queued");
    expect(isApprovalExemptTryRun(run.plan)).toBe(false);
    const rest = await via("rest");
    if (!rest.ok) throw new Error(rest.error.message);
    expect((rest.output as { held: boolean }).held).toBe(false);
  });

  test("an ordinary untrusted PR plan is never a try run and never exempt", () => {
    const plans = [
      JSON.stringify({ env: {}, trust: "untrusted_pr", inputs: { tryPatch: "x" } }),
      JSON.stringify({
        trust: "untrusted_pr",
        inputs: { tryPatch: { patch: "x", approvalExempt: true } },
      }),
      `{"tryPatch":"a raw string, the old marker"}`,
      `{"tryPatch":{"patch":"x"}}`,
      `{"tryPatch":{"patch":"x","approvalExempt":"true"}}`,
      `{"tryPatch":null}`,
      `[{"tryPatch":{"patch":"x","approvalExempt":true}}]`,
      `{"tryPatch":{"patch":"x","approvalExempt":true}`,
      "",
    ];
    for (const plan of plans) {
      expect(isTryRun(plan)).toBe(false);
      expect(isApprovalExemptTryRun(plan)).toBe(false);
    }
    expect(isApprovalExemptTryRun(null)).toBe(false);
    expect(isApprovalExemptTryRun(undefined)).toBe(false);
    // A plan that opens with the prefix but is not the typed field is not one either.
    expect(isTryRun('{"tryPatch":"x"}')).toBe(false);
  });
});

describe("posts nothing to the forge", () => {
  test("the checks reporter makes no check for a try run, in live mode", async () => {
    const w = await world();
    await setProjectChecksMode(db, w.scope, "live");
    const out = await ok(tryCall(w, await w.token("operator")));
    const run = (await getRun(db, w.scope, out.run_id))!;
    const [job] = await listJobs(db, w.scope, run.id);
    const [attempt] = await db.orm
      .select()
      .from(s.jobAttempts)
      .where(eq(s.jobAttempts.jobId, job!.id));
    const calls: string[] = [];
    const api: CheckRunsApi = {
      create: async () => (calls.push("create"), "1"),
      update: async () => void calls.push("update"),
      findByExternalId: async () => (calls.push("find"), undefined),
    };
    const auth: TokenMinter = {
      mint: async () => (calls.push("mint"), { token: "stub-installation-token" }),
    };
    const rep = new CheckReporter({
      db,
      auth,
      api,
      publicUrl: "https://ci.example.com",
      sleep: async () => {},
    });
    const claim = { attempt: attempt!, job: job!, run, scope: w.scope };
    rep.started(claim);
    rep.finished(claim, { state: "success", reason: "ok" });
    await rep.idle();
    expect(calls).toEqual([]);
  });

  test("no forge write: only reads of the workflow file", async () => {
    const w = await world();
    const before = w.gh.state.calls.length;
    await ok(tryCall(w, await w.token("operator")));
    const made = w.gh.state.calls.slice(before);
    expect(made.length).toBeGreaterThan(0);
    for (const c of made) expect(JSON.stringify(c)).not.toMatch(/POST|PUT|PATCH|DELETE/);
  });
});

describe("visible only to the caller", () => {
  test("list_runs and get_run show a try run to its starter and to nobody else", async () => {
    const w = await world();
    const a = await w.token("operator");
    const b = await w.token("operator");
    const out = await ok(tryCall(w, a));
    const listFor = async (tok: string) => {
      const r = await dispatch(w.env, { kind: "bearer", token: tok }, "list_runs", {
        project: "app",
      });
      if (!r.ok) throw new Error("list_runs failed");
      return (r.output as { runs: { id: string }[] }).runs.map((x) => x.id);
    };
    expect(await listFor(a)).toContain(out.run_id);
    expect(await listFor(b)).not.toContain(out.run_id);
    const get = (tok: string) =>
      dispatch(w.env, { kind: "bearer", token: tok }, "get_run", { run_id: out.run_id });
    expect((await get(a)).ok).toBe(true);
    const other = await get(b);
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe("not_found");
  });
});

describe("every run-scoped op hides a try run from anyone but its starter", () => {
  test("get, logs, steps, cuts, artifacts, cancel, failure_digest, rerun, list", async () => {
    const w = await world();
    const a = await w.token("operator");
    const b = await w.token("release_operator");
    const out = await ok(tryCall(w, a));
    const jobId = (await listJobs(db, w.scope, out.run_id))[0]!.id;
    const calls: [string, Record<string, unknown>][] = [
      ["get_run", { run_id: out.run_id }],
      ["job_log", { job_id: jobId }],
      ["job_steps", { job_id: jobId }],
      ["job_cuts", { job_id: jobId }],
      ["get_artifacts", { run_id: out.run_id }],
      ["failure_digest", { run_id: out.run_id }],
      ["failure_digest", { job_id: jobId }],
      ["rerun", { run_id: out.run_id, reason: "try again" }],
      ["cancel", { run_id: out.run_id }],
      ["get_artifact_files", { run_id: out.run_id, name: "out" }],
      ["get_artifact_file", { run_id: out.run_id, name: "out", path: "out.txt" }],
      ["get_artifact", { run_id: out.run_id, name: "out" }],
      ["approval_status", { run_id: out.run_id }],
      ["request_release", { run_id: out.run_id, tag: "v1.0.0", artifacts: ["a"], dry_run: true }],
      ["get_release_approval", { run_id: out.run_id }],
      ["approve_run", { run_id: out.run_id, head_sha: SHA("a"), workflow_hash: "0".repeat(64) }],
      ["approve_run_challenge", { run_id: out.run_id, approver: "nobody" }],
      ["approval_challenge", { run_id: out.run_id, environment: "prod", approver: "nobody" }],
    ];
    const as = (tok: string, name: string, input: Record<string, unknown>) =>
      dispatch(w.env, { kind: "bearer", token: tok }, name, input);
    for (const [name, input] of calls) {
      const other = await as(b, name, input);
      expect(other.ok, `${name} must refuse another principal`).toBe(false);
      if (!other.ok) expect(other.error.code, name).toBe("not_found");
    }
    // The other principal's cancel and rerun must not have touched the run.
    expect((await getRun(db, w.scope, out.run_id))!.status).toBe("queued");
    // The starter is not told not_found for the run or job itself (cancel last: it ends the run).
    for (const [name, input] of calls) {
      const own = await as(a, name, input);
      if (!own.ok) expect(own.error.message, name).not.toMatch(/^(run|job) not found$/);
    }
    // The event feed leaks neither the try run's id nor its metadata to another principal.
    const feed = async (tok: string) => {
      const r = await as(tok, "events", { after: 0, limit: 200 });
      if (!r.ok) throw new Error("events failed");
      return (r.output as { events: { run_id: string | null }[] }).events;
    };
    expect((await feed(a)).some((e) => e.run_id === out.run_id)).toBe(true);
    expect((await feed(b)).some((e) => e.run_id === out.run_id)).toBe(false);
    const listed = await as(b, "list_runs", { project: "app" });
    if (!listed.ok) throw new Error("list_runs failed");
    expect((listed.output as { runs: { id: string }[] }).runs.map((r) => r.id)).not.toContain(
      out.run_id,
    );
  });
});

describe("an approver of a held try run reads its patch", () => {
  test("an approver sees the patch while it is held; others and an unheld run stay hidden", async () => {
    const w = await world();
    const agent = (await mintToken(db, w.scope, "operator", { kind: "agent" })).secret;
    const approver = await w.token("release_operator");
    const reader = await w.token("reader");
    const get = (tok: string, id: string) =>
      dispatch(w.env, { kind: "bearer", token: tok }, "get_run", { run_id: id });
    const held = await ok(tryCall(w, agent));
    expect((await getRun(db, w.scope, held.run_id))!.status).not.toBe("queued");
    const seen = await get(approver, held.run_id);
    if (!seen.ok) throw new Error(`approver refused: ${seen.error.message}`);
    expect((seen.output as { try_patch: string | null }).try_patch).toBe(PATCH);
    const own = await get(agent, held.run_id);
    if (!own.ok) throw new Error("starter refused");
    expect((own.output as { try_patch: string | null }).try_patch).toBe(PATCH);
    expect((await get(reader, held.run_id)).ok).toBe(false);
    // A person's run under no_agents starts at once: no approval is pending, so it stays hidden.
    const person = await ok(tryCall(w, await w.token("operator")));
    expect((await get(approver, person.run_id)).ok).toBe(false);
    // An agent-kind approver is one approve_run would refuse under no_agents: no patch either.
    const agentApprover = (await mintToken(db, w.scope, "release_operator", { kind: "agent" }))
      .secret;
    expect((await get(agentApprover, held.run_id)).ok).toBe(false);
  });
});

describe("size and rate limits", () => {
  test("a patch over the cap, with a bad path, or in the wrong form is refused", async () => {
    const w = await world();
    const tok = await w.token("operator");
    const big = `${PATCH}${"+x\n".repeat(MAX_TRY_PATCH_BYTES)}`;
    expect((await refused(tryCall(w, tok, { patch: big }))).code).toBe("invalid_input");
    for (const bad of [
      PATCH.replaceAll("src/a.ts", "../a.ts"),
      PATCH.replaceAll("src/a.ts", ".git/config"),
      PATCH.replaceAll("src/a.ts", ".github/workflows/ci.yml"),
      "just some text\n",
      `${PATCH}GIT binary patch\n`,
    ]) {
      expect((await refused(tryCall(w, tok, { patch: bad }))).code).toBe("invalid_input");
    }
    expect(await listRuns(db, w.scope, { limit: 10 })).toEqual([]);
  });

  test("a principal gets MAX_TRIES_PER_HOUR starts an hour, then the reset time; another is unaffected", async () => {
    const w = await world();
    const a = await w.token("operator");
    for (let i = 0; i < MAX_TRIES_PER_HOUR; i++) await ok(tryCall(w, a));
    const err = await refused(tryCall(w, a));
    expect(err.code).toBe("rate_limited");
    expect(err.message).toContain("resets at");
    expect(await ok(tryCall(w, await w.token("operator")))).toMatchObject({
      trust_class: "untrusted_pr",
    });
    now += 3_600_001;
    await ok(tryCall(w, a));
  });
});

describe("patchProblem", () => {
  test("accepts an ordinary diff, a new file and a deletion", () => {
    expect(patchProblem(PATCH)).toBeUndefined();
    expect(
      patchProblem(
        "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+hi\n",
      ),
    ).toBeUndefined();
    expect(
      patchProblem(
        "diff --git a/o.txt b/o.txt\ndeleted file mode 100644\n--- a/o.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-hi\n",
      ),
    ).toBeUndefined();
  });
  test("refuses a symlink, an absolute path and too many files", () => {
    expect(patchProblem(PATCH.replace("+++", "new file mode 120000\n+++"))).toContain("symbolic");
    expect(patchProblem(PATCH.replaceAll("src/a.ts", "/etc/passwd"))).toContain("leaves");
    const many = Array.from(
      { length: 201 },
      (_, i) => `diff --git a/f${i} b/f${i}\n--- a/f${i}\n+++ b/f${i}\n@@ -1 +1 @@\n-a\n+b\n`,
    ).join("");
    expect(patchProblem(many)).toContain("files");
  });
});

describe("the sandbox script", () => {
  test("applies and commits a patch, and fails clearly when it does not apply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "try-patch-"));
    try {
      const sh = async (cmd: string, args: string[]) => {
        const p = Bun.spawn([cmd, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
        const code = await p.exited;
        return { code, err: await new Response(p.stderr).text() };
      };
      await sh("git", ["init", "-q"]);
      await sh("mkdir", ["-p", "src"]);
      await writeFile(join(dir, "src/a.ts"), "export const a = 1;\n");
      await sh("git", ["add", "-A"]);
      await sh("git", [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@localhost",
        "commit",
        "-q",
        "-m",
        "base",
      ]);
      const patchFile = join(dir, "..", `p-${Date.now()}.patch`);
      await writeFile(patchFile, PATCH);
      const good = await sh("sh", ["-c", APPLY_PATCH_SH, "sh", dir, patchFile]);
      expect(good.code).toBe(0);
      expect(await Bun.file(join(dir, "src/a.ts")).text()).toBe("export const a = 2;\n");
      // The patched files are in HEAD, which is what the checkout stub checks out.
      const show = Bun.spawn(["git", "show", "HEAD:src/a.ts"], { cwd: dir, stdout: "pipe" });
      expect(await new Response(show.stdout).text()).toBe("export const a = 2;\n");
      const again = await sh("sh", ["-c", APPLY_PATCH_SH, "sh", dir, patchFile]);
      expect(again.code).toBe(4);
      expect(again.err).toContain("does not apply");
      await rm(patchFile, { force: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the sandbox script refuses a patch git says touches what the run executes", () => {
  const run = async (cwd: string, cmd: string, args: string[]) => {
    const p = Bun.spawn([cmd, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const code = await p.exited;
    return {
      code,
      out: await new Response(p.stdout).text(),
      err: await new Response(p.stderr).text(),
    };
  };
  const repo = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "try-guard-"));
    await run(dir, "git", ["init", "-q"]);
    await mkdir(join(dir, "tools/act"), { recursive: true });
    await writeFile(join(dir, "README.md"), "hello\n");
    await writeFile(join(dir, "tools/act/action.yaml"), "name: base\n");
    await run(dir, "git", ["add", "-A"]);
    await run(dir, "git", [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@localhost",
      "commit",
      "-q",
      "-m",
      "base",
    ]);
    return dir;
  };
  const apply = async (dir: string, patch: string) => {
    const patchFile = join(dir, "..", `g-${Math.random().toString(36).slice(2)}.patch`);
    await writeFile(patchFile, patch);
    try {
      return await run(dir, "sh", [
        "-c",
        APPLY_PATCH_SH,
        "sh",
        dir,
        patchFile,
        "tools/act/action.yaml",
        "tools/act",
      ]);
    } finally {
      await rm(patchFile, { force: true });
    }
  };
  const body = "@@ -1 +1,2 @@\n-hello\n+name: PATCHED\n+runs: x\n";

  test("a rename to action.yml with a CR in the name is refused after git applies it", async () => {
    const dir = await repo();
    try {
      const patch = `diff --git a/README.md b/notes.md\nsimilarity index 10%\nrename from README.md\nrename to tools/act/action.yml\r\n${body}`;
      const r = await apply(dir, patch);
      expect(r.code).toBe(5);
      expect(r.err).toContain("tools/act/action.yml");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a patch of a guarded file or of .github is refused, an ordinary one is applied", async () => {
    const dir = await repo();
    try {
      const edit = (f: string) => `--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-name: base\n+name: x\n`;
      expect((await apply(dir, edit("tools/act/action.yaml"))).code).toBe(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const dir2 = await repo();
    try {
      const ok2 = await apply(
        dir2,
        "--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-hello\n+bye\n",
      );
      expect(ok2.code).toBe(0);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  });
});

describe("review round 1 repros", () => {
  test("a try run on a real run's commit does not supersede it or take its check names", async () => {
    const w = await world();
    const tok = await w.token("release_operator");
    w.gh.state.files.set("*", CI.replace("on:\n  push:", "on:\n  workflow_dispatch:\n  push:"));
    const real = await dispatch(w.env, { kind: "bearer", token: tok }, "run_dispatch", {
      project: "app",
      workflow: ".github/workflows/ci.yml",
      ref: "main",
    });
    if (!real.ok) throw new Error(real.error.message);
    const realId = (real.output as { run_id: string }).run_id;
    const out = await ok(tryCall(w, tok, { base_sha: SHA("a") }));
    expect(out.run_id > realId).toBe(true);
    const run = (await getRun(db, w.scope, realId))!;
    expect(await isRunSuperseded(db, run)).toBe(false);
    expect(await supersedeKind(db, run)).toBe("none");
    expect(await listNewerCheckedJobs(db, run)).toEqual([]);
  });

  test("parallel starts of one principal cannot pass the hourly limit", async () => {
    const w = await world();
    const tok = await w.token("operator");
    const results = await Promise.all(
      Array.from({ length: MAX_TRIES_PER_HOUR * 2 }, () => tryCall(w, tok)),
    );
    expect(results.filter((r) => r.ok).length).toBe(MAX_TRIES_PER_HOUR);
    const rejected = results.filter((r) => !r.ok);
    expect(rejected.length).toBe(MAX_TRIES_PER_HOUR);
    for (const r of rejected) if (!r.ok) expect(r.error.code).toBe("rate_limited");
    expect((await listRuns(db, w.scope, { limit: 100 })).length).toBe(MAX_TRIES_PER_HOUR);
  });

  test("a quoted, dotted or mixed-case .github path is refused", async () => {
    const w = await world();
    const tok = await w.token("operator");
    const wf = ".github/workflows/ci.yml";
    const quoted = `diff --git "a/${wf}" "b/${wf}"\n--- "a/${wf}"\n+++ "b/${wf}"\n@@ -1 +1 @@\n-a\n+b\n`;
    const action = quoted.replaceAll(wf, ".github/actions/x/action.yml");
    for (const bad of [
      quoted,
      action,
      PATCH.replaceAll("src/a.ts", "./.github/workflows/ci.yml"),
      PATCH.replaceAll("src/a.ts", ".github//workflows/ci.yml"),
      PATCH.replaceAll("src/a.ts", ".GitHub/Workflows/ci.yml"),
    ]) {
      expect(patchProblem(bad)).toBeDefined();
      expect((await refused(tryCall(w, tok, { patch: bad }))).code).toBe("invalid_input");
    }
  });

  test("a patch with any other header prefix is refused (git apply -p1 strips it)", async () => {
    const w = await world();
    const tok = await w.token("operator");
    w.gh.state.files.set(
      "*",
      CI.replace("- run: echo docs", "- uses: ./tools/act\n      - run: echo docs"),
    );
    w.gh.state.extra.set(
      "tools/act/action.yml",
      "name: a\nruns:\n  using: composite\n  steps: []\n",
    );
    const body = (f: string) => `--- x/${f}\n+++ y/${f}\n@@ -1 +1 @@\n-a\n+b\n`;
    const bads = [
      body(".github/actions/x/action.yml"),
      body(".github/workflows/ci.yml"),
      body("tools/act/action.yml"),
      `diff --git x/tools/act/action.yml y/tools/act/action.yml\nold mode 100644\nnew mode 100755\n`,
      `--- .github/workflows/ci.yml\n+++ .github/workflows/ci.yml\n@@ -1 +1 @@\n-a\n+b\n`,
    ];
    for (const bad of bads) {
      expect(patchProblem(bad)).toBeDefined();
      expect((await refused(tryCall(w, tok, { patch: bad }))).code).toBe("invalid_input");
    }
    // patchPaths agrees with git apply -p1 even on an unchecked patch.
    expect(patchPaths(body("tools/act/action.yml"))).toEqual(["tools/act/action.yml"]);
    expect(APPLY_PATCH_SH).toContain("apply -p1");
  });

  test("a header ending in a tab and a CR, U+2028 or U+2029 does not hide its path", async () => {
    const w = await world();
    const tok = await w.token("operator");
    for (const end of ["\t\r", "\r", "\t\u2028", "\t\u2029"]) {
      for (const f of [".github/actions/x/action.yml", ".github/workflows/ci.yml"]) {
        const bad = `--- a/${f}${end}\n+++ b/${f}${end}\n@@ -1 +1 @@\n-a\n+b\n`;
        expect(patchProblem(bad), JSON.stringify(end)).toBeDefined();
        expect(patchPaths(bad)).toContain(f);
        expect((await refused(tryCall(w, tok, { patch: bad }))).code).toBe("invalid_input");
      }
    }
  });

  test("a rename or copy line ending in a CR does not hide a local action's definition", async () => {
    const w = await world();
    const tok = await w.token("operator");
    w.gh.state.files.set(
      "*",
      CI.replace("- run: echo docs", "- uses: ./tools/act\n      - run: echo docs"),
    );
    w.gh.state.extra.set(
      "tools/act/action.yaml",
      "name: a\nruns:\n  using: composite\n  steps: []\n",
    );
    const body = "@@ -1 +1,2 @@\n-hello\n+name: PATCHED\n+runs: x\n";
    for (const end of ["\r", "\u2028", "\u2029"]) {
      for (const verb of ["rename", "copy"]) {
        const bad = `diff --git a/README.md b/notes.md\nsimilarity index 10%\n${verb} from README.md\n${verb} to tools/act/action.yml${end}\n${body}`;
        expect(patchProblem(bad), JSON.stringify(end)).toBeDefined();
        expect(patchPaths(bad)).toContain("tools/act/action.yml");
        expect((await refused(tryCall(w, tok, { patch: bad }))).code).toBe("invalid_input");
      }
    }
  });

  test("a patch may not change the action.yml of a local action the workflow uses", async () => {
    const w = await world();
    const tok = await w.token("operator");
    w.gh.state.files.set(
      "*",
      CI.replace("- run: echo docs", "- uses: ./tools/act\n      - run: echo docs"),
    );
    w.gh.state.extra.set(
      "tools/act/action.yml",
      "name: a\nruns:\n  using: composite\n  steps: []\n",
    );
    const bad = PATCH.replaceAll("src/a.ts", "tools/act/action.yml");
    expect((await refused(tryCall(w, tok, { patch: bad }))).code).toBe("invalid_input");
    expect(patchTouchesPlan(bad, ".github/workflows/ci.yml", ["tools/act/action.yml"])).toContain(
      "tools/act/action.yml",
    );
    // The same patch on a file that is not the action definition is fine.
    await ok(tryCall(w, tok, { patch: PATCH.replaceAll("src/a.ts", "tools/act/run.sh") }));
  });

  test("a traditional header with a timestamp cannot change a local action's action.yml", () => {
    const stamp = "2024-01-01 00:00:00.000000000 +0000";
    const patch = `--- a/tools/act/action.yml ${stamp}\n+++ b/tools/act/action.yml ${stamp}\n@@ -1 +1 @@\n-name: a\n+name: PATCHED\n`;
    expect(patchProblem(patch)).toMatch(/whitespace/);
    expect(patchPaths(patch)).toContain("tools/act/action.yml");
  });

  test("a rename target in a directory named a or b is read as written", () => {
    const patch = "rename from x/y.ts\nrename to a/action.yml\n";
    expect(patchPaths(patch)).toContain("a/action.yml");
  });

  test("retargeting an existing symlink is refused", () => {
    const p = `diff --git a/l b/l\nindex 1111111..2222222 120000\n--- a/l\n+++ b/l\n@@ -1 +1 @@\n-x\n\\ No newline at end of file\n+y\n`;
    expect(patchProblem(p)).toContain("symbolic");
  });

  test("the typed plan field cannot be forged by forge-controlled data", () => {
    // Forge data (a branch name, a PR title, an input) only ever lands under other keys.
    const hostile = JSON.stringify({
      env: { tryPatch: { patch: "x", approvalExempt: true } },
      github: { event: { tryPatch: { patch: "x", approvalExempt: true } } },
      inputs: { tryPatch: { patch: "x", approvalExempt: true } },
      trust: "untrusted_pr",
    });
    expect(isTryRun(hostile)).toBe(false);
    expect(isApprovalExemptTryRun(hostile)).toBe(false);
    // A duplicate key: JSON.parse keeps the last one, which must still be the typed shape.
    expect(
      isApprovalExemptTryRun('{"tryPatch":{"patch":"x","approvalExempt":false},"tryPatch":"y"}'),
    ).toBe(false);
  });
});
