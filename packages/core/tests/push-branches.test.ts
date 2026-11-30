import { beforeEach, expect, test } from "bun:test";
import {
  createAttempt,
  createJob,
  createRun,
  ensureLocalTenant,
  getRun,
  listAttempts,
  listJobs,
  listRuns,
  openDatabase,
  transitionJob,
  updateAttempt,
  type Db,
  type Scope,
} from "../src/db";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { parsePollConfig } from "../src/poll/config";
import { SHA, makeGithub } from "./github-stub";

const WORKFLOW = `name: CI
on:
  push:
    branches: [main, 'queue/**']
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
`;

let db: Db;
let scope: Required<Scope>;
beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
});

const entry = (over: Record<string, unknown> = {}) => ({
  repo: "acme/web",
  workflow: ".github/workflows/ci.yml",
  defaultBranch: "main",
  prMode: "off",
  pushBranches: ["queue/**"],
  ...over,
});
const config = (over: Record<string, unknown> = {}) =>
  pollConfigSchema.parse({ allowUnauthenticated: true, repos: [entry(over)] }).repos[0]!;

const poll = (gh: ReturnType<typeof makeGithub>, cfg = config()) =>
  pollRepo(
    {
      db,
      github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
      provider: "docker",
      now: () => 1_800_000_000_000,
    },
    cfg,
  );

function world() {
  const gh = makeGithub();
  gh.state.files.set("*", WORKFLOW);
  gh.state.branches.set("queue/7", SHA("c"));
  gh.state.branches.set("feature/x", SHA("d"));
  return gh;
}

test("a push to a matching branch is one trusted_pr push run on that sha", async () => {
  const gh = world();
  const res = await poll(gh);
  expect(res.created).toHaveLength(2); // the default branch head and the queue branch
  const run = (await listRuns(db, scope)).find((r) => r.ref === "refs/heads/queue/7")!;
  expect(run.event).toBe("push");
  expect(run.sha).toBe(SHA("c")); // checks are posted per run sha, whatever the event
  expect(run.repo).toBe("acme/web");
  expect(run.headBranch).toBe("queue/7");
  const full = (await getRun(db, scope, run.id))!;
  const plan = JSON.parse(full.plan as string) as { trust: string };
  expect(plan.trust).toBe("trusted_pr");
  expect(JSON.parse(full.trust as string).class).toBe("trusted_pr");
  expect((await listJobs(db, scope, run.id)).map((j) => j.name)).toEqual(["build"]);
});

test("the same sha is not ingested twice; a new head is; a non-matching branch is ignored", async () => {
  const gh = world();
  await poll(gh);
  expect((await poll(gh)).created).toEqual([]);
  gh.state.branches.set("queue/7", SHA("e"));
  expect((await poll(gh)).created).toHaveLength(1);
  const refs = (await listRuns(db, scope)).map((r) => r.ref);
  expect(refs.filter((r) => r === "refs/heads/queue/7")).toHaveLength(2);
  expect(refs).not.toContain("refs/heads/feature/x");
});

test("off by default: no branch is listed", async () => {
  const gh = world();
  const res = await poll(gh, config({ pushBranches: [] }));
  expect(res.created).toHaveLength(1);
  expect(gh.state.calls.some((c) => c.path.includes("matching-refs"))).toBe(false);
});

test("a branch the forge reports as protected is refused", async () => {
  const gh = world();
  gh.state.protectedBranches.add("queue/7");
  const res = await poll(gh);
  expect(res.created).toHaveLength(1);
  expect(res.refused.some((r) => r.reason.includes("protected"))).toBe(true);
});

test("the workflow's own on.push.branches filter still applies", async () => {
  const gh = world();
  gh.state.files.set("*", WORKFLOW.replace(", 'queue/**'", ""));
  const res = await poll(gh);
  expect(res.created).toHaveLength(1);
  expect(res.refused.some((r) => r.reason.startsWith("not triggered"))).toBe(true);
});

test("a deleted branch's queued run is cancelled", async () => {
  const gh = world();
  await poll(gh);
  const run = (await listRuns(db, scope)).find((r) => r.ref === "refs/heads/queue/7")!;
  expect(run.status).toBe("queued");
  gh.state.branches.delete("queue/7");
  await poll(gh);
  const after = (await listRuns(db, scope)).find((r) => r.id === run.id)!;
  expect(after.status).toBe("cancelled");
});

test("a glob that matches the default branch, a protected ref or a release ref is refused at load", () => {
  const load = (over: Record<string, unknown>) =>
    parsePollConfig(JSON.stringify({ allowUnauthenticated: true, repos: [entry(over)] }), "test");
  expect(() => load({ pushBranches: ["main"] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["ma*"] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["release/**"] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["release/1"] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["rel*"] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["master"] })).toThrow(/pushBranches/);
  expect(() =>
    load({ pushBranches: ["deploy/**"], protectedRefs: ["refs/heads/deploy/**"] }),
  ).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["gh-readonly-queue/main/**"] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["main"], defaultBranch: "trunk" })).toThrow(/pushBranches/);
  // shapes that are never allowed
  for (const bad of ["*", "**", "*/queue", "a/../b", "q/**/x"])
    expect(() => load({ pushBranches: [bad] })).toThrow(/pushBranches/);
  expect(() => load({ pushBranches: ["a", "b", "c", "d", "e", "f"] })).toThrow(/pushBranches/);
  // allowed
  expect(() => load({ pushBranches: ["queue/**", "tool/queue/*"] })).not.toThrow();
  expect(() => load({ defaultBranch: "trunk", pushBranches: ["mainline/*"] })).not.toThrow();
});

test("with 20 seen matching branches plus a new one, the new one is ingested on the next poll", async () => {
  const gh = world();
  gh.state.branches.delete("queue/7");
  for (let i = 0; i < 20; i++)
    gh.state.branches.set(`queue/a${String(i).padStart(2, "0")}`, SHA("c"));
  const first = await poll(gh);
  expect(first.created).toHaveLength(21); // main plus the first 20 unseen heads
  gh.state.branches.set("queue/zz-new", SHA("e")); // sorts after every seen one
  const next = await poll(gh);
  expect(next.created).toHaveLength(1);
  const runs = await listRuns(db, scope);
  expect(runs.some((r) => r.ref === "refs/heads/queue/zz-new" && r.sha === SHA("e"))).toBe(true);
});

test("more than 20 unseen heads: 20 are ingested, the rest on the next polls", async () => {
  const gh = world();
  for (let i = 0; i < 25; i++)
    gh.state.branches.set(`queue/b${String(i).padStart(2, "0")}`, SHA("c"));
  const first = await poll(gh);
  expect(first.created).toHaveLength(21);
  const second = await poll(gh);
  expect(second.created.length).toBeGreaterThan(0);
});

test("branches with unsupported names never use the unseen cap", async () => {
  const gh = world();
  gh.state.branches.delete("queue/7");
  for (let i = 0; i < 25; i++)
    gh.state.branches.set(`queue/a${String(i).padStart(2, "0")} x`, SHA("c"));
  gh.state.branches.set("queue/zz-real", SHA("e"));
  const res = await poll(gh);
  const runs = await listRuns(db, scope);
  expect(runs.some((r) => r.ref === "refs/heads/queue/zz-real" && r.sha === SHA("e"))).toBe(true);
  expect(res.refused.filter((r) => r.reason.includes("does not look up")).length).toBe(25);
});

/** Marks the run's one job as running with a sandbox, as a worker would. */
async function startRunning(runId: string): Promise<string> {
  const [job] = await listJobs(db, scope, runId);
  const [att] = await listAttempts(db, scope, job!.id);
  await transitionJob(db, scope, job!.id, "running");
  await updateAttempt(db, scope, att!.id, { state: "running", sandboxId: "sbx-1" });
  return att!.id;
}

test("deleting a branch with a running attempt hands the sandbox to onSuperseded", async () => {
  const gh = world();
  await poll(gh);
  const run = (await listRuns(db, scope)).find((r) => r.ref === "refs/heads/queue/7")!;
  const attemptId = await startRunning(run.id);
  gh.state.branches.delete("queue/7");
  const res = await poll(gh);
  expect(res.superseded).toEqual([{ attemptId, sandboxId: "sbx-1", provider: "docker" }]);
  expect((await listRuns(db, scope)).find((r) => r.id === run.id)!.status).toBe("cancelled");
});

test("a live branch with an unsupported name is never cancelled", async () => {
  const gh = world();
  const odd = "queue/we ird";
  const ref = `refs/heads/${odd}`;
  // Seed an active run for the odd name directly: the poller would refuse to ingest it.
  const seeded = await createRun(db, scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    ref,
    sha: SHA("f"),
    repo: "acme/web",
    headBranch: odd,
  });
  const job = (await createJob(db, scope, { runId: seeded.id, jobKey: "build", name: "build" }))!;
  await createAttempt(db, scope, { jobId: job.id, provider: "docker" });
  gh.state.branches.set(odd, SHA("f"));
  const res = await poll(gh);
  expect((await listRuns(db, scope)).find((r) => r.id === seeded.id)!.status).toBe("queued");
  expect(res.refused.some((r) => r.what.includes(odd))).toBe(true);
  expect(gh.state.calls.some((c) => c.path.includes("/git/ref/heads/queue"))).toBe(false);
});

test("the hourly cap is checked before any per-branch forge call", async () => {
  const gh = world();
  const res = await poll(gh, config({ maxRunsPerHour: 1 }));
  expect(res.refused.some((r) => r.reason === "hourly run cap reached")).toBe(true);
  expect(gh.state.calls.some((c) => /\/branches\/queue/.test(c.path))).toBe(false);
});
