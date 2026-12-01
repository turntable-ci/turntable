// Period comparison (#845): the attempts of the runs of a window, with each attempt's first step
// start and last step finish, so a run's time splits into queue, create, setup and steps. Built on
// the same tables and run filter as run insights (#844): one bounded range read, a hard row cap,
// no new storage.
import { and, eq, inArray } from "drizzle-orm";
import type { Orm } from "..";
import * as s from "../schema";
import { INSIGHTS_MAX_ROWS, type InsightsFilter, insightJobsQuery } from "./insights";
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
  /** vCPUs of the sandbox, null when unknown. */
  sandboxCpus: number | null;
  firstStepAt: number | null;
  lastStepAt: number | null;
  /** Where setup ends: the last finish of a `pre` step or of a leading checkout/toolchain/install step. */
  setupEndAt: number | null;
  /** Last finish of a `pre` or `main` stage step: where the post stage starts. */
  mainEndAt: number | null;
}

export interface CompareRows {
  attempts: CompareAttempt[];
  truncated: boolean;
  /** Epoch ms: when truncated, attempts of runs created before this were dropped. */
  coveredFrom: number;
}

const CHUNK = 500;

/**
 * A step that is setup rather than the job's own work: job setup, checkout, toolchain setup
 * actions (`actions/setup-*`, `<owner>/setup-*`) and package installs. act reports these in the
 * `main` stage, so they are told apart by name.
 */
export const SETUP_STEP =
  /^(?:set up job|(?:run )?(?:actions\/checkout|actions\/cache|[\w.-]+\/setup-[\w.-]+)(?:@|$)|(?:run )?(?:(?:bun|npm|pnpm|yarn|deno) (?:install|ci|i|add)|pip3? install|uv (?:sync|pip install)|cargo fetch|go mod download)\b)/i;

/** The attempts of some jobs, by the (job, attempt) unique index (exported for the plan test). */
export function compareAttemptsQuery(orm: Orm, jobIds: string[]) {
  return (
    orm
      .select({
        id: s.jobAttempts.id,
        orgId: s.jobAttempts.orgId,
        projectId: s.jobAttempts.projectId,
        jobId: s.jobAttempts.jobId,
        waitedMs: s.jobAttempts.waitedMs,
        state: s.jobAttempts.state,
        createdAt: s.jobAttempts.createdAt,
        startedAt: s.jobAttempts.startedAt,
        finishedAt: s.jobAttempts.finishedAt,
        sandboxCreatedAt: s.jobAttempts.sandboxCreatedAt,
        sandboxDestroyedAt: s.jobAttempts.sandboxDestroyedAt,
        sandboxTtlSeconds: s.jobAttempts.sandboxTtlSeconds,
        sandboxCpus: s.jobAttempts.sandboxCpus,
      })
      .from(s.jobAttempts)
      // The job ids come from a scoped read, and the tenant is checked on the rows: an org predicate
      // here would let a planner without statistics pick the org-wide sandbox index instead.
      .where(inArray(s.jobAttempts.jobId, jobIds))
  );
}

/**
 * The attempts of the window's runs (newest kept past the cap), with their step bounds. The jobs
 * come from the runs' (project, created_at) index like run insights' own read, and the attempts
 * from their jobs, so no step reads the org's attempts.
 */
export async function compareRows(
  orm: Orm,
  scopeIn: Scope,
  f: InsightsFilter,
): Promise<CompareRows> {
  const scope = requireProject(scopeIn);
  const jobRows = await insightJobsQuery(orm, scope, f);
  const runOf = new Map(
    jobRows.map((j) => [j.id, { runId: j.runId, runCreatedAt: j.runCreatedAt }]),
  );
  const rows: (Omit<CompareAttempt, "firstStepAt" | "lastStepAt" | "setupEndAt" | "mainEndAt"> & {
    jobId: string;
  })[] = [];
  const jobIds = [...runOf.keys()];
  for (let i = 0; i < jobIds.length; i += CHUNK) {
    for (const r of await compareAttemptsQuery(orm, jobIds.slice(i, i + CHUNK))) {
      const run = runOf.get(r.jobId);
      if (run === undefined || r.orgId !== scope.orgId || r.projectId !== scope.projectId) continue;
      rows.push({ ...r, ...run });
    }
  }
  rows.sort((x, y) => y.runCreatedAt - x.runCreatedAt || (x.id < y.id ? 1 : -1));
  const cut = rows.length > INSIGHTS_MAX_ROWS || jobRows.length > INSIGHTS_MAX_ROWS;
  let kept = rows.slice(0, INSIGHTS_MAX_ROWS);
  let coveredFrom = f.from;
  if (cut) {
    // The jobs read is capped at one past the cap: its oldest row may be partial too.
    if (jobRows.length > INSIGHTS_MAX_ROWS) {
      coveredFrom = Math.max(coveredFrom, jobRows[INSIGHTS_MAX_ROWS - 1]!.runCreatedAt + 1);
    }
    if (rows.length > INSIGHTS_MAX_ROWS) {
      coveredFrom = Math.max(coveredFrom, kept[kept.length - 1]!.runCreatedAt + 1);
    }
    kept = kept.filter((r) => r.runCreatedAt >= coveredFrom);
  }
  type Step = { stage: string; name: string; first: number | null; last: number | null };
  const lo = (a: number | null, b: number | null) =>
    a === null ? b : b === null ? a : Math.min(a, b);
  const hi = (a: number | null, b: number | null) =>
    a === null ? b : b === null ? a : Math.max(a, b);
  const byAttempt = new Map<string, Step[]>();
  for (let i = 0; i < kept.length; i += CHUNK) {
    const ids = kept.slice(i, i + CHUNK).map((r) => r.id);
    const steps = await orm
      .select({
        attemptId: s.attemptSteps.attemptId,
        stage: s.attemptSteps.stage,
        name: s.attemptSteps.name,
        first: s.attemptSteps.startedAt,
        last: s.attemptSteps.finishedAt,
      })
      .from(s.attemptSteps)
      .where(
        and(
          eq(s.attemptSteps.orgId, scope.orgId),
          eq(s.attemptSteps.projectId, scope.projectId),
          inArray(s.attemptSteps.attemptId, ids),
        ),
      );
    for (const b of steps) {
      const list = byAttempt.get(b.attemptId) ?? [];
      list.push({ stage: b.stage, name: b.name, first: b.first, last: b.last });
      byAttempt.set(b.attemptId, list);
    }
  }
  type Bounds = {
    first: number | null;
    last: number | null;
    setupEnd: number | null;
    mainEnd: number | null;
  };
  const bounds = new Map<string, Bounds>();
  for (const [id, steps] of byAttempt) {
    const cur: Bounds = { first: null, last: null, setupEnd: null, mainEnd: null };
    for (const st of steps) {
      cur.first = lo(cur.first, st.first);
      cur.last = hi(cur.last, st.last);
      if (st.stage === "pre") cur.setupEnd = hi(cur.setupEnd, st.last);
      if (st.stage !== "post") cur.mainEnd = hi(cur.mainEnd, st.last);
    }
    // Leading main steps that are checkout, toolchain or install belong to setup too.
    const main = steps
      .filter((st) => st.stage === "main")
      .sort((x, y) => (x.first ?? Infinity) - (y.first ?? Infinity));
    for (const st of main) {
      if (!SETUP_STEP.test(st.name.trim())) break;
      cur.setupEnd = hi(cur.setupEnd, st.last);
    }
    bounds.set(id, cur);
  }
  return {
    attempts: kept.map((r) => ({
      ...r,
      firstStepAt: bounds.get(r.id)?.first ?? null,
      lastStepAt: bounds.get(r.id)?.last ?? null,
      setupEndAt: bounds.get(r.id)?.setupEnd ?? null,
      mainEndAt: bounds.get(r.id)?.mainEnd ?? null,
    })),
    truncated: cut,
    coveredFrom,
  };
}
