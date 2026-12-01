import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  listAttempts,
  openDatabase,
  rerunJobs,
  schema,
  type Scope,
} from "../src/db";
import {
  PREEMPTED,
  REPLACED_BY_PENDING_RUN,
  REPLACED_BY_PR_PUSH,
  SUPERSEDED_BY_RUN,
  supersededReason,
} from "../src/db/repos/lease";
import { isSupersededOrDrained } from "../src/db/repos/rerun";

let db: Db;
let scope: Required<Scope>;
let runId: string;
let jobId: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "a", name: "a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  scope = { orgId: org.id, projectId: project.id };
  const run = await createRun(db, scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  runId = run.id;
  jobId = (await createJob(db, scope, { runId, jobKey: "build", name: "build", needs: [] }))!.id;
  await createAttempt(db, scope, { jobId, provider: "fake" });
});

/** Ends the job's latest attempt (and the job) in `state`, as the scheduler would. */
async function end(state: string, errorClass: string | null = null): Promise<void> {
  const latest = (await listAttempts(db, scope, jobId)).at(-1)!;
  await db.orm
    .update(schema.jobAttempts)
    .set({ state, errorClass } as never)
    .where(eq(schema.jobAttempts.id, latest.id));
  await db.orm
    .update(schema.jobs)
    .set({ state } as never)
    .where(eq(schema.jobs.id, jobId));
}

const rerun = () => rerunJobs(db, scope, { runId, jobs: ["build"], reason: "again" });

test("a superseded cancel and an infra_error do not use the rerun cap", async () => {
  await end("cancelled", supersededReason("all", { id: "run_x", concurrencyGroup: "g" }));
  await rerun(); // replaces the superseded attempt
  await end("infra_error");
  await rerun(); // replaces the infra_error
  await end("failure");
  await rerun(); // user rerun 1
  await end("failure");
  await rerun(); // user rerun 2
  expect((await listAttempts(db, scope, jobId)).length).toBe(5);
  await end("failure");
  await expect(rerun()).rejects.toMatchObject({ code: "limit" });
});

test("two real failures still cap at two reruns", async () => {
  await end("failure");
  await rerun();
  await end("failure");
  await rerun();
  await end("failure");
  await expect(rerun()).rejects.toThrow(/already rerun 2 times/);
});

test("a drain cut does not use the rerun cap", async () => {
  for (let i = 0; i < 3; i++) {
    await end("cancelled", "drain_cut");
    await rerun();
  }
  await end("failure");
  await rerun();
  await end("failure");
  await rerun();
  expect((await listAttempts(db, scope, jobId)).length).toBe(6);
});

test("isSupersededOrDrained matches reasons built by the writers", () => {
  const run = { id: "run_x", concurrencyGroup: "ci-main" };
  expect(isSupersededOrDrained(supersededReason("all", run))).toBe(true);
  expect(isSupersededOrDrained(supersededReason("pending", run))).toBe(true);
  expect(isSupersededOrDrained(REPLACED_BY_PR_PUSH)).toBe(true);
  expect(isSupersededOrDrained(`${REPLACED_BY_PR_PUSH} (concurrency group "g")`)).toBe(true);
  expect(isSupersededOrDrained(`${SUPERSEDED_BY_RUN} ${run.id}`)).toBe(true);
  expect(isSupersededOrDrained(`${REPLACED_BY_PENDING_RUN} ${run.id}`)).toBe(true);
  expect(isSupersededOrDrained("test failed")).toBe(false);
  expect(isSupersededOrDrained(null)).toBe(false);
});

test("a cancel with the stored superseded reason does not use the rerun cap", async () => {
  const run = { id: "run_x", concurrencyGroup: "ci-main" };
  for (const reason of [
    supersededReason("all", run),
    supersededReason("pending", run),
    REPLACED_BY_PR_PUSH,
  ]) {
    await end("cancelled", reason);
    await rerun();
  }
  await end("failure");
  await rerun();
  await end("failure");
  await rerun();
  expect((await listAttempts(db, scope, jobId)).length).toBe(6);
});

test("automatic retries and preempted attempts do not use the rerun budgets", async () => {
  // Attempts without a rerun reason: infra retries and a real preempted one.
  for (let i = 1; i < 10; i++) {
    if (i === 3) await end("cancelled", PREEMPTED);
    else await end("infra_error");
    await createAttempt(db, scope, { jobId, provider: "fake" });
  }
  expect((await listAttempts(db, scope, jobId)).length).toBe(10);
  await end("failure");
  await rerun(); // both budgets are unspent, so the rerun is allowed
  await end("failure");
  await rerun();
  await end("failure");
  await expect(rerun()).rejects.toThrow(/already rerun 2 times/);
});

test("reruns of the same job key in other runs on the commit share the budgets", async () => {
  const other = await createRun(db, scope, {
    workflowPath: "b.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  const otherJob = (await createJob(db, scope, {
    runId: other.id,
    jobKey: "build",
    name: "build",
    needs: [],
  }))!;
  await createAttempt(db, scope, { jobId: otherJob.id, provider: "fake" });
  const endOther = async (state: string) => {
    const latest = (await listAttempts(db, scope, otherJob.id)).at(-1)!;
    await db.orm
      .update(schema.jobAttempts)
      .set({ state } as never)
      .where(eq(schema.jobAttempts.id, latest.id));
    await db.orm
      .update(schema.jobs)
      .set({ state } as never)
      .where(eq(schema.jobs.id, otherJob.id));
  };
  const rerunOther = () =>
    rerunJobs(db, scope, { runId: other.id, jobs: ["build"], reason: "again" });
  // Two job-outcome reruns in the other run spend this run's job-outcome budget.
  await endOther("failure");
  await rerunOther();
  await endOther("failure");
  await rerunOther();
  await end("failure");
  await expect(rerun()).rejects.toThrow(/already rerun 2 times/);
  // The infra budget is separate and still has its 5 reruns here.
  await end("infra_error");
  await rerun();
  expect((await listAttempts(db, scope, jobId)).length).toBe(2);
});

test("a try run is capped by its own reruns, and takes none of a real run's", async () => {
  const plan = JSON.stringify({ tryPatch: { patch: "p", approvalExempt: true } });
  await db.orm.update(schema.runs).set({ plan }).where(eq(schema.runs.id, runId));
  await end("failure");
  await rerun();
  await end("failure");
  await rerun();
  await end("failure");
  await expect(rerun()).rejects.toThrow(/already rerun 2 times/);
});
