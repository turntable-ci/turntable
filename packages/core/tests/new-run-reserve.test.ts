// Small-run reserve (#821): a project's cap keeps slots for light runs, so they do not wait
// behind full runs.
import { beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  claimNextAttempt,
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  getAttempt,
  openDatabase,
  recordTrustClass,
  type Scope,
} from "../src/db";
import { putStoredSetting } from "../src/db/repos/settings";
import { rawExec } from "./ops-helpers";

let db: Db;
let a: Required<Scope>;
const T0 = 1_800_000_000_000;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "org-a", name: "a" });
  const p = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  a = { orgId: org.id, projectId: p.id };
  await db.run((h) =>
    rawExec(h.orm, sql`UPDATE projects SET max_concurrent = 6 WHERE id = ${a.projectId}`),
  );
});

async function queueRun(jobs: number) {
  const run = await createRun(db, a, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  const attempts = [];
  for (let i = 0; i < jobs; i++) {
    const job = (await createJob(db, a, { runId: run.id, jobKey: `j${i}`, name: `j${i}` }))!;
    attempts.push((await createAttempt(db, a, { jobId: job.id, provider: "fake" }))!);
  }
  return { run, attempts };
}

const claim = (perOrgCap = 100) =>
  claimNextAttempt(db, { owner: "w1", leaseMs: 1000, now: T0, globalCap: 100, perOrgCap });

const finish = (id: string) =>
  db.run((h) => rawExec(h.orm, sql`UPDATE job_attempts SET state = 'success' WHERE id = ${id}`));

test("cap 6, two 6-attempt runs then a new run: its first attempt takes the freed reserved slot", async () => {
  const big1 = await queueRun(6);
  const big2 = await queueRun(6);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push((await claim())!.attempt.id);
  // Five slots go to the first run; the reserved sixth to the first attempt of the next run.
  expect(ids.slice(0, 5)).toEqual(big1.attempts.slice(0, 5).map((x) => x.id));
  expect(ids[5]).toBe(big2.attempts[0]!.id);
  const small = await queueRun(2);
  await finish(big1.attempts[0]!.id);
  // One slot is free, but it is the reserve: the runs being served wait, the new run claims.
  expect((await claim())!.attempt.id).toBe(small.attempts[0]!.id);
  expect(await claim()).toBeUndefined();
  const held = await getAttempt(db, a, big1.attempts[5]!.id);
  expect(held!.waitingReason).toBe("project_cap");
  expect((await getAttempt(db, a, big2.attempts[1]!.id))!.waitingReason).toBe("project_cap");
});

test("a light run (4 of 6 jobs skip by if:) is not sized: its first attempt still claims", async () => {
  const big = await queueRun(6);
  for (let i = 0; i < 5; i++) await claim();
  const six = await queueRun(6);
  expect((await claim())!.attempt.id).toBe(six.attempts[0]!.id);
  expect(big.attempts.length).toBe(6);
});

test("cap 2: no reserve, plain first come, first served", async () => {
  await db.run((h) =>
    rawExec(h.orm, sql`UPDATE projects SET max_concurrent = 2 WHERE id = ${a.projectId}`),
  );
  const big = await queueRun(4);
  await queueRun(1);
  const ids = [(await claim())!.attempt.id, (await claim())!.attempt.id];
  expect(ids).toEqual(big.attempts.slice(0, 2).map((x) => x.id));
});

test("cap 3: no reserve either (below 4)", async () => {
  await db.run((h) =>
    rawExec(h.orm, sql`UPDATE projects SET max_concurrent = 3 WHERE id = ${a.projectId}`),
  );
  const big = await queueRun(4);
  await queueRun(1);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await claim())!.attempt.id);
  expect(ids).toEqual(big.attempts.slice(0, 3).map((x) => x.id));
});

test("the reserve is computed from the org quota when it is below the project cap", async () => {
  // Quota 4 (cap 6): the reserve holds 1 of 4, so a run with one attempt running waits at 3.
  await db.run((h) =>
    rawExec(
      h.orm,
      sql`INSERT INTO org_quotas (org_id, max_concurrent, updated_by, updated_at) VALUES (${a.orgId}, 4, 't', 0)`,
    ),
  );
  const big = await queueRun(5);
  const next = await queueRun(2);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await claim())!.attempt.id);
  expect(ids).toEqual(big.attempts.slice(0, 3).map((x) => x.id));
  expect((await claim())!.attempt.id).toBe(next.attempts[0]!.id);
  expect(await claim()).toBeUndefined();
});

test("reserved_slots_new_runs 0 turns the reserve off", async () => {
  await putStoredSetting(
    db,
    { kind: "project", id: a.projectId, orgId: a.orgId },
    "reserved_slots_new_runs",
    0,
    "t",
    T0,
  );
  const big = await queueRun(6);
  await queueRun(2);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push((await claim())!.attempt.id);
  expect(ids).toEqual(big.attempts.map((x) => x.id));
});

test("a value passed in ClaimOptions (a TOML value) wins over the stored one", async () => {
  const big = await queueRun(6);
  await queueRun(2);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const c = await claimNextAttempt(db, {
      owner: "w1",
      leaseMs: 1000,
      now: T0,
      globalCap: 100,
      perOrgCap: 100,
      reserve: new Map([[a.projectId, 0]]),
    });
    ids.push(c!.attempt.id);
  }
  expect(ids).toEqual(big.attempts.map((x) => x.id));
});

test("a large attempt held only by the reserve does not make a yield job preemptable", async () => {
  const org = await createOrg(db, { slug: "org-y", name: "y" });
  const yp = await createProject(db, { orgId: org.id }, { slug: "yp", name: "yp" });
  const y: Required<Scope> = { orgId: org.id, projectId: yp.id };
  await putStoredSetting(
    db,
    { kind: "project", id: y.projectId, orgId: y.orgId },
    "scheduling_class",
    "yield",
    "t",
    T0,
  );
  await db.run((h) =>
    rawExec(h.orm, sql`UPDATE projects SET max_concurrent = 4 WHERE id = ${a.projectId}`),
  );
  const big = await queueRun(4);
  const yrun = await createRun(db, y, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "b".repeat(40),
  });
  const yjob = (await createJob(db, y, { runId: yrun.id, jobKey: "y", name: "y" }))!;
  const yatt = (await createAttempt(db, y, { jobId: yjob.id, provider: "fake" }))!;
  const opts = { owner: "w1", leaseMs: 1000, now: T0, globalCap: 4, perOrgCap: 100 };
  // Record a retryable trust class after each claim, as the scheduler does: only such attempts
  // can be preemption victims, so without it this test could not catch a probe that ignores the reserve.
  const claimAndClass = async () => {
    const c = await claimNextAttempt(db, opts);
    if (c) {
      const scope = { orgId: c.attempt.orgId, projectId: c.attempt.projectId };
      await recordTrustClass(db, scope, c.attempt.id, opts.owner, "trusted_pr");
    }
    return c;
  };
  for (let i = 0; i < 3; i++) await claimAndClass(); // big run: 3 of 4 (reserve holds the last)
  expect((await claimAndClass())!.attempt.id).toBe(yatt.id);
  // Instance full: the held large attempt is not claimable, so it preempts nothing.
  expect(await claimAndClass()).toBeUndefined();
  expect((await getAttempt(db, y, yatt.id))!.state).toBe("running");
  expect((await getAttempt(db, a, big.attempts[3]!.id))!.state).toBe("queued");
});
