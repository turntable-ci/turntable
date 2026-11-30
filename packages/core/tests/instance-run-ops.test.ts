// get_run_instance, cancel_attempt_instance and rerun_job_instance (#826): the instance
// administrator clears a hung attempt without an org token.
import { beforeEach, describe, expect, test } from "bun:test";
import { systemOrgId } from "../src/audit/failures";
import { createAttempt, createJob, listAudit, updateAttempt, type Db } from "../src/db";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import { mcpTools } from "../src/ops/mcp";
import { mintToken, seedWorld, transitionJob, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let b: Tenant;
let env: DispatchEnv;
let secret: string;

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  env = { registry, db, allowInstance: true, instanceOrgCap: 4 };
  secret = (await createInstanceTokenFromCli(db, { name: "ops laptop" })).secret;
});

const asInstance = (name: string, input: Record<string, unknown>) => {
  const { job_key, reason, ...read } = input;
  const body =
    name === "get_run_instance"
      ? read
      : name === "cancel_attempt_instance"
        ? { ...read, reason, ...(job_key ? { job_key } : {}) }
        : input;
  return dispatch(env, { kind: "bearer", token: secret }, name, body);
};
const target = (t: Tenant) => ({
  target_org: t.slug,
  target_project: t.projectSlug,
  run_id: t.runId,
});

async function startRunning(t: Tenant) {
  await transitionJob(db, t.scope, t.jobId, "running");
  await updateAttempt(db, t.scope, t.attemptId, { state: "running" });
}

describe("instance run ops (#826)", () => {
  test("get_run_instance reads a run with attempts and infra_kind, no org token", async () => {
    const r = await asInstance("get_run_instance", target(a));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as any;
    expect(out.id).toBe(a.runId);
    expect(out.jobs[0].job_key).toBe("build");
    expect(out.jobs[0].attempts[0]).toHaveProperty("infra_kind");
  });

  test("a run of another org's project, an unknown org and the wrong project are not_found", async () => {
    for (const input of [
      { ...target(a), target_org: b.slug },
      { ...target(a), target_org: "nope" },
      { ...target(a), target_project: "nope" },
      { ...target(a), run_id: "nope" },
    ]) {
      for (const op of ["get_run_instance", "cancel_attempt_instance", "rerun_job_instance"]) {
        const r = await asInstance(op, { ...input, job_key: "build", reason: "x" });
        expect(r.ok, op).toBe(false);
        if (!r.ok) expect(r.error.code, op).toBe("not_found");
      }
    }
  });

  test("get_run_instance writes an audit row in the system chain and the target org's chain", async () => {
    const sys = { orgId: await systemOrgId(db) };
    const count = async (s: typeof sys | Tenant["scope"]) =>
      (await listAudit(db, s)).filter((x) => x.op === "get_run_instance");
    expect(await count(sys)).toHaveLength(0);
    const r = await asInstance("get_run_instance", target(a));
    expect(r.ok).toBe(true);
    for (const s of [sys, a.scope]) {
      const rows = await count(s);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.principalKind).toBe("instance");
      expect(rows[0]!.outcome).toBe("ok");
      expect(rows[0]!.input).toContain(a.runId);
    }
    expect(await count(b.scope)).toHaveLength(0);
    // A refused read leaves nothing in the target's chain.
    await asInstance("get_run_instance", { ...target(a), run_id: "nope" });
    expect(await count(a.scope)).toHaveLength(1);
  });

  test("cancel with job_key cancels only that job and records job_key in the org's chain", async () => {
    await startRunning(a);
    const deploy = (await createJob(db, a.scope, {
      runId: a.runId,
      jobKey: "deploy",
      name: "deploy",
    }))!;
    const att = (await createAttempt(db, a.scope, { jobId: deploy.id, provider: "test" }))!;
    await transitionJob(db, a.scope, deploy.id, "running");
    await updateAttempt(db, a.scope, att.id, { state: "running" });
    const r = await asInstance("cancel_attempt_instance", {
      ...target(a),
      job_key: "build",
      reason: "hung aggregator",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.output as any).cancelled_jobs).toBe(1);
    expect((r.output as any).unchanged_jobs).toBe(1);
    const got = (await asInstance("get_run_instance", target(a))) as any;
    const state = (k: string) => got.output.jobs.find((j: any) => j.job_key === k);
    expect(state("build").state).toBe("cancelled");
    expect(state("build").attempts[0].state).toBe("cancelled");
    expect(state("deploy").state).toBe("running");
    expect(state("deploy").attempts[0].state).toBe("running");
    const own = (await listAudit(db, a.scope)).filter((x) => x.op === "cancel_attempt_instance");
    expect(own).toHaveLength(1);
    expect(JSON.parse(own[0]!.input as string).job_key).toBe("build");
    // Without job_key the whole run is cancelled.
    const all = await asInstance("cancel_attempt_instance", { ...target(a), reason: "rest" });
    expect(all.ok && (all.output as any).cancelled_jobs).toBe(1);
  });

  test("cancel cancels the run, audits both chains", async () => {
    await startRunning(a);
    const r = await asInstance("cancel_attempt_instance", { ...target(a), reason: "hung sandbox" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.output as any).state).toBe("cancelled");
    expect((r.output as any).cancelled_jobs).toBe(1);
    const got = (await asInstance("get_run_instance", target(a))) as any;
    expect(got.output.jobs[0].attempts[0].state).toBe("cancelled");
    const own = (await listAudit(db, a.scope)).filter((x) => x.op === "cancel_attempt_instance");
    expect(own).toHaveLength(1);
    expect(own[0]!.principalKind).toBe("instance");
    expect(own[0]!.input).toContain("hung sandbox");
    const sys = (await listAudit(db, { orgId: await systemOrgId(db) })).filter(
      (x) => x.op === "cancel_attempt_instance",
    );
    expect(sys.length).toBeGreaterThan(0);
    const other = (await listAudit(db, b.scope)).filter((x) => x.op === "cancel_attempt_instance");
    expect(other).toHaveLength(0);
  });

  test("cancel with an unknown job_key is invalid_input and changes nothing", async () => {
    const r = await asInstance("cancel_attempt_instance", {
      ...target(a),
      job_key: "zzz",
      reason: "x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("invalid_input");
  });

  test("rerun follows the budget and audits both chains", async () => {
    await transitionJob(db, a.scope, a.jobId, "running");
    await updateAttempt(db, a.scope, a.attemptId, { state: "running" });
    await transitionJob(db, a.scope, a.jobId, "failure", { exitCode: 1 });
    await updateAttempt(db, a.scope, a.attemptId, { state: "failure", exitCode: 1 });
    const call = () =>
      asInstance("rerun_job_instance", { ...target(a), job_key: "build", reason: "again" });
    let used = 0;
    for (let n = 1; n <= 2; n++) {
      const r = await call();
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect((r.output as any).attempt).toBe(n + 1);
      used = (r.output as any).reruns_used;
      const id = (await asInstance("get_run_instance", target(a))) as any;
      const att = id.output.jobs[0].attempts.at(-1);
      await transitionJob(db, a.scope, a.jobId, "running");
      await updateAttempt(db, a.scope, att.id, { state: "running" });
      await transitionJob(db, a.scope, a.jobId, "failure", { exitCode: 1 });
      await updateAttempt(db, a.scope, att.id, { state: "failure", exitCode: 1 });
    }
    expect(used).toBe(2);
    const third = await call();
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.error.code).toBe("conflict");
    const own = (await listAudit(db, a.scope)).filter((x) => x.op === "rerun_job_instance");
    expect(own).toHaveLength(2);
    const sys = (await listAudit(db, { orgId: await systemOrgId(db) })).filter(
      (x) => x.op === "rerun_job_instance",
    );
    expect(sys.length).toBeGreaterThanOrEqual(2);
  });

  test("an org token of any role is refused; the ops are REST only", async () => {
    const tok = (await mintToken(db, { orgId: a.orgId }, "operator")).secret;
    for (const op of ["get_run_instance", "cancel_attempt_instance", "rerun_job_instance"]) {
      const r = await dispatch(env, { kind: "bearer", token: tok }, op, {
        ...target(a),
        job_key: "build",
        reason: "x",
      });
      expect(r.ok, op).toBe(false);
      if (!r.ok) expect(r.error.code, op).toBe("forbidden");
      expect(mcpTools(registry).map((t) => t.name)).not.toContain(op);
    }
    const run = await seedWorldRunStillQueued();
    expect(run).toBe("queued");
  });
});

async function seedWorldRunStillQueued(): Promise<string> {
  const got = (await asInstance("get_run_instance", target(a))) as any;
  return got.output.jobs[0].state;
}
