// Period comparison (#845): the attempts of the runs of a window, with each attempt's first step
// start and last step finish, so a run's time splits into queue, create, setup and steps. Built on
// the same tables and run filter as run insights (#844): one bounded range read, a hard row cap,
// no new storage.
import { and, desc, eq, inArray, max, min } from "drizzle-orm";
import type { Orm } from "..";
import * as s from "../schema";
import { INSIGHTS_MAX_ROWS, type InsightsFilter, jobMatch, runWhere } from "./insights";
import type { Scope } from "./scope";
import { requireProject } from "./scope";

export interface CompareAttempt {
  id: string;
  runId: string;
  /** Queued time per reason as stored JSON (#775); null for an older attempt. */
  waitedMs: string | null;
  runCreatedAt: number;
  state: string;
  /** Queued at. */
  createdAt: number;
  /** Claimed by a worker. */
  startedAt: number | null;
  finishedAt: number | null;
  sandboxCreatedAt: number | null;
  sandboxDestroyedAt: number | null;
  sandboxTtlSeconds: number | null;
  firstStepAt: number | null;
  lastStepAt: number | null;
}

export interface CompareRows {
  attempts: CompareAttempt[];
  truncated: boolean;
  /** Epoch ms: when truncated, attempts of runs created before this were dropped. */
  coveredFrom: number;
}

const CHUNK = 500;

/** The attempts read (exported so a test can ask the database for its plan). */
export function compareAttemptsQuery(orm: Orm, scope: Required<Scope>, f: InsightsFilter) {
  return orm
    .select({
      id: s.jobAttempts.id,
      runId: s.runs.id,
      waitedMs: s.jobAttempts.waitedMs,
      runCreatedAt: s.runs.createdAt,
      state: s.jobAttempts.state,
      createdAt: s.jobAttempts.createdAt,
      startedAt: s.jobAttempts.startedAt,
      finishedAt: s.jobAttempts.finishedAt,
      sandboxCreatedAt: s.jobAttempts.sandboxCreatedAt,
      sandboxDestroyedAt: s.jobAttempts.sandboxDestroyedAt,
      sandboxTtlSeconds: s.jobAttempts.sandboxTtlSeconds,
    })
    .from(s.jobAttempts)
    .innerJoin(
      s.jobs,
      and(eq(s.jobs.id, s.jobAttempts.jobId), eq(s.jobs.orgId, s.jobAttempts.orgId)),
    )
    .innerJoin(s.runs, and(eq(s.runs.id, s.jobs.runId), eq(s.runs.orgId, s.jobs.orgId)))
    .where(
      and(
        runWhere(orm, scope, f, false),
        eq(s.jobs.orgId, scope.orgId),
        eq(s.jobs.projectId, scope.projectId),
        f.job === undefined ? undefined : jobMatch(f.job),
      ),
    )
    .orderBy(desc(s.runs.createdAt), desc(s.jobAttempts.id))
    .limit(INSIGHTS_MAX_ROWS + 1);
}

/** The attempts of the window's runs (newest kept past the cap), with their step bounds. */
export async function compareRows(
  orm: Orm,
  scopeIn: Scope,
  f: InsightsFilter,
): Promise<CompareRows> {
  const scope = requireProject(scopeIn);
  const rows = await compareAttemptsQuery(orm, scope, f);
  const cut = rows.length > INSIGHTS_MAX_ROWS;
  let kept = rows.slice(0, INSIGHTS_MAX_ROWS);
  let coveredFrom = f.from;
  if (cut) {
    coveredFrom = Math.max(coveredFrom, kept[kept.length - 1]!.runCreatedAt + 1);
    kept = kept.filter((r) => r.runCreatedAt >= coveredFrom);
  }
  const bounds = new Map<string, { first: number | null; last: number | null }>();
  for (let i = 0; i < kept.length; i += CHUNK) {
    const ids = kept.slice(i, i + CHUNK).map((r) => r.id);
    const steps = await orm
      .select({
        attemptId: s.attemptSteps.attemptId,
        first: min(s.attemptSteps.startedAt),
        last: max(s.attemptSteps.finishedAt),
      })
      .from(s.attemptSteps)
      .where(
        and(
          eq(s.attemptSteps.orgId, scope.orgId),
          eq(s.attemptSteps.projectId, scope.projectId),
          inArray(s.attemptSteps.attemptId, ids),
        ),
      )
      .groupBy(s.attemptSteps.attemptId);
    for (const b of steps) {
      bounds.set(b.attemptId, {
        first: b.first === null ? null : Number(b.first),
        last: b.last === null ? null : Number(b.last),
      });
    }
  }
  return {
    attempts: kept.map((r) => ({
      ...r,
      firstStepAt: bounds.get(r.id)?.first ?? null,
      lastStepAt: bounds.get(r.id)?.last ?? null,
    })),
    truncated: cut,
    coveredFrom,
  };
}
