// A sandbox create that timed out (#814) is a pre-sandbox failure: requeued with backoff without
// spending the job's infra retry, up to a bounded total wait, then infra_error with a clear reason.
// "failed to resolve container IP" is a lost sandbox. Doctor shows the recent timeout rate.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { planJob, resolveActions, staticResolver } from "@turntable/act-runner";
import { eq } from "drizzle-orm";
import { SecretRegistry } from "@turntable/redact";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import {
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  getJob,
  listAttempts,
  openDatabase,
  recordExec,
  rerunJobs,
  type Scope,
} from "../src/db";
import * as schema from "../src/db/schema";
import { digestJob } from "../src/ops/definitions/failure-digest";
import { checkCreateTimeouts } from "../src/doctor/checks";
import { NetworkHealth } from "../src/network";
import { type AttemptOutcome, type AttemptRunner, DrainState, Scheduler } from "../src/scheduler";
import { executeJob } from "../src/run/job-exec";
import {
  CreateStats,
  isCreateTimeout,
  isSandboxLostMessage,
  slowCreate,
} from "../src/scheduler/create-stats";
import { classifyInfra } from "../src/checks/mapping";

setDefaultTimeout(30_000);
const world = new FakeWorld();
const opened: Db[] = [];
afterAll(() => {
  world.dispose();
  for (const d of opened) d.close();
});

const timeout: AttemptOutcome = {
  state: "infra_error",
  infraKind: "sandbox_create_failed",
  reason: "Daytona request timed out (POST /sandbox)",
};
const ok: AttemptOutcome = { state: "success", reason: "" };

async function setup(maxWait?: number) {
  const db = openDatabase(":memory:");
  opened.push(db);
  const org = await createOrg(db, { slug: "org-a", name: "org-a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  const scope: Required<Scope> = { orgId: org.id, projectId: project.id };
  const run = await createRun(db, scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  const job = (await createJob(db, scope, { runId: run.id, jobKey: "build", name: "build" }))!;
  await createAttempt(db, scope, { jobId: job.id, provider: "fake" });
  const clock = { t: Date.now() };
  const sched = (runner: AttemptRunner) =>
    new Scheduler({
      db,
      runner,
      providers: () => world.provider(),
      globalCap: 5,
      perOrgCap: 5,
      drain: new DrainState(),
      network: new NetworkHealth({ probe: async () => ({ ok: true, targets: [] }) }),
      infraRetryBackoffMs: 0,
      now: () => clock.t,
      ...(maxWait !== undefined ? { createTimeoutMaxWaitMs: maxWait } : {}),
    });
  const drive = async (s: Scheduler) => {
    for (let i = 0; i < 12; i++) {
      const n = await s.tick();
      await s.idle();
      if (n === 0) break;
    }
  };
  const ctx = { db, scope } as never;
  return { db, scope, job, clock, sched, drive, ctx };
}

describe("create timeout requeue", () => {
  test("a create timeout is requeued without using the infra retry, then the job runs", async () => {
    const t = await setup();
    const outcomes = [timeout, timeout, ok];
    let n = 0;
    const s = t.sched(async (ctx) => {
      await ctx.store.setTrustClass("protected").catch(() => undefined);
      return outcomes[n++]!;
    });
    await t.drive(s);
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all.map((a) => a.state)).toEqual(["infra_error", "infra_error", "success"]);
    expect(all[0]!.errorClass).toStartWith("sandbox_create_timeout");
    expect(all[0]!.infraKind).toBeNull();
    expect(all[1]!.infraKind).toBeNull();
  });

  test("a lost sandbox at create (failed to resolve container IP) is requeued too", async () => {
    const t = await setup();
    const lost: AttemptOutcome = {
      state: "infra_error",
      infraKind: "sandbox_create_failed",
      reason:
        "Daytona 400: failed to resolve container IP after 3 attempts. Is the Sandbox started?",
    };
    const outcomes = [lost, ok];
    let n = 0;
    const s = t.sched(async () => outcomes[n++]!);
    await t.drive(s);
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all.map((a) => a.state)).toEqual(["infra_error", "success"]);
    expect(all[0]!.errorClass).toStartWith("sandbox_create_timeout");
  });

  test("a sandbox lost mid-run before act starts is requeued, through job-exec (#829)", async () => {
    const t = await setup();
    let n = 0;
    const s = t.sched(async (ctx) => {
      if (++n === 2) return ok;
      const prov = world.provider();
      // The sandbox exists and is recorded, then the first exec finds it gone.
      prov.exec.start = async () => {
        throw new Error(
          "Daytona 400 (POST /toolbox): failed to resolve container IP after 3 attempts. Is the Sandbox started?",
        );
      };
      const out = await executeJob(
        {
          provider: prov,
          store: {
            setSandbox: async (_a: string, id: string) => {
              await recordExec(t.db, t.scope, ctx.attempt.id, ctx.attempt.leaseOwner!, {
                sandboxId: id,
              });
            },
            setSandboxDestroyed: async () => {},
            finishJob: async () => {},
            appendLog: async () => {},
            recordStep: async () => {},
          },
          out: () => {},
          registry: new SecretRegistry(),
          image: "img",
          repoTarball: new Uint8Array(1),
          egress: "none" as const,
          signal: ctx.signal,
        } as never,
        { runId: ctx.run.id, jobId: ctx.job.id, attemptId: ctx.attempt.id },
        await resolveActions(
          planJob(
            "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
            "build",
            {
              workflowPath: "w.yml",
              readFile: () => undefined,
            },
          ),
          staticResolver({}),
        ),
      );
      return { state: out.state, reason: out.reason, infraKind: out.infraKind } as AttemptOutcome;
    });
    await t.drive(s);
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all.map((a) => a.state)).toEqual(["infra_error", "success"]);
    expect(all[0]!.sandboxId).not.toBeNull();
    expect(all[0]!.errorClass).toStartWith("sandbox_create_timeout");
    expect(all[0]!.infraKind).toBeNull();
  });

  test("a sandbox lost after an exec, behind a create-timeout requeue, keeps the infra retry (#829)", async () => {
    const t = await setup();
    let n = 0;
    const s = t.sched(async (ctx) => {
      n++;
      await ctx.store.setTrustClass("trusted_pr").catch(() => undefined);
      if (n === 1) return timeout;
      if (n === 3) return ok;
      await recordExec(t.db, t.scope, ctx.attempt.id, ctx.attempt.leaseOwner!, {
        sandboxId: "sb-1",
        execId: "ex-1",
      });
      return {
        state: "infra_error",
        infraKind: "sandbox_lost",
        reason:
          "Daytona 400 (POST /toolbox): failed to resolve container IP. Is the Sandbox started?",
      } as AttemptOutcome;
    });
    await t.drive(s);
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all.map((a) => a.state)).toEqual(["infra_error", "infra_error", "success"]);
    expect(all[1]!.infraKind).toBe("sandbox_lost");
    expect(all[1]!.errorClass ?? "").not.toContain("repeated failures");
  });

  test("a chain that ends on a non-timeout error says so (#829)", async () => {
    const t = await setup(40_000);
    const lost: AttemptOutcome = {
      state: "infra_error",
      infraKind: "sandbox_create_failed",
      reason: "Daytona 400: failed to resolve container IP. Is the Sandbox started?",
    };
    const s = t.sched(async () => {
      t.clock.t += 15_000;
      return lost;
    });
    await t.drive(s);
    const last = (await listAttempts(t.db, t.scope, t.job.id)).at(-1)!;
    expect(last.errorClass ?? "").toContain("the last one not a timeout");
    expect(last.errorClass ?? "").not.toContain("after repeated timeouts");
  });

  test("past the total wait the job ends infra_error with a clear reason", async () => {
    const t = await setup(40_000);
    let n = 0;
    const s = t.sched(async () => {
      t.clock.t += 15_000; // each create burns time on the clock
      n++;
      return timeout;
    });
    await t.drive(s);
    // The wait runs from the attempt after the first timeout: attempt 2 ends inside it (30 s), 3 ends past it (45 s). Attempt starts use real time.
    expect(n).toBe(3);
    const job = await getJob(t.db, t.scope, t.job.id);
    expect(job?.state).toBe("infra_error");
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all.map((a) => a.state)).toEqual(["infra_error", "infra_error", "infra_error"]);
    expect(all[0]!.errorClass).toStartWith("sandbox_create_timeout");
    expect(all[1]!.errorClass).toStartWith("sandbox_create_timeout");
    const last = all.at(-1)!;
    expect(last.errorClass ?? "").not.toStartWith("sandbox_create_timeout");
    expect(last.errorClass ?? "").toContain("after repeated timeouts");
  });

  test("a rerun after an exhausted wait starts a fresh wait", async () => {
    const t = await setup(40_000);
    const s1 = t.sched(async () => {
      t.clock.t += 15_000;
      return timeout;
    });
    await t.drive(s1);
    expect((await getJob(t.db, t.scope, t.job.id))?.state).toBe("infra_error");
    const run = (await getJob(t.db, t.scope, t.job.id))!.runId;
    await rerunJobs(t.db, t.scope, { runId: run, jobs: "failed", reason: "retry" });
    const outcomes = [timeout, ok];
    let n = 0;
    const s2 = t.sched(async () => outcomes[n++]!);
    await t.drive(s2);
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all.at(-1)!.state).toBe("success");
    expect(all.at(-2)!.errorClass).toStartWith("sandbox_create_timeout");
  });

  test("a failure that is not a timeout keeps the old path", async () => {
    const t = await setup();
    const other: AttemptOutcome = {
      state: "infra_error",
      infraKind: "sandbox_create_failed",
      reason: "Daytona rejected the key",
    };
    const outcomes = [other, ok];
    let n = 0;
    const s = t.sched(async () => outcomes[n++]!);
    await t.drive(s);
    const all = await listAttempts(t.db, t.scope, t.job.id);
    expect(all[0]!.infraKind).toBe("sandbox_create_failed");
  });
});

describe("classification and rate", () => {
  test("message classifiers", () => {
    expect(isCreateTimeout("Daytona request timed out (POST /sandbox)")).toBe(true);
    expect(isCreateTimeout("Daytona sandbox did not start within 180000 ms (creating)")).toBe(true);
    expect(isCreateTimeout("key rejected")).toBe(false);
    expect(isCreateTimeout("Daytona request failed: POST /sandbox (TimeoutError)")).toBe(true);
    // A capacity check that timed out, and a 4xx body that mentions a timeout, are not creates.
    expect(isCreateTimeout("Daytona request failed: GET /sandbox (TimeoutError)")).toBe(false);
    expect(isCreateTimeout("Daytona request failed: GET /users/me/usage (TimeoutError)")).toBe(
      false,
    );
    expect(isCreateTimeout("Daytona 400 (POST /sandbox): snapshot timeout setting invalid")).toBe(
      false,
    );
    expect(slowCreate(100_000, [10_000, 12_000, 9_000, 11_000, 10_000])?.factor).toBe(10);
    expect(slowCreate(25_000, [1_000, 1_000, 1_000, 1_000, 1_000])).toBeNull(); // under the floor
    expect(slowCreate(100_000, [10_000, 12_000])).toBeNull(); // too few samples
    expect(slowCreate(20_000, [10_000, 12_000, 9_000, 11_000, 10_000])).toBeNull();
    expect(isSandboxLostMessage("failed to resolve container IP: no IP address found")).toBe(true);
    expect(classifyInfra("Daytona 400: failed to resolve container IP")).toBe("exec_lost");
  });

  test("doctor shows the recent create-timeout rate per provider", () => {
    const clock = { t: 1_000_000 };
    const stats = new CreateStats(() => clock.t);
    expect(checkCreateTimeouts(stats).status).toBe("pass");
    for (const to of [true, true, false, false]) stats.record("daytona", to);
    const c = checkCreateTimeouts(stats);
    expect(c.status).toBe("warn");
    expect(c.summary).toContain("daytona 2/4 (50%)");
    clock.t += 2 * 60 * 60_000; // older than the hour window
    expect(checkCreateTimeouts(stats).summary).toContain("no sandbox create");
  });
});

describe("failure digest flags a slow create (#829)", () => {
  test("3x the recent median is flagged, a normal create is not", async () => {
    const t = await setup();
    const times = [10_000, 12_000, 9_000, 11_000, 10_000];
    const jobs = [t.job];
    for (const [i] of times.entries()) {
      const j = (await createJob(t.db, t.scope, {
        runId: t.job.runId,
        jobKey: `j${i}`,
        name: `j${i}`,
      }))!;
      await createAttempt(t.db, t.scope, { jobId: j.id, provider: "fake" });
      jobs.push(j);
    }
    const stamp = async (jobId: string, ms: number) => {
      const a = (await listAttempts(t.db, t.scope, jobId)).at(-1)!;
      await t.db.orm
        .update(schema.jobAttempts)
        .set({ startedAt: 1_000_000, sandboxCreatedAt: 1_000_000 + ms })
        .where(eq(schema.jobAttempts.id, a.id));
    };
    for (const [i, ms] of times.entries()) await stamp(jobs[i + 1]!.id, ms);
    await stamp(t.job.id, 100_000);
    const slow = await digestJob(t.ctx, { id: t.job.id, jobKey: "build", state: "infra_error" });
    expect(slow.slow_create).toEqual({ create_ms: 100_000, median_ms: 10_500, factor: 9.5 });
    const fine = await digestJob(t.ctx, {
      id: jobs[1]!.id,
      jobKey: "j0",
      state: "infra_error",
    });
    expect(fine.slow_create).toBeNull();
  });
});
