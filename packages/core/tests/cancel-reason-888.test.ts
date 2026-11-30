// cancel_reason names every cancel cause (#888): get_run and job_steps, not only drain cuts.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  cancelReason,
  createAttempt,
  createJob,
  createRun,
  type Db,
  drainCutLabel,
  getRun,
  supersedeOlderRuns,
  updateAttempt,
} from "../src/db";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let env: DispatchEnv;
let tok: string;

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  env = { registry, db };
  tok = (await mintToken(db, { orgId: a.orgId }, "release_operator")).secret;
});

async function op<T = any>(name: string, input: unknown): Promise<T> {
  const res = await dispatch(env, { kind: "bearer", token: tok }, name, input);
  if (!res.ok) throw new Error(`${name}: ${res.error.code} ${res.error.message}`);
  return res.output as T;
}

async function groupRun(sha: string) {
  const run = await createRun(db, a.scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "refs/heads/feature",
    sha: sha.repeat(40),
    concurrencyGroup: "deploy-prod",
  });
  const job = (await createJob(db, a.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
  await createAttempt(db, a.scope, { jobId: job.id, provider: "test" });
  return { run, job };
}

async function reasons(runId: string, jobId: string) {
  const got = await op("get_run", { run_id: runId });
  const job = got.jobs.find((j: any) => j.id === jobId);
  const steps = await op("job_steps", { job_id: jobId });
  return { run: job.attempts.at(-1).cancel_reason, steps: steps.cancel_reason };
}

describe("cancel_reason (#888)", () => {
  test("cancel-in-progress names the newer run id and the group, in get_run and job_steps", async () => {
    const old = await groupRun("1");
    const newer = await groupRun("2");
    await supersedeOlderRuns(db, a.scope, (await getRun(db, a.scope, newer.run.id))!, "all");
    const r = await reasons(old.run.id, old.job.id);
    for (const text of [r.run, r.steps]) {
      expect(text).toContain(newer.run.id);
      expect(text).toContain("deploy-prod");
      expect(text).toContain("superseded by a newer run");
    }
  });

  test("a replaced pending run names the newer run and the group", async () => {
    const running = await groupRun("1");
    await updateAttemptRunning(running.job.id);
    const pending = await groupRun("2");
    const newest = await groupRun("3");
    await supersedeOlderRuns(db, a.scope, (await getRun(db, a.scope, newest.run.id))!, "pending");
    const r = await reasons(pending.run.id, pending.job.id);
    expect(r.run).toContain(newest.run.id);
    expect(r.run).toContain("deploy-prod");
    expect(r.steps).toBe(r.run);
  });

  test("an operator or token cancel names who", async () => {
    await op("cancel", { run_id: a.runId });
    const r = await reasons(a.runId, a.jobId);
    expect(r.run).toStartWith("cancelled by token:");
    expect(r.steps).toBe(r.run);
  });

  test("an incident freeze says so", async () => {
    await updateAttemptRunning(a.jobId);
    await op("incident_freeze", { reason: "test freeze" });
    const r = await reasons(a.runId, a.jobId);
    expect(r.run).toBe("cancelled by incident freeze");
  });

  test("every cause yields a non-empty reason; a live attempt has none", () => {
    for (const ec of [
      "branch deleted",
      "pull request closed",
      "cancelled locally (interrupted)",
      "preempted",
      "replaced by a newer push to the pull request (run X)",
      null, // cancelled before causes were recorded
    ]) {
      expect(cancelReason("cancelled", ec)?.length).toBeGreaterThan(0);
    }
    expect(cancelReason("cancelled", "drain_cut")).toBe(drainCutLabel("drain_cut"));
    expect(cancelReason("running", null)).toBeNull();
    expect(cancelReason("success", null)).toBeNull();
  });
});

async function updateAttemptRunning(jobId: string): Promise<void> {
  const { listAttempts, listJobs, getJob, setRunStatus, transitionJob } = await import("../src/db");
  const [att] = await listAttempts(db, a.scope, jobId);
  await updateAttempt(db, a.scope, att!.id, { state: "running" });
  await transitionJob(db, a.scope, jobId, "running");
  const [job] = await listJobs(db, a.scope, (await getJob(db, a.scope, jobId))!.runId);
  await setRunStatus(db, a.scope, job!.runId, "running");
}
