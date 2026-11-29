// Run insights (#844): run and job durations per project, bucketed, from the existing `runs` and
// `jobs` tables. One bounded range read on `runs_project_created_idx` (org, project, created_at)
// per table, never on the claim path, with a hard row cap; percentiles are computed in JS so the
// result is the same on SQLite and Postgres. No schema change.
import { and, asc, eq, gte, inArray, lt, type SQL } from "drizzle-orm";
import type { Orm } from "..";
import * as s from "../schema";
import type { Scope } from "./scope";
import { requireProject } from "./scope";

export const INSIGHTS_MAX_WINDOW_MS = 90 * 86_400_000;
/** The most runs (and, separately, jobs) one query reads; past it the answer says `truncated`. */
export const INSIGHTS_MAX_ROWS = 20_000;
export const INSIGHTS_DRILL_LIMIT = 100;

export type InsightsBucket = "hour" | "day";

export interface InsightsFilter {
  /** Epoch ms, inclusive. */
  from: number;
  /** Epoch ms, exclusive. */
  to: number;
  workflow?: string | undefined;
  /** Matches a job's name or its key. */
  job?: string | undefined;
  event?: string | undefined;
  branch?: string | undefined;
  /** The run's final status. */
  conclusion?: string | undefined;
}

export interface InsightRun {
  id: string;
  workflowPath: string;
  event: string;
  ref: string;
  status: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface InsightJob {
  id: string;
  runId: string;
  jobKey: string;
  name: string;
  state: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface InsightRows {
  runs: InsightRun[];
  jobs: InsightJob[];
  truncated: boolean;
}

const runWhere = (scope: Required<Scope>, f: InsightsFilter): SQL =>
  and(
    eq(s.runs.orgId, scope.orgId),
    eq(s.runs.projectId, scope.projectId),
    gte(s.runs.createdAt, f.from),
    lt(s.runs.createdAt, f.to),
    f.workflow === undefined ? undefined : eq(s.runs.workflowPath, f.workflow),
    f.event === undefined ? undefined : eq(s.runs.event, f.event),
    f.branch === undefined ? undefined : inArray(s.runs.ref, [f.branch, `refs/heads/${f.branch}`]),
    f.conclusion === undefined ? undefined : eq(s.runs.status, f.conclusion),
  )!;

/** The runs read (exported so a test can ask the database for its plan). */
export function insightRunsQuery(orm: Orm, scope: Required<Scope>, f: InsightsFilter) {
  return orm
    .select({
      id: s.runs.id,
      workflowPath: s.runs.workflowPath,
      event: s.runs.event,
      ref: s.runs.ref,
      status: s.runs.status,
      createdAt: s.runs.createdAt,
      startedAt: s.runs.startedAt,
      finishedAt: s.runs.finishedAt,
    })
    .from(s.runs)
    .where(runWhere(scope, f))
    .orderBy(asc(s.runs.createdAt), asc(s.runs.id))
    .limit(INSIGHTS_MAX_ROWS + 1);
}

/** The runs of the window and the jobs of those runs, newest bucket data last. */
export async function insightRows(
  orm: Orm,
  scopeIn: Scope,
  f: InsightsFilter,
): Promise<InsightRows> {
  const scope = requireProject(scopeIn);
  const where = runWhere(scope, f);
  const jobRows = await orm
    .select({
      id: s.jobs.id,
      runId: s.jobs.runId,
      jobKey: s.jobs.jobKey,
      name: s.jobs.name,
      state: s.jobs.state,
      createdAt: s.jobs.createdAt,
      startedAt: s.jobs.startedAt,
      finishedAt: s.jobs.finishedAt,
    })
    .from(s.jobs)
    .innerJoin(s.runs, and(eq(s.runs.id, s.jobs.runId), eq(s.runs.orgId, s.jobs.orgId)))
    .where(and(where, eq(s.jobs.orgId, scope.orgId), eq(s.jobs.projectId, scope.projectId)))
    .orderBy(asc(s.runs.createdAt), asc(s.jobs.id))
    .limit(INSIGHTS_MAX_ROWS + 1);
  const runRows = await insightRunsQuery(orm, scope, f);
  const truncated = jobRows.length > INSIGHTS_MAX_ROWS || runRows.length > INSIGHTS_MAX_ROWS;
  let jobs: InsightJob[] = jobRows.slice(0, INSIGHTS_MAX_ROWS);
  let runs: InsightRun[] = runRows.slice(0, INSIGHTS_MAX_ROWS);
  if (f.job !== undefined) {
    jobs = jobs.filter((j) => j.name === f.job || j.jobKey === f.job);
    const ids = new Set(jobs.map((j) => j.runId));
    runs = runs.filter((r) => ids.has(r.id));
  }
  return { runs, jobs, truncated };
}

/** Nearest-rank percentile of an ascending list; null for an empty one. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

export const bucketStart = (ms: number, bucket: InsightsBucket): number => {
  const size = bucket === "hour" ? 3_600_000 : 86_400_000;
  return Math.floor(ms / size) * size;
};
