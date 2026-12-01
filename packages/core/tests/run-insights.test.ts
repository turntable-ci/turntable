// run_insights (#844): bucketed run and job duration, filters, drill-down, bounds and the plan.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  compareAttemptsQuery,
  createAttempt,
  createJob,
  createRun,
  type Db,
  INSIGHTS_MAX_ROWS,
  insightJobsQuery,
  insightRunsQuery,
  percentile,
  upsertStep,
} from "../src/db";
import * as s from "../src/db/schema";
import { dispatch, registry } from "../src/ops";
import { settingsRegistry } from "../src/settings/definitions";
import { createSettingsRuntime } from "../src/settings/resolve";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";
import { onPostgres } from "./pg-mode";

const DAY = 86_400_000;
const D0 = Date.UTC(2026, 10, 20);
const NOW = D0 + 5 * DAY;
let db: Db;
let a: Tenant;
let b: Tenant;
beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
});

async function run(
  t: Tenant,
  o: { at: number; secs: number | null; event?: string; ref?: string; status?: string },
) {
  const r = await createRun(db, t.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: o.event ?? "push",
    ref: o.ref ?? "refs/heads/main",
  });
  await db.orm
    .update(s.runs)
    .set({
      createdAt: o.at,
      startedAt: o.secs === null ? null : o.at,
      finishedAt: o.secs === null ? null : o.at + o.secs * 1000,
      status: (o.status ?? "success") as "success",
    })
    .where(eq(s.runs.id, r.id));
  return r.id;
}

const call = async (t: Tenant, input: Record<string, unknown>, price?: string) => {
  const tok = (await mintToken(db, t.scope, "reader")).secret;
  const r = await dispatch(
    {
      registry,
      db,
      now: () => NOW,
      settings: createSettingsRuntime(
        settingsRegistry,
        price === undefined ? {} : { TURNTABLE_SANDBOX_COST_PER_VCPU_MINUTE: price },
      ),
    },
    { kind: "bearer", token: tok },
    "run_insights",
    input,
  );
  return r as { ok: boolean; output: any };
};

describe("run_insights breakdown and sandbox cost", () => {
  test("stacks queue by reason, create, setup, steps and teardown; prices sandbox minutes", async () => {
    const id = await run(a, { at: D0 + 1000, secs: 70 });
    const job = (await createJob(db, a.scope, { runId: id, jobKey: "b", name: "B" }))!;
    const att = (await createAttempt(db, a.scope, { jobId: job.id, provider: "fake" }))!;
    const at = D0 + 1000;
    await db.orm
      .update(s.jobAttempts)
      .set({
        createdAt: at,
        startedAt: at + 4000,
        waitedMs: JSON.stringify({ needs: 1000, project_cap: 2000, provider_capacity: 9000 }),
        sandboxCpus: 2,
        sandboxCreatedAt: at + 6000,
        sandboxDestroyedAt: at + 66_000,
        finishedAt: at + 65_000,
        state: "success",
      })
      .where(eq(s.jobAttempts.id, att.id));
    await upsertStep(db, a.scope, {
      attemptId: att.id,
      stepKey: "s1",
      stage: "main",
      index: 0,
      name: "run",
      startedAt: at + 10_000,
      finishedAt: at + 62_000,
    });
    await upsertStep(db, a.scope, {
      attemptId: att.id,
      stepKey: "pre1",
      stage: "pre",
      index: 0,
      name: "checkout",
      startedAt: at + 7000,
      finishedAt: at + 9000,
    });
    await upsertStep(db, a.scope, {
      attemptId: att.id,
      stepKey: "post1",
      stage: "post",
      index: 0,
      name: "cleanup",
      startedAt: at + 62_000,
      finishedAt: at + 64_000,
    });
    const w = { from: new Date(D0).toISOString(), to: new Date(D0 + DAY).toISOString() };
    const r = await call(a, { ...w, bucket_start: w.from }, "0.25");
    const bd = r.output.series[0].breakdown;
    expect(bd).toMatchObject({
      attempts: 1,
      queue_ms: 4000,
      create_ms: 2000,
      setup_ms: 3000,
      steps_ms: 53_000,
      post_ms: 2000,
      teardown_ms: 2000,
    });
    expect(bd.queue_by_reason_ms).toEqual({ needs: 1000, project_cap: 2000, unattributed: 1000 });
    expect(r.output.series[0].sandbox).toMatchObject({ attempts: 1, minutes: 1, cost: 0.5 });
    expect(r.output.drilldown[0]).toMatchObject({ sandbox_minutes: 1, cost: 0.5 });
    // provider_capacity wait is inside create, so it is not also a queue reason.
    expect(bd.queue_by_reason_ms.provider_capacity).toBeUndefined();
    // ... and it is reported as its own part of create.
    expect(bd.create_capacity_ms).toBe(2000);
    expect((await call(a, w)).output.totals.sandbox.cost).toBeNull();
    expect((await call(b, w)).output.totals.breakdown.attempts).toBe(0);
  });
});

describe("run_insights setup", () => {
  test("checkout, toolchain and install steps in the main stage count as setup", async () => {
    const id = await run(a, { at: D0 + 1000, secs: 70 });
    const job = (await createJob(db, a.scope, { runId: id, jobKey: "c", name: "C" }))!;
    const att = (await createAttempt(db, a.scope, { jobId: job.id, provider: "fake" }))!;
    const at = D0 + 1000;
    await db.orm
      .update(s.jobAttempts)
      .set({
        createdAt: at,
        startedAt: at + 1000,
        sandboxCreatedAt: at + 2000,
        sandboxDestroyedAt: at + 60_000,
        finishedAt: at + 59_000,
        state: "success",
      })
      .where(eq(s.jobAttempts.id, att.id));
    const steps: [string, number, number][] = [
      ["actions/checkout@abc", 3000, 5000],
      ["oven-sh/setup-bun@abc", 5000, 6000],
      ["bun install --frozen-lockfile", 6000, 12_000],
      ["bun test", 12_000, 50_000],
      ["bun install later", 50_000, 52_000],
    ];
    for (const [i, [name, st, fin]] of steps.entries()) {
      await upsertStep(db, a.scope, {
        attemptId: att.id,
        stepKey: `m${i}`,
        stage: "main",
        index: i,
        name,
        startedAt: at + st,
        finishedAt: at + fin,
      });
    }
    const w = { from: new Date(D0).toISOString(), to: new Date(D0 + DAY).toISOString() };
    const bd = (await call(a, w)).output.series[0].breakdown;
    // Setup ends at the install; a later install is the job's own work.
    expect(bd).toMatchObject({ create_ms: 1000, setup_ms: 10_000, steps_ms: 40_000 });
  });
});

describe("run_insights", () => {
  test("buckets by day with p50 and p95 and totals", async () => {
    for (const secs of [10, 20, 30, 40, 100]) await run(a, { at: D0 + 1000, secs });
    await run(a, { at: D0 + DAY + 5, secs: 7 });
    const r = await call(a, {
      from: new Date(D0).toISOString(),
      to: new Date(D0 + 3 * DAY).toISOString(),
    });
    expect(r.ok).toBe(true);
    const [d0, d1] = r.output.series;
    expect(d0.runs).toMatchObject({ count: 5, finished: 5, p50_ms: 30_000, p95_ms: 100_000 });
    expect(d1.runs).toMatchObject({ count: 1, p50_ms: 7000 });
    expect(r.output.totals.runs.count).toBe(6);
  });

  test("filters by event, branch and conclusion; unfinished runs count but add no duration", async () => {
    await run(a, { at: D0 + 10, secs: 10, event: "pull_request", ref: "refs/heads/feat" });
    await run(a, { at: D0 + 20, secs: 50, status: "failure" });
    await run(a, { at: D0 + 30, secs: null, status: "running" });
    const w = { from: new Date(D0).toISOString(), to: new Date(D0 + DAY).toISOString() };
    expect((await call(a, { ...w, event: "pull_request" })).output.totals.runs.count).toBe(1);
    expect((await call(a, { ...w, branch: "feat" })).output.totals.runs.count).toBe(1);
    expect((await call(a, { ...w, conclusion: "failure" })).output.totals.runs.p95_ms).toBe(50_000);
    expect((await call(a, w)).output.totals.runs).toMatchObject({ count: 3, finished: 2 });
  });

  test("branch also matches a pull request's head branch; job filters in SQL; jobs bucket by their run", async () => {
    const pr = await run(a, {
      at: D0 + 10,
      secs: 10,
      event: "pull_request",
      ref: "refs/pull/7/head",
    });
    await db.orm.update(s.runs).set({ headBranch: "feat" }).where(eq(s.runs.id, pr));
    const other = await run(a, { at: D0 + 20, secs: 10 });
    await createJob(db, a.scope, { runId: pr, jobKey: "build", name: "Build" });
    await createJob(db, a.scope, { runId: other, jobKey: "lint", name: "Lint" });
    // A job created long after its run still counts in the run's bucket.
    await db.orm
      .update(s.jobs)
      .set({ createdAt: D0 + 3 * DAY })
      .where(eq(s.jobs.runId, pr));
    const w = { from: new Date(D0).toISOString(), to: new Date(D0 + DAY).toISOString() };
    const byBranch = await call(a, { ...w, branch: "feat", event: "pull_request" });
    expect(byBranch.output.totals.runs.count).toBe(1);
    const byJob = await call(a, { ...w, job: "Build" });
    expect(byJob.output.totals.runs.count).toBe(1);
    expect(byJob.output.totals.jobs.count).toBe(1);
    expect(byJob.output.series).toHaveLength(1);
    expect(byJob.output.truncated).toBe(false);
    expect(byJob.output.series[0].partial).toBe(false);
    expect(byJob.output.covered_from).toBe(w.from);
    expect((await call(a, { ...w, job: "lint" })).output.totals.jobs.count).toBe(1);
    expect((await call(a, { ...w, conclusion: "awaiting_approval" })).ok).toBe(true);
  });

  test("drill-down returns the runs of the bucket with a web path", async () => {
    const id = await run(a, { at: D0 + 10, secs: 9 });
    await run(a, { at: D0 + DAY + 10, secs: 9 });
    const r = await call(a, {
      from: new Date(D0).toISOString(),
      to: new Date(D0 + 2 * DAY).toISOString(),
      bucket_start: new Date(D0).toISOString(),
    });
    expect(r.output.drilldown).toHaveLength(1);
    expect(r.output.drilldown[0]).toMatchObject({ run_id: id, duration_ms: 9000 });
    expect(r.output.drilldown[0].path).toEndWith(`/runs/${id}`);
  });

  test("never reads another tenant's runs; the window is capped at 90 days", async () => {
    await run(b, { at: D0 + 10, secs: 9 });
    const w = { from: new Date(D0).toISOString(), to: new Date(D0 + DAY).toISOString() };
    expect((await call(a, w)).output.totals.runs.count).toBe(0);
    const bad = await call(a, {
      from: new Date(D0 - 91 * DAY).toISOString(),
      to: new Date(D0).toISOString(),
    });
    expect(bad.ok).toBe(false);
    expect(registry.get("run_insights")).toMatchObject({ effect: "read", mcp: true });
  });

  test("truncation keeps the newest rows and drops the tied cutoff millisecond", async () => {
    const tie = D0 + 1000;
    const id = await run(a, { at: tie, secs: 1 });
    const [tpl] = await db.orm.select().from(s.runs).where(eq(s.runs.id, id));
    const mk = (at: number, n: number) => ({ ...tpl!, id: `r_bulk_${at}_${n}`, createdAt: at });
    // Two more runs at the tied millisecond, then enough newer runs that the cap cuts into the tie.
    await db.orm.insert(s.runs).values([mk(tie, 1), mk(tie, 2)]);
    const rows = Array.from({ length: INSIGHTS_MAX_ROWS - 1 }, (_, i) => mk(tie + 1 + i, 0));
    for (let i = 0; i < rows.length; i += 200) {
      await db.orm.insert(s.runs).values(rows.slice(i, i + 200));
    }
    const r = await call(a, {
      from: new Date(D0).toISOString(),
      to: new Date(D0 + DAY).toISOString(),
    });
    expect(r.ok).toBe(true);
    expect(r.output.truncated).toBe(true);
    // The tie at `tie` straddles the cap, so coverage starts just after it and no tied run is half-kept.
    expect(r.output.covered_from).toBe(new Date(tie + 1).toISOString());
    expect(r.output.totals.runs.count).toBe(INSIGHTS_MAX_ROWS - 1);
    // The day starts before coverage does, so it is flagged partial.
    expect(r.output.series.map((x: { partial: boolean }) => x.partial)).toEqual([true]);
  });

  test("a window that clips the first bucket is not partial without truncation", async () => {
    await run(a, { at: D0 + 13 * 3600_000, secs: 10 });
    const r = await call(a, {
      from: new Date(D0 + 12 * 3600_000).toISOString(),
      to: new Date(D0 + DAY).toISOString(),
    });
    expect(r.output.truncated).toBe(false);
    expect(r.output.series.map((x: { partial: boolean }) => x.partial)).toEqual([false]);
  });

  test("the attempts query reaches attempts by job, never by org", async () => {
    const text = await plan(compareAttemptsQuery(db.orm, ["j1", "j2"]));
    expect(text).toContain("job_attempts_job_attempt_unique");
    expect(text).not.toContain("job_attempts_sandbox_idx");
  });

  test("percentile is nearest-rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
  });

  // The plan of a query as text; on Postgres seqscan is off so the planner shows the index it would use.
  async function plan(q: { getSQL(): ReturnType<typeof sql> }): Promise<string> {
    if (onPostgres) {
      // set, explain and reset share one transaction, so they use one connection and the
      // setting cannot leak if the assertion throws.
      return db.transaction(async (h) => {
        const pg = h.orm as unknown as { execute(q: unknown): Promise<unknown> };
        await pg.execute(sql`set local enable_seqscan = off`);
        const res = (await pg.execute(sql`explain ${q.getSQL()}`)) as unknown as
          Record<string, string>[] | { rows: Record<string, string>[] };
        return (Array.isArray(res) ? res : res.rows)
          .map((r) => Object.values(r).join(" "))
          .join("\n");
      });
    }
    const rows = (await (db.orm as unknown as { all(q: unknown): unknown }).all(
      sql`explain query plan ${q.getSQL()}`,
    )) as { detail: string }[];
    return rows.map((r) => r.detail).join("\n");
  }

  test("the runs query plans a range scan on runs_project_created_idx", async () => {
    const text = await plan(insightRunsQuery(db.orm, a.scope, { from: D0, to: D0 + DAY }));
    if (onPostgres) {
      expect(text).toContain("runs_project_created_idx");
    } else {
      expect(text).toContain("USING INDEX runs_project_created_idx");
      expect(text).toMatch(/created_at>\?/);
      expect(text).toMatch(/created_at<\?/);
    }
  });

  test("the jobs query ranges over runs by created_at, then reaches jobs by run", async () => {
    const text = await plan(insightJobsQuery(db.orm, a.scope, { from: D0, to: D0 + DAY }));
    expect(text).toContain("runs_project_created_idx");
    expect(text).toContain("jobs_run_idx");
    if (!onPostgres) {
      expect(text).toMatch(/created_at>\?/);
      expect(text).toMatch(/created_at<\?/);
    }
  });
});
