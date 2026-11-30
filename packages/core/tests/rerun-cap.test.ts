import { beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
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
    .where(and(eq(schema.jobs.id, jobId)));
}

const rerun = () => rerunJobs(db, scope, { runId, jobs: ["build"], reason: "again" });

test("a superseded cancel and an infra_error do not use the rerun cap", async () => {
  await end("cancelled", "superseded by a newer run");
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

test("the hard limit refuses past 6 attempts whatever the reasons", async () => {
  for (let i = 0; i < 3; i++) {
    await end("cancelled", "drain_cut");
    await rerun();
  }
  for (let i = 0; i < 2; i++) {
    await end("failure");
    await rerun();
  }
  expect((await listAttempts(db, scope, jobId)).length).toBe(6);
  // Both budgets still have room (3 of 5 infra, 2 of 2 user is spent), but 6 attempts is the cap.
  await end("infra_error");
  await expect(rerun()).rejects.toThrow(/limit 6/);
  await end("failure");
  await expect(rerun()).rejects.toMatchObject({ code: "limit" });
});
