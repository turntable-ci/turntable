// The usage report (#743): per-job rows, daily totals per org and provider equal the sum of the
// rows, a reader sees only its own org, and the rows carry the berth id and an estimated cost.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createAttempt,
  deleteProjectCascade,
  type Db,
  getAttempt,
  recordJobUsage,
  recordLateSandboxDestroyed,
  usageByDay,
} from "../src/db";
import { estimateCostMicroUsd } from "../src/berth-catalog";
import * as s from "../src/db/schema";
import { upsertBootProvider } from "../src/scheduler/provider-registry";
import { dispatch, registry } from "../src/ops";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const DAY = 86_400_000;
const D0 = Date.UTC(2026, 10, 20);
const NOW = D0 + 2 * DAY + 12 * 3_600_000;

let db: Db;
let a: Tenant;
let b: Tenant;
beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
});

/** An attempt that had a sandbox for `mins` minutes, ready `readyMs` after create. */
async function job(t: Tenant, provider: string, day: number, mins: number, readyMs: number | null) {
  const att = (await createAttempt(db, t.scope, { jobId: t.jobId, provider }))!;
  const created = D0 + day * DAY + 3_600_000;
  await db.orm
    .update(s.jobAttempts)
    .set({
      sandboxCreatedAt: created,
      sandboxDestroyedAt: created + mins * 60_000,
      sandboxReadyAt: readyMs === null ? null : created + readyMs,
      sandboxClass: "container",
      state: "success",
      finishedAt: created + mins * 60_000,
    })
    .where(eq(s.jobAttempts.id, att.id));
  await recordJobUsage(db.orm, (await getAttempt(db, t.scope, att.id))!, NOW);
  return att.id;
}

describe("usage rows", () => {
  test("daily totals per org and provider equal the sum of the job rows", async () => {
    await job(a, "daytona", 2, 10, 2000);
    await job(a, "daytona", 2, 20, 4000);
    await job(a, "docker", 2, 5, null);
    await job(a, "daytona", 1, 60, 1000);
    await job(b, "daytona", 2, 99, 1000);
    const rows = await usageByDay(db, a.scope, { fromDay: "2026-11-20", toDay: "2026-11-22" });
    const today = rows.find((r) => r.day === "2026-11-22" && r.provider === "daytona")!;
    expect(today).toMatchObject({ jobs: 2, wallMs: 30 * 60_000, avgCreateToReadyMs: 3000 });
    const all = await db.orm.select().from(s.jobUsage);
    const mine = all.filter((r) => r.orgId === a.scope.orgId);
    expect(rows.reduce((n, r) => n + r.wallMs, 0)).toBe(mine.reduce((n, r) => n + r.wallMs, 0));
    expect(rows.reduce((n, r) => n + r.estCostMicroUsd, 0)).toBe(
      mine.reduce((n, r) => n + (r.estCostMicroUsd ?? 0), 0),
    );
    expect(rows.find((r) => r.provider === "docker")!.pricedJobs).toBe(0);
    // The instance view spans both orgs and still sums the rows.
    const inst = await usageByDay(db, undefined, { fromDay: "2026-11-20", toDay: "2026-11-22" });
    expect(inst.reduce((n, r) => n + r.wallMs, 0)).toBe(all.reduce((n, r) => n + r.wallMs, 0));
  });

  test("an attempt with no sandbox writes no row, and a row is written once", async () => {
    const att = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "daytona" }))!;
    await recordJobUsage(db.orm, (await getAttempt(db, a.scope, att.id))!, NOW);
    expect(await db.orm.select().from(s.jobUsage)).toHaveLength(0);
    const id = await job(a, "daytona", 2, 10, 1000);
    await recordJobUsage(db.orm, (await getAttempt(db, a.scope, id))!, NOW);
    expect(await db.orm.select().from(s.jobUsage)).toHaveLength(1);
  });

  test("the cost estimate is priced for daytona and null for docker", () => {
    expect(estimateCostMicroUsd("daytona", {}, 3_600_000)).toBeGreaterThan(0);
    expect(estimateCostMicroUsd("docker", {}, 3_600_000)).toBeNull();
  });

  test("the estimate follows the realised size, not the minimum", () => {
    const min = estimateCostMicroUsd("daytona", {}, 3_600_000)!;
    const big = estimateCostMicroUsd(
      "daytona",
      { cpus: 4, memoryMb: 8192, diskGb: 30 },
      3_600_000,
    )!;
    expect(big).toBeGreaterThan(min * 3);
  });
});

describe("attempts that end without the worker's finish", () => {
  /** A cancelled attempt (the worker's finish is fenced out) with a sandbox not yet destroyed. */
  async function cancelled(): Promise<string> {
    const att = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "daytona" }))!;
    const created = D0 + DAY + 3_600_000;
    await db.orm
      .update(s.jobAttempts)
      .set({
        state: "cancelled",
        finishedAt: created + 10 * 60_000,
        sandboxId: "sbx-1",
        sandboxCreatedAt: created,
        sandboxCpus: 4,
        sandboxMemoryMb: 8192,
        sandboxDiskGb: 30,
        sandboxClass: "large",
      })
      .where(eq(s.jobAttempts.id, att.id));
    return att.id;
  }
  const win = { fromDay: "2026-11-20", toDay: "2026-11-22" };

  test("a cancelled attempt gets a row at its size, with the finish as its end", async () => {
    const id = await cancelled();
    const [r] = await usageByDay(db, a.scope, win, NOW);
    expect(r).toMatchObject({ jobs: 1, wallMs: 10 * 60_000 });
    const [row] = await db.orm.select().from(s.jobUsage).where(eq(s.jobUsage.attemptId, id));
    expect(row).toMatchObject({ sizeClass: "large", cpus: 4, containerType: "container" });
  });

  test("a late destroy moves the row, and a second report writes nothing new", async () => {
    const id = await cancelled();
    await usageByDay(db, a.scope, win, NOW);
    const at = D0 + DAY + 3_600_000 + 40 * 60_000;
    expect(await recordLateSandboxDestroyed(db, a.scope, id, { sandboxId: "sbx-1", at })).toBe(
      true,
    );
    const [r] = await usageByDay(db, a.scope, win, NOW);
    expect(r).toMatchObject({ jobs: 1, wallMs: 40 * 60_000 });
    expect(await db.orm.select().from(s.jobUsage)).toHaveLength(1);
  });
});

describe("usage_report", () => {
  test("a reader gets its own org over the op, and the shape is read-only MCP", async () => {
    await job(a, "daytona", 2, 30, 1000);
    await job(b, "daytona", 2, 45, 1000);
    const tok = (await mintToken(db, a.scope, "reader")).secret;
    const r = await dispatch(
      { registry, db, now: () => NOW },
      { kind: "bearer", token: tok },
      "usage_report",
      { days: 3 },
    );
    expect(r.ok).toBe(true);
    const out = (r as { output: any }).output;
    expect(out.total_jobs).toBe(1);
    expect(out.total_wall_minutes).toBe(30);
    expect(out.rows[0]).toMatchObject({ day: "2026-11-22", provider: "daytona", jobs: 1 });
    expect(registry.get("usage_report")).toMatchObject({ effect: "read", mcp: true });
    expect(registry.get("instance_usage_report")).toMatchObject({ effect: "read", mcp: false });
  });

  test("an attempt on a provider row is priced and reported by the row's kind (#906)", async () => {
    await upsertBootProvider(db, "daytona", {});
    const id = await job(a, "default", 2, 60, 1000);
    const [row] = await db.orm.select().from(s.jobUsage).where(eq(s.jobUsage.attemptId, id));
    expect(row).toMatchObject({ provider: "daytona", containerType: "container" });
    expect(row!.estCostMicroUsd).not.toBeNull();
    const days = await usageByDay(db, a.scope, { fromDay: "2026-11-22", toDay: "2026-11-22" });
    expect(days.map((d) => d.provider)).toEqual(["daytona"]);
  });

  test("past usage keeps the kind it ran on after a kind change or a row removal (#906)", async () => {
    await upsertBootProvider(db, "daytona", {});
    const id = await job(a, "default", 2, 60, 1000);
    const win = { fromDay: "2026-11-22", toDay: "2026-11-22" };
    const read = async () =>
      (await db.orm.select().from(s.jobUsage).where(eq(s.jobUsage.attemptId, id)))[0]!;
    const before = await read();
    expect(before.provider).toBe("daytona");
    expect(before.estCostMicroUsd).not.toBeNull();
    // A later boot with another kind on the default row must not reprice past usage.
    await upsertBootProvider(db, "docker", {});
    await usageByDay(db, a.scope, win, NOW);
    expect(await read()).toMatchObject({
      provider: "daytona",
      estCostMicroUsd: before.estCostMicroUsd,
    });
    // Nor does removing the row.
    await db.orm.delete(s.sandboxProviders).where(eq(s.sandboxProviders.name, "default"));
    const days = await usageByDay(db, a.scope, win, NOW);
    expect(await read()).toMatchObject({
      provider: "daytona",
      estCostMicroUsd: before.estCostMicroUsd,
    });
    expect(days.map((d) => d.provider)).toEqual(["daytona"]);
    expect(days[0]!.estCostMicroUsd).toBe(before.estCostMicroUsd!);
  });

  test("an attempt with no usage row is priced by the kind recorded when it started (#906)", async () => {
    await upsertBootProvider(db, "daytona", {});
    // A cancelled attempt on `default`, whose kind the scheduler snapshotted at its start. No usage
    // row exists yet: nothing has opened a report.
    const att = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "default" }))!;
    const created = D0 + 2 * DAY + 3_600_000;
    await db.orm
      .update(s.jobAttempts)
      .set({
        providerKind: "daytona",
        state: "cancelled",
        sandboxId: "sbx-2",
        sandboxCreatedAt: created,
        finishedAt: created + 60 * 60_000,
        sandboxCpus: 2,
        sandboxMemoryMb: 4096,
        sandboxDiskGb: 10,
        sandboxClass: "container",
      })
      .where(eq(s.jobAttempts.id, att.id));
    expect(await db.orm.select().from(s.jobUsage).where(eq(s.jobUsage.attemptId, att.id))).toEqual(
      [],
    );
    // The default row changes kind before the first report.
    await upsertBootProvider(db, "docker", {});
    const days = await usageByDay(db, a.scope, { fromDay: "2026-11-22", toDay: "2026-11-22" }, NOW);
    expect(days.map((d) => d.provider)).toEqual(["daytona"]);
    const [row] = await db.orm.select().from(s.jobUsage).where(eq(s.jobUsage.attemptId, att.id));
    expect(row).toMatchObject({ provider: "daytona", containerType: "container" });
    expect(row!.estCostMicroUsd).not.toBeNull();
  });

  test("usage rows outlive the project that earned them", async () => {
    const id = await job(a, "daytona", 2, 10, 2000);
    expect(await deleteProjectCascade(db, a.scope, a.projectId)).toBe(true);
    const left = await db.orm.select().from(s.jobUsage).where(eq(s.jobUsage.attemptId, id));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ orgId: a.scope.orgId, projectId: a.projectId });
  });
});
