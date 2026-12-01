// A reconcile requeue of a drain-cut attempt keeps the drain label (#794), in get_run and job_steps.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drainCutLabel, listAttempts, transitionJob, type Db } from "../src/db";
import * as s from "../src/db/schema";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import { reconcileExpired } from "../src/scheduler";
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

describe("reconcile requeue of a drain-cut attempt (#794)", () => {
  test("cancel_reason says cancelled by deploy drain in get_run and job_steps", async () => {
    const [att] = await listAttempts(db, a.scope, a.jobId);
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "running", leaseOwner: "dead", leaseExpiresAt: 1, errorClass: "drain_cut" })
      .where(eq(s.jobAttempts.id, att!.id));

    await transitionJob(db, a.scope, a.jobId, "running");
    const report = await reconcileExpired(db, () => undefined, { now: () => 10_000 });
    expect(report.resolved).toHaveLength(1);

    const attempts = await listAttempts(db, a.scope, a.jobId);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ state: "infra_error" });
    expect(drainCutLabel(attempts[0]!.errorClass)).toBe("cancelled by deploy drain");
    expect(attempts[0]!.errorClass).toContain("controller_lost");

    const got = await op("get_run", { run_id: a.runId });
    const job = got.jobs.find((j: any) => j.id === a.jobId);
    expect(job.attempts[0].cancel_reason).toBe("cancelled by deploy drain");
    const steps = await op("job_steps", { job_id: a.jobId, attempt: 1 });
    expect(steps.cancel_reason).toBe("cancelled by deploy drain");
  });
});
