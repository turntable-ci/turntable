// Per-attempt usage rows (#743): what a sandbox ran on, how long it took to be ready, how long it
// lived and what that cost by the berth catalog's price. One row per attempt that had a sandbox,
// kept in step with the attempt rows (see syncJobUsage). The org report, the instance report and the berth stats all
// sum these rows, so a total is always the sum of its rows.
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db, Orm } from "..";
import { estimateCostMicroUsd, pricedTypeId } from "../../berth-catalog";
import { FINISHED_STATES } from "../job-state";
import * as s from "../schema";
import { scoped } from "./scope";
import type { Scope } from "./scope";

type Attempt = typeof s.jobAttempts.$inferSelect;

type UsageValues = typeof s.jobUsage.$inferInsert;

/** Provider row name to kind, so usage is priced and reported by kind (`daytona`), not row name. */
export type ProviderKinds = ReadonlyMap<string, string>;

async function providerKinds(orm: Orm): Promise<ProviderKinds> {
  const rows = await orm
    .select({ name: s.sandboxProviders.name, kind: s.sandboxProviders.kind })
    .from(s.sandboxProviders);
  return new Map(rows.map((r) => [r.name, r.kind]));
}

/**
 * The usage row an attempt with a sandbox maps to, or null without one. Pure; `now` ends a sandbox
 * not yet destroyed. An attempt's provider is a row name (#906); `kinds` maps it to its kind, and a
 * name with no row is already a kind (an attempt from before rows). The kind recorded on the attempt
 * when it started wins, then `recordedKind` (the kind its existing usage row already has), so past usage is priced by the kind it ran on,
 * never by what a row (or the default provider) is now.
 */
export function usageRowFor(
  a: Attempt,
  now: number,
  kinds: ProviderKinds = new Map(),
  recordedKind: string | null = null,
): UsageValues | null {
  if (a.sandboxCreatedAt === null) return null;
  const kind = a.providerKind ?? recordedKind ?? kinds.get(a.provider) ?? a.provider;
  const end = a.sandboxDestroyedAt ?? a.finishedAt ?? now;
  const wallMs = Math.max(0, Math.round(end - a.sandboxCreatedAt));
  return {
    attemptId: a.id,
    orgId: a.orgId,
    projectId: a.projectId,
    jobId: a.jobId,
    provider: kind,
    containerType: pricedTypeId(kind),
    sizeClass: a.sandboxClass,
    cpus: a.sandboxCpus,
    memoryMb: a.sandboxMemoryMb,
    diskGb: a.sandboxDiskGb,
    region: null,
    day: new Date(a.sandboxCreatedAt).toISOString().slice(0, 10),
    createToReadyMs:
      a.sandboxReadyAt === null ? null : Math.max(0, a.sandboxReadyAt - a.sandboxCreatedAt),
    wallMs,
    estCostMicroUsd: estimateCostMicroUsd(
      kind,
      { cpus: a.sandboxCpus, memoryMb: a.sandboxMemoryMb, diskGb: a.sandboxDiskGb },
      wallMs,
    ),
  };
}

const VOLATILE = [
  "wallMs",
  "estCostMicroUsd",
  "createToReadyMs",
  "cpus",
  "memoryMb",
  "diskGb",
] as const;

/**
 * Writes or refreshes the usage row of an attempt; a no-op without a sandbox. Idempotent: the row
 * is a function of the attempt, so a later destroy or late create only moves its figures.
 */
export async function recordJobUsage(orm: Orm, a: Attempt, now: number): Promise<void> {
  const [prior] = await orm
    .select({ provider: s.jobUsage.provider })
    .from(s.jobUsage)
    .where(eq(s.jobUsage.attemptId, a.id));
  const v = usageRowFor(a, now, await providerKinds(orm), prior?.provider ?? null);
  if (!v) return;
  const { attemptId: _id, createdAt: _c, ...rest } = v;
  await orm
    .insert(s.jobUsage)
    .values(v)
    .onConflictDoUpdate({ target: s.jobUsage.attemptId, set: rest });
}

/**
 * Brings the rows of every finished attempt created in the window up to date. Attempts end by many
 * paths (a cancel, a preemption, a lost lease, an infra retry) that fence out the worker's own
 * finish, and a sandbox's destroy or late create lands after the attempt ended, so rows are
 * derived from the attempt rows here, not only at the worker's finish. Idempotent and cheap: only
 * a missing or changed row is written.
 */
export function syncJobUsage(
  db: Db,
  scope: Scope | undefined,
  w: UsageWindow,
  now: number = Date.now(),
): Promise<void> {
  return db.run(async (h) => {
    const from = Date.parse(`${w.fromDay}T00:00:00Z`);
    const to = Date.parse(`${nextDay(w.toDay)}T00:00:00Z`);
    const range = and(
      inArray(s.jobAttempts.state, FINISHED_STATES),
      gte(s.jobAttempts.sandboxCreatedAt, from),
      lt(s.jobAttempts.sandboxCreatedAt, to),
    );
    const rows = await h.orm
      .select({ a: s.jobAttempts, u: s.jobUsage })
      .from(s.jobAttempts)
      .leftJoin(s.jobUsage, eq(s.jobUsage.attemptId, s.jobAttempts.id))
      .where(
        scope
          ? scoped(scope, { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId }, range)
          : range,
      );
    const kinds = await providerKinds(h.orm);
    for (const { a, u } of rows) {
      const v = usageRowFor(a, now, kinds, u?.provider ?? null);
      if (!v) continue;
      if (u && VOLATILE.every((k) => u[k] === v[k])) continue;
      await recordJobUsage(h.orm, a, now);
    }
  });
}

export interface UsageDay {
  orgId: string;
  day: string;
  provider: string;
  jobs: number;
  wallMs: number;
  /** Sum of the rows that have an estimate; `pricedJobs` says how many. */
  estCostMicroUsd: number;
  pricedJobs: number;
  /** Mean create-to-ready over the rows that have one; null when none does. */
  avgCreateToReadyMs: number | null;
}

export interface UsageWindow {
  /** First UTC day, `YYYY-MM-DD`, inclusive. */
  fromDay: string;
  /** Last UTC day, inclusive. */
  toDay: string;
}

/** Daily totals per org and provider over a window; `scope` limits it to one org (or project). */
export async function usageByDay(
  db: Db,
  scope: Scope | undefined,
  w: UsageWindow,
  now: number = Date.now(),
): Promise<UsageDay[]> {
  await syncJobUsage(db, scope, w, now);
  return db.run(async (h) => {
    const range = and(gte(s.jobUsage.day, w.fromDay), lt(s.jobUsage.day, nextDay(w.toDay)));
    const rows = await h.orm
      .select({
        orgId: s.jobUsage.orgId,
        day: s.jobUsage.day,
        provider: s.jobUsage.provider,
        jobs: sql<number>`count(*)`.mapWith(Number),
        wallMs: sql<number>`coalesce(sum(${s.jobUsage.wallMs}), 0)`.mapWith(Number),
        cost: sql<number>`coalesce(sum(${s.jobUsage.estCostMicroUsd}), 0)`.mapWith(Number),
        priced: sql<number>`count(${s.jobUsage.estCostMicroUsd})`.mapWith(Number),
        ready: sql<number | null>`avg(${s.jobUsage.createToReadyMs})`.mapWith((v) =>
          v === null || v === undefined ? null : Math.round(Number(v)),
        ),
      })
      .from(s.jobUsage)
      .where(
        scope
          ? scoped(scope, { orgId: s.jobUsage.orgId, projectId: s.jobUsage.projectId }, range)
          : range,
      )
      .groupBy(s.jobUsage.orgId, s.jobUsage.day, s.jobUsage.provider)
      .orderBy(asc(s.jobUsage.day), asc(s.jobUsage.orgId), asc(s.jobUsage.provider));
    return rows.map((r) => ({
      orgId: r.orgId,
      day: r.day,
      provider: r.provider,
      jobs: r.jobs,
      wallMs: r.wallMs,
      estCostMicroUsd: r.cost,
      pricedJobs: r.priced,
      avgCreateToReadyMs: r.ready,
    }));
  });
}

const nextDay = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
