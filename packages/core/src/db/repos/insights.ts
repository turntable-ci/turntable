// Run insights (#844): run and job durations per project, bucketed, from the existing `runs` and
// `jobs` tables. One bounded range read on `runs_project_created_idx` (org, project, created_at)
// per table, never on the claim path, with a hard row cap; percentiles are computed in JS so the
// result is the same on SQLite and Postgres. No schema change.
import { and, desc, eq, exists, gte, inArray, lt, or, type SQL } from "drizzle-orm";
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
  /** The run's creation time: the bucket a job counts in, so it always lies in the window. */
  runCreatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface InsightRows {
  runs: InsightRun[];
  jobs: InsightJob[];
  truncated: boolean;
  /** Epoch ms: when truncated, rows older than this were dropped (the newest data is kept). */
  coveredFrom: number;
}

export const jobMatch = (name: string): SQL => or(eq(s.jobs.name, name), eq(s.jobs.jobKey, name))!;

export const runWhere = (
  orm: Orm,
  scope: Required<Scope>,
  f: InsightsFilter,
  withJobExists = true,
): SQL =>
  and(
    eq(s.runs.orgId, scope.orgId),
    eq(s.runs.projectId, scope.projectId),
    gte(s.runs.createdAt, f.from),
    lt(s.runs.createdAt, f.to),
    f.workflow === undefined ? undefined : eq(s.runs.workflowPath, f.workflow),
    f.event === undefined ? undefined : eq(s.runs.event, f.event),
    f.branch === undefined
      ? undefined
      : or(
          inArray(s.runs.ref, [f.branch, `refs/heads/${f.branch}`]),
          eq(s.runs.headBranch, f.branch),
        ),
    f.conclusion === undefined ? undefined : eq(s.runs.status, f.conclusion),
    f.job === undefined || !withJobExists
      ? undefined
      : exists(
          orm
            .select({ one: s.jobs.id })
            .from(s.jobs)
            .where(
              and(eq(s.jobs.runId, s.runs.id), eq(s.jobs.orgId, s.runs.orgId), jobMatch(f.job)),
            ),
        ),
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
    .where(runWhere(orm, scope, f))
    .orderBy(desc(s.runs.createdAt), desc(s.runs.id))
    .limit(INSIGHTS_MAX_ROWS + 1);
}

/** The jobs read (exported so a test can ask the database for its plan). */
export function insightJobsQuery(orm: Orm, scope: Required<Scope>, f: InsightsFilter) {
  return orm
    .select({
      id: s.jobs.id,
      runId: s.jobs.runId,
      jobKey: s.jobs.jobKey,
      name: s.jobs.name,
      state: s.jobs.state,
      createdAt: s.jobs.createdAt,
      runCreatedAt: s.runs.createdAt,
      startedAt: s.jobs.startedAt,
      finishedAt: s.jobs.finishedAt,
    })
    .from(s.jobs)
    .innerJoin(s.runs, and(eq(s.runs.id, s.jobs.runId), eq(s.runs.orgId, s.jobs.orgId)))
    .where(
      and(
        runWhere(orm, scope, f, false),
        eq(s.jobs.orgId, scope.orgId),
        eq(s.jobs.projectId, scope.projectId),
        f.job === undefined ? undefined : jobMatch(f.job),
      ),
    )
    .orderBy(desc(s.runs.createdAt), desc(s.jobs.id))
    .limit(INSIGHTS_MAX_ROWS + 1);
}

/** The runs of the window and the jobs of those runs, newest first. */
export async function insightRows(
  orm: Orm,
  scopeIn: Scope,
  f: InsightsFilter,
): Promise<InsightRows> {
  const scope = requireProject(scopeIn);
  const jobRows = await insightJobsQuery(orm, scope, f);
  const runRows = await insightRunsQuery(orm, scope, f);
  const jobsCut = jobRows.length > INSIGHTS_MAX_ROWS;
  const runsCut = runRows.length > INSIGHTS_MAX_ROWS;
  let jobs: InsightJob[] = jobRows.slice(0, INSIGHTS_MAX_ROWS);
  let runs: InsightRun[] = runRows.slice(0, INSIGHTS_MAX_ROWS);
  // Newest rows are kept. Each table may stop at a different time, so when either was cut both
  // are trimmed to the newer cutoff: runs and jobs then describe the same span.
  // Rows tied at the cutoff millisecond may have been cut by the LIMIT, so the cutoff
  // millisecond itself is dropped and coverage starts just after it.
  let coveredFrom = f.from;
  if (jobsCut) coveredFrom = Math.max(coveredFrom, jobs[jobs.length - 1]!.runCreatedAt + 1);
  if (runsCut) coveredFrom = Math.max(coveredFrom, runs[runs.length - 1]!.createdAt + 1);
  if (jobsCut || runsCut) {
    jobs = jobs.filter((j) => j.runCreatedAt >= coveredFrom);
    runs = runs.filter((r) => r.createdAt >= coveredFrom);
  }
  return { runs, jobs, truncated: jobsCut || runsCut, coveredFrom };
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
