// The claim path's quota figure (#815): the sandbox-span query is index-served on a hosted-sized
// table and fast, and the per-org usage cache survives from one claim transaction to the next.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql, type SQL } from "drizzle-orm";
import {
  cachedUsage,
  claimNextAttempt,
  createAttempt,
  createJob,
  type Db,
  usageCacheStats,
  NO_QUOTAS,
  sandboxSeconds,
  sandboxSpans,
  spanMs,
  setOrgQuotas,
  sandboxMsQuery,
  spanRowsQuery,
} from "../src/db";
import * as s from "../src/db/schema";
import { seedWorld, type Tenant } from "./ops-helpers";
import { onPostgres } from "./pg-mode";
import { within } from "../../../scripts/perf-bound";

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const NOW = Date.UTC(2026, 10, 28);

let db: Db;
let a: Tenant;
beforeEach(async () => {
  ({ db, a } = await seedWorld());
});

describe("sandbox-span query at hosted size", () => {
  // The hosted shape (#891): one org, 200k attempts over 30 days, but 40% of them in the last 48 h
  // (many jobs, long error_class text, a mix of states), the rest finished history outside it.
  const TOTAL = 200_000;
  const RECENT = 80_000;
  const LONG = "infra: ".padEnd(600, "provider capacity exhausted; ");
  const W = { from: NOW - DAY, to: NOW, now: NOW };

  async function fill(): Promise<void> {
    const att = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "test" }))!;
    const [tpl] = await db.orm.select().from(s.jobAttempts).where(eq(s.jobAttempts.id, att.id));
    const gapRecent = (2 * DAY) / RECENT;
    const gapOld = (28 * DAY) / (TOTAL - RECENT);
    const at = (n: number): number =>
      Math.floor(n < RECENT ? NOW - n * gapRecent : NOW - 2 * DAY - (n - RECENT) * gapOld);
    for (let i = 0; i < TOTAL; i += 1000) {
      const rows = Array.from({ length: Math.min(1000, TOTAL - i) }, (_, k) => {
        const n = i + k;
        const created = at(n);
        return {
          ...tpl!,
          id: `big${(i + k).toString().padStart(8, "0")}`,
          attempt: 1000 + i + k,
          sandboxCreatedAt: created,
          sandboxDestroyedAt: created + 5 * MIN,
          finishedAt: created + 5 * MIN,
          state: "success" as const,
          errorClass: n % 3 === 0 ? `${LONG}${n}` : null,
          sandboxTtlSeconds: null,
        };
      });
      await db.orm.insert(s.jobAttempts).values(rows);
    }
    await db.run(async (h) => {
      const o = h.orm as unknown as {
        execute?(q: unknown): Promise<unknown>;
        run?(q: unknown): unknown;
      };
      if (onPostgres) await o.execute!(sql`analyze job_attempts`);
      else await o.run!(sql`analyze`);
    });
  }

  test("the plan ranges over the sandbox index with both bounds", async () => {
    await fill();
    await checkPlan(spanRowsQuery(db.orm, { orgId: a.orgId }, W));
    const text = await checkPlan(sandboxMsQuery(db.orm, { orgId: a.orgId }, W));
    // The sum reads only indexed columns, so SQLite answers it from the index alone.
    if (!onPostgres) expect(text).toMatch(/USING COVERING INDEX job_attempts_sandbox_idx/);
  }, 120_000);

  async function checkPlan(q: { getSQL(): SQL }): Promise<string> {
    let text: string;
    if (onPostgres) {
      // With 40% of the rows inside the 48 h lead-in, Postgres rightly prefers a sequential scan
      // by cost, so ask what the index can do: with seq scans off the range must be an index
      // condition on both bounds, not a filter.
      const res = await db.run(async (h) => {
        const pg = h.orm as unknown as {
          transaction<T>(
            f: (tx: { execute(q: unknown): Promise<unknown> }) => Promise<T>,
          ): Promise<T>;
        };
        return pg.transaction(async (tx) => {
          await tx.execute(sql`set local enable_seqscan = off`);
          return tx.execute(sql`explain ${q.getSQL()}`);
        });
      });
      text = (Array.isArray(res) ? res : (res as { rows: Record<string, string>[] }).rows)
        .map((r: Record<string, string>) => Object.values(r).join(" "))
        .join("\n");
      expect(text).toMatch(/Index Cond:.*sandbox_created_at <.*sandbox_created_at >=/);
    } else {
      const rows = (await (db.orm as unknown as { all(q: unknown): unknown }).all(
        sql`explain query plan ${q.getSQL()}`,
      )) as { detail: string }[];
      text = rows.map((r) => r.detail).join("\n");
    }
    expect(text).toContain("job_attempts_sandbox_idx");
    expect(text).not.toMatch(/SCAN job_attempts|Seq Scan/);
    return text;
  }

  test("one figure reads in under 50 ms and counts the right minutes", async () => {
    await fill();
    await sandboxSeconds(db, { orgId: a.orgId }, W); // warm the statement
    // The best of five: the suite shares a loaded runner, and one slow sample says nothing about
    // the query (a scheduling hiccup), where the fastest is its cost.
    let ms = Infinity;
    let out = await sandboxSeconds(db, { orgId: a.orgId }, W);
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      out = await sandboxSeconds(db, { orgId: a.orgId }, W);
      ms = Math.min(ms, performance.now() - t0);
    }
    // 40k attempts a day, 5 minutes each, created inside the last 24 h or ending inside it.
    expect(out.seconds / 60).toBeGreaterThan(190_000);
    expect(out.seconds / 60).toBeLessThan(210_000);
    console.log(
      `bench: sandboxSeconds over ${TOTAL} attempts took ${ms.toFixed(1)} ms (best of 5)`,
    );
    // PGlite is single-threaded WASM, not the hosted engine: it gets a wider bound.
    within(ms, process.env.TURNTABLE_TEST_DB === "pglite" ? 150 : 50);
    // The SQL sum is the JS span arithmetic (usage.ts), not a second definition.
    const spans = await sandboxSpans(db, { orgId: a.orgId }, W);
    expect(out.seconds).toBe(Math.round(spanMs(spans, W.from, W.to)) / 1000);
  }, 120_000);
});

describe("the SQL sum matches the span arithmetic on every shape", () => {
  test("destroyed, finished, running, ttl-capped, lost and clipped attempts", async () => {
    const att = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "test" }))!;
    const [tpl] = await db.orm.select().from(s.jobAttempts).where(eq(s.jobAttempts.id, att.id));
    const W = { from: NOW - DAY, to: NOW, now: NOW };
    type Shape = Partial<typeof s.jobAttempts.$inferInsert>;
    const shapes: Shape[] = [
      { sandboxCreatedAt: NOW - 3 * H, sandboxDestroyedAt: NOW - 2 * H, state: "success" },
      { sandboxCreatedAt: NOW - 3 * H, finishedAt: NOW - 150 * MIN, state: "failure" },
      { sandboxCreatedAt: NOW - 3 * H, finishedAt: null, state: "running" },
      { sandboxCreatedAt: NOW - 3 * H, finishedAt: null, state: "running", sandboxTtlSeconds: 600 },
      { sandboxCreatedAt: NOW - 3 * H, finishedAt: null, state: "queued" },
      { sandboxCreatedAt: NOW - 25 * H, sandboxDestroyedAt: NOW - 23 * H, state: "success" },
      { sandboxCreatedAt: NOW - 30 * H, sandboxDestroyedAt: NOW - 29 * H, state: "success" },
      { sandboxCreatedAt: NOW - 2 * H, sandboxDestroyedAt: NOW - 3 * H, state: "success" },
      {
        sandboxCreatedAt: NOW - 5 * H,
        finishedAt: NOW - H,
        sandboxTtlSeconds: 1800,
        state: "success",
      },
    ];
    await db.orm.insert(s.jobAttempts).values(
      shapes.map((x, i) => ({
        ...tpl!,
        id: `shape${i}`,
        attempt: 500 + i,
        sandboxDestroyedAt: null,
        finishedAt: null,
        sandboxTtlSeconds: null,
        ...x,
      })),
    );
    const spans = await sandboxSpans(db, { orgId: a.orgId }, W);
    const out = await sandboxSeconds(db, { orgId: a.orgId }, W);
    expect(out.seconds).toBe(Math.round(spanMs(spans, W.from, W.to)) / 1000);
    expect(out.seconds).toBeGreaterThan(0);
    expect(out.estimated).toBe(
      spans.filter((sp) => !sp.confirmed && spanMs([sp], W.from, W.to) > 0).length,
    );
    expect(out.estimated).toBe(2);
  });
});

describe("the usage cache is shared across claim transactions", () => {
  test("a second transaction reads the cached figure; past the TTL it re-measures", async () => {
    const read = (now: number) =>
      db.transaction((tx) => cachedUsage(tx, a.orgId, now, 5_000, NO_QUOTAS, db));
    const first = await read(NOW);
    expect(first.sandboxMinutesLastDay).toBe(0);
    const att = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "test" }))!;
    await db.orm
      .update(s.jobAttempts)
      .set({
        state: "success",
        sandboxCreatedAt: NOW - 40 * MIN,
        sandboxDestroyedAt: NOW - 10 * MIN,
        finishedAt: NOW - 10 * MIN,
      })
      .where(eq(s.jobAttempts.id, att.id));
    const hitsBefore = usageCacheStats.hit;
    expect((await read(NOW + 1_000)).sandboxMinutesLastDay).toBe(0); // cache hit
    expect(usageCacheStats.hit - hitsBefore).toBe(1);
    expect((await read(NOW + 6_000)).sandboxMinutesLastDay).toBe(30); // expired
  });
});

describe("claim reuses the usage cache across calls", () => {
  test("minutes used between two claims inside the TTL do not hold the second", async () => {
    await setOrgQuotas(db, a.orgId, { maxSandboxMinutesPerDay: 10 }, "t", NOW);
    const job2 = (await createJob(db, a.scope, {
      runId: a.runId,
      jobKey: "second",
      name: "second",
    }))!;
    await createAttempt(db, a.scope, { jobId: job2.id, provider: "test" });
    const claim = (now: number, cache = 60_000) =>
      claimNextAttempt(db, {
        owner: "w",
        leaseMs: 60_000,
        now,
        globalCap: 9,
        perOrgCap: 9,
        quotaCacheMs: cache,
        onlyRun: a.runId,
      });
    const first = (await claim(NOW))!;
    expect(first).toBeDefined();
    // 30 sandbox minutes land after the first claim measured zero.
    await db.orm
      .update(s.jobAttempts)
      .set({
        sandboxCreatedAt: NOW - 40 * MIN,
        sandboxDestroyedAt: NOW - 10 * MIN,
        finishedAt: NOW - 10 * MIN,
      })
      .where(eq(s.jobAttempts.id, first.attempt.id));
    // Served from the figure the first claim cached; a per-transaction cache would re-measure
    // 30 minutes and hold the org.
    expect(await claim(NOW + 1_000)).toBeDefined();
  });
});
