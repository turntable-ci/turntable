import { beforeEach, expect, test } from "bun:test";
import { bindRepo, createJob, createRun, type Db, setRunStatus, setRunTree } from "../src/db";
import type { RepoReader } from "../src/poll/onboarding-forge";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let token: string;
let env: DispatchEnv;
let treeAnswer: string | undefined;

const SHA = (c: string) => c.repeat(40);
const TREE = (c: string) => c.repeat(40);
const WF = ".github/workflows/ci.yml";

const reader: RepoReader = {
  defaultBranch: async () => "main",
  head: async () => SHA("a"),
  listWorkflows: async () => [],
  fileAt: async () => undefined,
  treeOf: async () => treeAnswer,
};

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  treeAnswer = undefined;
  env = { registry, db, now: () => Date.now(), repoReader: async () => reader };
  token = (await mintToken(db, { orgId: a.orgId }, "operator")).secret;
  await bindRepo(db, a.scope, {
    forge: "github",
    owner: "acme",
    repo: "web",
    installationId: "1",
  });
});

async function checks(sha: string) {
  const res = await dispatch(env, { kind: "bearer", token }, "checks_for_sha", {
    sha,
    repo: "acme/web",
  });
  if (!res.ok) throw new Error(`${res.error.code} ${res.error.message}`);
  return res.output as Record<string, any>;
}

async function greenRun(sha: string, tree: string, ref = "refs/heads/range-check") {
  const r = await createRun(db, a.scope, { workflowPath: WF, event: "push", ref, sha });
  await setRunTree(db, a.scope, r.id, tree);
  await setRunStatus(db, a.scope, r.id, "success");
  return r;
}

test("a sha with no run shows green_via from an identical-tree green run", async () => {
  const g = await greenRun(SHA("b"), TREE("1"));
  treeAnswer = TREE("1");
  const out = await checks(SHA("c"));
  expect(out.state).toBe("NONE");
  expect(out.green_via).toEqual({
    run_id: g.id,
    sha: SHA("b"),
    ref: "refs/heads/range-check",
    trust_class: null,
  });
});

test("a different tree never matches", async () => {
  await greenRun(SHA("b"), TREE("1"));
  treeAnswer = TREE("2");
  expect((await checks(SHA("c"))).green_via).toBeNull();
  treeAnswer = undefined; // unknown commit
  expect((await checks(SHA("c"))).green_via).toBeNull();
});

test("a recorded tree on the sha's own cancelled run is used, and a failed run never matches", async () => {
  const own = await createRun(db, a.scope, {
    workflowPath: WF,
    event: "push",
    ref: "refs/heads/main",
    sha: SHA("c"),
  });
  await setRunTree(db, a.scope, own.id, TREE("1"));
  await setRunStatus(db, a.scope, own.id, "cancelled");
  const bad = await createRun(db, a.scope, {
    workflowPath: WF,
    event: "push",
    ref: "refs/heads/x",
    sha: SHA("d"),
  });
  await setRunTree(db, a.scope, bad.id, TREE("1"));
  await setRunStatus(db, a.scope, bad.id, "failure");
  expect((await checks(SHA("c"))).green_via).toBeNull();
  const g = await greenRun(SHA("b"), TREE("1"));
  expect((await checks(SHA("c"))).green_via?.run_id).toBe(g.id);
});

test("green_via is informational: no state change, no check, and a finished run of the workflow hides it", async () => {
  const g = await greenRun(SHA("b"), TREE("1"));
  treeAnswer = TREE("1");
  const out = await checks(SHA("c"));
  expect(out.green_via?.run_id).toBe(g.id);
  // the gate fields do not move: still NONE, no runs, no job counts, no check names
  expect(out.state).not.toBe("GREEN");
  expect(out.runs).toEqual([]);
  expect(Object.values(out.counts).every((n) => n === 0)).toBe(true);
  // a red finished run of the workflow on the sha itself: red stays red, no green_via
  const own = await createRun(db, a.scope, {
    workflowPath: WF,
    event: "push",
    ref: "refs/heads/main",
    sha: SHA("c"),
  });
  const j = (await createJob(db, a.scope, { runId: own.id, jobKey: "j", name: "j" }))!;
  expect(j).toBeTruthy();
  await setRunStatus(db, a.scope, own.id, "failure");
  const red = await checks(SHA("c"));
  expect(red.state).toBe("RED");
  expect(red.green_via).toBeNull();
});
