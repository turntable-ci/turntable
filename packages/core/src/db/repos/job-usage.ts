// Per-attempt usage rows (#743): what a sandbox ran on, how long it took to be ready, how long it
// lived and what that cost by the berth catalog's price. One row per attempt that had a sandbox,
// written when the attempt finishes. The org report, the instance report and the berth stats all
// sum these rows, so a total is always the sum of its rows.
import { and, asc, gte, lt, sql } from "drizzle-orm";
import type { Db, Orm } from "..";
import { estimateCostMicroUsd } from "../../berth-catalog";
import * as s from "../schema";
import { scoped } from "./scope";
import type { Scope } from "./scope";

type Attempt = typeof s.jobAttempts.$inferSelect;

/** Writes the usage row of a finished attempt; a no-op without a sandbox, and once per attempt. */
export async function recordJobUsage(orm: Orm, a: Attempt, now: number): Promise<void> {
  if (a.sandboxCreatedAt === null) return;
  const end = a.sandboxDestroyedAt ?? now;
  const wallMs = Math.max(0, Math.round(end - a.sandboxCreatedAt));
  await orm
    .insert(s.jobUsage)
    .values({
      attemptId: a.id,
      orgId: a.orgId,
      projectId: a.projectId,
      jobId: a.jobId,
      provider: a.provider,
      containerType: a.sandboxClass,
      region: null,
      day: new Date(a.sandboxCreatedAt).toISOString().slice(0, 10),
      createToReadyMs:
        a.sandboxReadyAt === null ? null : Math.max(0, a.sandboxReadyAt - a.sandboxCreatedAt),
      wallMs,
      estCostMicroUsd: estimateCostMicroUsd(a.provider, a.sandboxClass, wallMs),
    })
    .onConflictDoNothing();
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
export function usageByDay(db: Db, scope: Scope | undefined, w: UsageWindow): Promise<UsageDay[]> {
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
