// #730: `concurrency_queue_max` queues pending runs of a concurrency group in order instead of
// replacing the older one (GitHub's rule). Off (0, the default), behaviour is unchanged.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  claimNextAttempt,
  createPolledRun,
  type Db,
  getRun,
  groupBlocked,
  putStoredSetting,
  setRunStatus,
} from "../src/db";
import { effectiveConcurrencyQueueMax } from "../src/ops/setting-guard";
import { sql } from "drizzle-orm";
import { DIALECT } from "../src/db/dialect";
import { rawRows, seedWorld, type Tenant } from "./ops-helpers";
import { setProjectSandboxSettings } from "../src/db";

let db: Db;
let t: Tenant;

beforeEach(async () => {
  ({ db, a: t } = await seedWorld());
});

async function push(n: number): Promise<string> {
  const queueMax = await effectiveConcurrencyQueueMax(undefined, db, t.orgId, t.projectId);
  const res = await createPolledRun(db, t.scope, {
    repo: "acme/app",
    provider: "test",
    queueMax,
    run: {
      workflowPath: ".github/workflows/q.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: String(n).padStart(40, "0"),
      concurrencyGroup: "deploy",
    },
    jobs: [{ key: "j", name: "j", needs: [] }],
  });
  return res!.run.id;
}

const statusOf = async (id: string) => (await getRun(db, t.scope, id))?.status;

async function setMax(n: number): Promise<void> {
  await putStoredSetting(
    db,
    { kind: "project", id: t.projectId, orgId: t.orgId },
    "concurrency_queue_max",
    n,
    "test",
    Date.now(),
  );
}

describe("concurrency_queue_max (#730)", () => {
  test("off by default: a newer pending run replaces the older pending one", async () => {
    expect(await effectiveConcurrencyQueueMax(undefined, db, t.orgId, t.projectId)).toBe(0);
    const r1 = await push(1);
    await setRunStatus(db, t.scope, r1, "running");
    const r2 = await push(2);
    const r3 = await push(3);
    expect(await statusOf(r1)).toBe("running");
    expect(await statusOf(r2)).toBe("cancelled");
    expect(await statusOf(r3)).toBe("queued");
  });

  test("on: three pushes to one group wait in order, none replaced", async () => {
    await setMax(5);
    const r1 = await push(1);
    await setRunStatus(db, t.scope, r1, "running");
    const r2 = await push(2);
    const r3 = await push(3);
    const r4 = await push(4);
    expect(await statusOf(r2)).toBe("queued");
    expect(await statusOf(r3)).toBe("queued");
    expect(await statusOf(r4)).toBe("queued");
    // Each waits for every older run, so they start r1, r2, r3, r4.
    const blocked = async (id: string) => groupBlocked(db, (await getRun(db, t.scope, id))!);
    expect(await blocked(r2)).toBe(true);
    await setRunStatus(db, t.scope, r1, "success");
    expect(await blocked(r2)).toBe(false);
    expect(await blocked(r3)).toBe(true);
    await setRunStatus(db, t.scope, r2, "success");
    expect(await blocked(r3)).toBe(false);
    expect(await blocked(r4)).toBe(true);
  });

  test("on: the cap cancels the oldest waiting run, never the running one", async () => {
    await setMax(2);
    const r1 = await push(1);
    await setRunStatus(db, t.scope, r1, "running");
    const r2 = await push(2);
    const r3 = await push(3);
    const r4 = await push(4);
    expect(await statusOf(r1)).toBe("running");
    expect(await statusOf(r2)).toBe("cancelled");
    expect(await statusOf(r3)).toBe("queued");
    expect(await statusOf(r4)).toBe("queued");
  });

  test("on: with nothing started, the run next to start keeps its place", async () => {
    await setMax(1);
    const r1 = await push(1);
    const r2 = await push(2);
    const r3 = await push(3);
    expect(await statusOf(r1)).toBe("queued");
    expect(await statusOf(r2)).toBe("cancelled");
    expect(await statusOf(r3)).toBe("queued");
  });

  test("claimNext skips a 100-run blocked group and claims an unrelated job in one call (#989)", async () => {
    await setMax(100);
    const opts = {
      owner: "w1",
      now: Date.now(),
      leaseMs: 60_000,
      globalCap: 9,
      perOrgCap: 9,
      scanLimit: 50,
    };
    // Start the seeded fixture jobs so only this test's runs are queued.
    while (await claimNextAttempt(db, opts));
    // The group's first run is claimed and running: the 100 runs queued behind it are blocked.
    const first = await push(0);
    expect((await claimNextAttempt(db, opts))?.job.runId).toBe(first);
    await setRunStatus(db, t.scope, first, "running");
    for (let i = 1; i <= 100; i++) await push(i);
    const other = await createPolledRun(db, t.scope, {
      repo: "acme/app",
      provider: "test",
      run: {
        workflowPath: ".github/workflows/o.yml",
        event: "push",
        ref: "refs/heads/other",
        sha: "f".repeat(40),
      },
      jobs: [{ key: "j", name: "j", needs: [] }],
    });
    // The scan budget (50) is below the 100 blocked runs: counting each blocked row against it
    // would end the scan before the unrelated job, which was queued last.
    const claim = await claimNextAttempt(db, opts);
    expect(claim?.job.runId).toBe(other!.run.id);
  });

  test("claimNext's work does not grow with blocked runs, and the blocked say why (#989)", async () => {
    await setMax(100);
    const opts = {
      owner: "w1",
      now: Date.now(),
      leaseMs: 60_000,
      globalCap: 9,
      perOrgCap: 9,
      scanLimit: 1,
    };
    while (await claimNextAttempt(db, opts));
    const first = await push(0);
    expect((await claimNextAttempt(db, opts))?.job.runId).toBe(first);
    await setRunStatus(db, t.scope, first, "running");
    // 40 blocked runs of 3 jobs each: 120 queued rows, none claimable.
    const blocked: string[] = [];
    for (let i = 1; i <= 40; i++) {
      const res = await createPolledRun(db, t.scope, {
        repo: "acme/app",
        provider: "test",
        queueMax: 100,
        run: {
          workflowPath: ".github/workflows/q.yml",
          event: "push",
          ref: "refs/heads/main",
          sha: String(i).padStart(40, "0"),
          concurrencyGroup: "deploy",
        },
        jobs: ["a", "b", "c"].map((k) => ({ key: k, name: k, needs: [] })),
      });
      blocked.push(res!.run.id);
    }
    // Count the selects one claim issues, through a handle that counts `orm.select`.
    let selects = 0;
    const counting: Db = {
      ...db,
      transaction: (fn, o) =>
        db.transaction(
          (tx) =>
            fn({
              ...tx,
              orm: new Proxy(tx.orm, {
                get: (target, prop, recv) => {
                  if (prop === "select") selects++;
                  return Reflect.get(target, prop, recv);
                },
              }),
            }),
          o,
        ),
    };
    expect(await claimNextAttempt(counting, opts)).toBeUndefined();
    // Reading blocked rows would cost at least a run lookup each (10 rows, scan limit) plus group
    // queries; excluded in SQL it is a handful of selects, whatever the group's length.
    expect(selects).toBeLessThan(8);
    // The excluded attempts are still marked as waiting for their group.
    const { jobAttempts } = await import("../src/db/schema");
    const rows = await db.orm.select().from(jobAttempts);
    const reasons = rows.filter((a) => a.state === "queued").map((a) => a.waitingReason);
    expect(reasons.filter((r) => r === "concurrency").length).toBeGreaterThanOrEqual(1);
  });

  test("the live-run probe of a group is served by an index on (org, project, group, status, id) (#989)", async () => {
    const found = await rawRows<{ n: number | string }>(
      db.orm,
      DIALECT === "sqlite"
        ? sql`select count(*) as n from sqlite_master where type = 'index' and name = 'runs_group_live_idx'`
        : sql`select count(*) as n from pg_indexes where indexname = 'runs_group_live_idx'`,
    );
    expect(Number(found[0]?.n)).toBeGreaterThanOrEqual(1);
    if (DIALECT !== "sqlite") return;
    // The probe `groupHeld` runs, as SQLite plans it: a seek on the group and status, not a scan
    // of the group's whole history.
    const plan = await rawRows<{ detail: string }>(
      db.orm,
      sql`explain query plan select 1 from runs as gr where gr.org_id = 'o' and gr.project_id = 'p' and gr.concurrency_group = 'g' and gr.id < 'z' and gr.status in ('queued', 'running', 'awaiting_approval')`,
    );
    expect(plan.map((r) => r.detail).join("\n")).toContain("runs_group_live_idx");
  });

  test("a group-held attempt in a project at its cap is not rewritten on every idle tick (#989)", async () => {
    await setMax(100);
    const opts = {
      owner: "w1",
      now: Date.now(),
      leaseMs: 60_000,
      globalCap: 9,
      perOrgCap: 9,
      scanLimit: 50,
    };
    while (await claimNextAttempt(db, opts));
    const first = await push(0);
    expect((await claimNextAttempt(db, opts))?.job.runId).toBe(first);
    await setRunStatus(db, t.scope, first, "running");
    await setProjectSandboxSettings(db, t.scope, { maxConcurrent: 1 }); // `first` fills it
    await push(1); // queued behind `first`: held by its group, and the project is full
    let updates = 0;
    const counting: Db = {
      ...db,
      transaction: (fn, o) =>
        db.transaction(
          (tx) =>
            fn({
              ...tx,
              orm: new Proxy(tx.orm, {
                get: (target, prop, recv) => {
                  if (prop === "update") updates++;
                  return Reflect.get(target, prop, recv);
                },
              }),
            }),
          o,
        ),
    };
    await claimNextAttempt(counting, opts); // writes the reason once
    updates = 0;
    expect(await claimNextAttempt(counting, opts)).toBeUndefined();
    expect(await claimNextAttempt(counting, opts)).toBeUndefined();
    expect(updates).toBe(0);
  });
});
