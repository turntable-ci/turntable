// The run summary adds up provider_capacity wait time (#830).
import { expect, test } from "bun:test";
import {
  claimNextAttempt,
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  openDatabase,
} from "../src/db";
import { recordCapacityWait } from "../src/db/repos/lease";
import { instanceRunSummary } from "../src/db/repos/run-summary";

const T0 = 1_800_000_000_000;

async function runningAttempt() {
  const db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "org-a", name: "a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  const scope = { orgId: org.id, projectId: project.id };
  const run = await createRun(db, scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  const job = (await createJob(db, scope, { runId: run.id, jobKey: "b", name: "b", needs: [] }))!;
  await createAttempt(db, scope, { jobId: job.id, provider: "fake" });
  const claimed = await claimNextAttempt(db, {
    owner: "w1",
    leaseMs: 60_000,
    now: T0,
    globalCap: 10,
    perOrgCap: 10,
  });
  return { db, scope, id: claimed!.attempt.id };
}

test("run summary adds the waited time up", async () => {
  const { db, scope, id } = await runningAttempt();
  await recordCapacityWait(db, scope, id, "w1", "start", T0);
  await recordCapacityWait(db, scope, id, "w1", "end", T0 + 90_000);
  const cells = await instanceRunSummary(db, 0, T0 + 100_000);
  expect(cells.reduce((n, c) => n + c.capacityWaitMs, 0)).toBe(90_000);
});
