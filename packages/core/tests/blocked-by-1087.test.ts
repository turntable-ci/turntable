// #1087: a concurrency-group wait reports `concurrency` (not `needs`), get_run says what holds
// each job and the run, and an auto-released release dispatch replaces older runs of its ref that
// only wait on an environment hold. Runs on the DIALECT the test env selects (sqlite, or postgres).
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  claimNextAttempt,
  createPolledRun,
  type Db,
  getRun,
  listAttempts,
  listJobs,
  setRunStatus,
} from "../src/db";
import { jobAttempts, jobs as jobsTable } from "../src/db/schema";
import { REPLACED_BY_AUTO_RELEASE } from "../src/db/repos/lease";
import { loadRunDetail } from "../src/ops/definitions/get-run";
import { seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let t: Tenant;

beforeEach(async () => {
  ({ db, a: t } = await seedWorld());
  // The seeded world leaves a queued attempt behind; start from an empty queue.
  while (await claimNextAttempt(db, claimOpts()));
});

type JobSpec = { key: string; name: string; needs: string[] };

async function push(
  n: number,
  o: {
    group?: string | undefined;
    ref?: string;
    jobs?: JobSpec[];
    autoRelease?: boolean;
  } = {},
): Promise<string> {
  const res = await createPolledRun(db, t.scope, {
    repo: "acme/app",
    provider: "test",
    run: {
      workflowPath: ".github/workflows/r.yml",
      event: "push",
      ref: o.ref ?? "refs/tags/v1",
      sha: String(n).padStart(40, "0"),
      concurrencyGroup: "group" in o ? o.group : "dispatch:refs/tags/v1:rel",
    },
    jobs: o.jobs ?? [{ key: "j", name: "j", needs: [] }],
    ...(o.autoRelease
      ? { autoRelease: { signingEnvironment: "sign", runWaived: true, workflowBlobSha: "b" } }
      : {}),
  });
  return res!.run.id;
}

const claimOpts = () => ({
  owner: "w1",
  now: Date.now(),
  leaseMs: 60_000,
  globalCap: 9,
  perOrgCap: 9,
});

/** Holds a run's jobs on an environment, as a protected environment does. */
async function holdOnEnvironment(runId: string, kind: "environment" | "gate" = "environment") {
  await db.orm
    .update(jobsTable)
    .set({ state: "awaiting_approval", approvalKind: kind })
    .where(eq(jobsTable.runId, runId));
  for (const job of await listJobs(db, t.scope, runId)) {
    await db.orm
      .update(jobAttempts)
      .set({ state: "awaiting_approval" })
      .where(eq(jobAttempts.jobId, job.id));
  }
  await setRunStatus(db, t.scope, runId, "awaiting_approval");
}

const detail = (id: string) => loadRunDetail(db, t.scope, id);

describe("concurrency wait (#1087)", () => {
  test("a queued run held by an older run reports concurrency and names the run and group", async () => {
    const older = await push(1);
    await holdOnEnvironment(older);
    const newer = await push(2, {});
    expect(await claimNextAttempt(db, claimOpts())).toBeUndefined();
    const run = await getRun(db, t.scope, newer);
    const [job] = await listJobs(db, t.scope, newer);
    const [attempt] = await listAttempts(db, t.scope, job!.id);
    expect(attempt!.waitingReason).toBe("concurrency");
    const d = await detail(newer);
    expect(d.jobs[0]!.waiting_reason).toBe("concurrency");
    expect(d.jobs[0]!.blocked_by).toMatchObject({
      kind: "concurrency",
      group: run!.concurrencyGroup,
      run_ids: [older],
    });
    expect(d.blocked_by).toEqual([
      expect.objectContaining({
        kind: "concurrency",
        group: run!.concurrencyGroup,
        run_ids: [older],
        job_ids: [job!.id],
      }),
    ]);
  });
});

describe("blocked_by (#1087)", () => {
  test("a job waiting on needs lists the unfinished job keys", async () => {
    const id = await push(1, {
      group: undefined,
      jobs: [
        { key: "build", name: "build", needs: [] },
        { key: "test", name: "test", needs: ["build"] },
      ],
    });
    const d = await detail(id);
    const test_ = d.jobs.find((j) => j.job_key === "test")!;
    expect(test_.blocked_by).toMatchObject({ kind: "needs", job_keys: ["build"] });
    expect(d.jobs.find((j) => j.job_key === "build")!.blocked_by).toBeNull();
    expect(d.blocked_by).toEqual([
      expect.objectContaining({ kind: "needs", job_keys: ["build"], job_ids: [test_.id] }),
    ]);
  });

  test("a job awaiting approval shows approval with its approval_kind", async () => {
    const id = await push(1, { group: undefined });
    await holdOnEnvironment(id, "gate");
    const d = await detail(id);
    expect(d.jobs[0]!.blocked_by).toMatchObject({ kind: "approval", approval_kind: "gate" });
    expect(d.blocked_by[0]).toMatchObject({ kind: "approval", approval_kind: "gate" });
  });

  test("a finished run has nothing blocking it", async () => {
    const id = await push(1, { group: undefined });
    await setRunStatus(db, t.scope, id, "success");
    expect((await detail(id)).blocked_by).toEqual([]);
  });
});

describe("auto-released dispatch behind an environment hold (#1087)", () => {
  test("the re-dispatch replaces the env-held run, audited, and starts at once", async () => {
    const old = await push(1);
    await holdOnEnvironment(old);
    const fresh = await push(2, { autoRelease: true });
    expect((await getRun(db, t.scope, old))?.status).toBe("cancelled");
    const [job] = await listJobs(db, t.scope, old);
    const [att] = await listAttempts(db, t.scope, job!.id);
    expect(att!.errorClass).toContain(REPLACED_BY_AUTO_RELEASE);
    expect(att!.errorClass).toContain(fresh);
    expect((await claimNextAttempt(db, claimOpts()))?.job.runId).toBe(fresh);
  });

  test("without auto-release the older env-held run is kept", async () => {
    const old = await push(1);
    await holdOnEnvironment(old);
    await push(2);
    expect((await getRun(db, t.scope, old))?.status).toBe("awaiting_approval");
  });

  test("a running run, and a run held for another reason, are never cancelled", async () => {
    const running = await push(1);
    expect((await claimNextAttempt(db, claimOpts()))?.job.runId).toBe(running);
    await setRunStatus(db, t.scope, running, "running");
    const gated = await push(2, { ref: "refs/tags/v1" });
    await holdOnEnvironment(gated, "gate");
    await push(3, { autoRelease: true });
    expect((await getRun(db, t.scope, running))?.status).toBe("running");
    expect((await getRun(db, t.scope, gated))?.status).toBe("awaiting_approval");
  });

  test("a run with a job already running is not cancelled even when another job is env-held", async () => {
    const old = await push(1, {
      jobs: [
        { key: "a", name: "a", needs: [] },
        { key: "b", name: "b", needs: [] },
      ],
    });
    const [a, b] = await listJobs(db, t.scope, old);
    await db.orm.update(jobsTable).set({ state: "running" }).where(eq(jobsTable.id, a!.id));
    await db.orm
      .update(jobsTable)
      .set({ state: "awaiting_approval", approvalKind: "environment" })
      .where(eq(jobsTable.id, b!.id));
    await setRunStatus(db, t.scope, old, "awaiting_approval");
    await push(2, { autoRelease: true });
    expect((await getRun(db, t.scope, old))?.status).not.toBe("cancelled");
  });
});
