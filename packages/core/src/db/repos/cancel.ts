// Cancelling a run: the one implementation behind the `cancel` operation, concurrency
// supersession and the local runner's Ctrl-C. Part of the only code that names tenant tables.
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "..";
import { announceCancelled, type CancelledAttempt } from "../abort-bus";
import { aggregateRunStatus } from "../job-state";
import * as s from "../schema";
import type { JobState } from "../schema";
import {
  getRun,
  listAttempts,
  listJobs,
  setRunStatus,
  transitionJob,
  updateAttempt,
} from "./index";
import { effectiveStates } from "./readiness";
import { requireProject, type Scope } from "./scope";

const CANCELLABLE: readonly JobState[] = ["queued", "running", "awaiting_approval"];

export type CancelRunResult = {
  /** Jobs moved to cancelled. */
  cancelled: number;
  /** Jobs already finished, left as they were. */
  unchanged: number;
  /** Attempts that were running: their workers are told to stop and sandboxes destroyed. */
  running: CancelledAttempt[];
  /** The run's state afterwards. */
  state: JobState;
};

/**
 * Cancels every queued, running and waiting job of a run, and their attempts, in one transaction.
 * Finished jobs are left alone. Idempotent. Running attempts are announced on the abort bus after
 * commit, so a worker in this process stops them at once; the lease is cleared so a worker
 * elsewhere finds it gone at its next heartbeat and its late result cannot overwrite the cancel.
 * With `jobKeys` only the named jobs are cancelled; the others count as unchanged.
 * Returns undefined when the run is not in scope.
 */
export function cancelRunJobs(
  db: Db,
  scope: Scope,
  runId: string,
  opts: { errorClass?: string; jobKeys?: readonly string[] } = {},
): Promise<CancelRunResult | undefined> {
  return db.transaction(async (tx) => {
    const run = await getRun(tx, scope, runId);
    if (!run) return undefined;
    const runScope = { orgId: run.orgId, projectId: run.projectId };
    const out: CancelRunResult = { cancelled: 0, unchanged: 0, running: [], state: "queued" };
    for (const job of await listJobs(tx, runScope, run.id)) {
      if (
        (opts.jobKeys && !opts.jobKeys.includes(job.jobKey)) ||
        !CANCELLABLE.includes(job.state as JobState)
      ) {
        out.unchanged++;
        continue;
      }
      for (const a of await listAttempts(tx, runScope, job.id)) {
        if (a.state !== "queued" && a.state !== "running" && a.state !== "awaiting_approval")
          continue;
        if (a.state === "running") {
          out.running.push({ attemptId: a.id, sandboxId: a.sandboxId, provider: a.provider });
        }
        await updateAttempt(tx, runScope, a.id, {
          state: "cancelled",
          ...(opts.errorClass ? { errorClass: opts.errorClass } : {}),
        });
        await tx.orm
          .update(s.jobAttempts)
          .set({ leaseOwner: null, leaseExpiresAt: null })
          .where(eq(s.jobAttempts.id, a.id));
      }
      await transitionJob(tx, runScope, job.id, "cancelled");
      out.cancelled++;
    }
    const jobs = await listJobs(tx, runScope, run.id);
    out.state = jobs.length === 0 ? "cancelled" : aggregateRunStatus(effectiveStates(jobs));
    await setRunStatus(tx, runScope, run.id, out.state);
    announceCancelled(tx, out.running);
    return out;
  });
}

const ACTIVE_RUN: readonly JobState[] = ["queued", "running", "awaiting_approval"];

/**
 * The runs of one repo that were made for a pull request (event `pull_request`, never a push,
 * merge group, tag or dispatch run) and are still queued, running or awaiting approval, as
 * `{ number, runIds }` per PR number. Scoped to the project.
 */
export function listActivePrRuns(
  db: Db,
  scope: Scope,
  repo: string,
): Promise<{ number: number; runIds: string[] }[]> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const rows = await h.orm
      .select({ id: s.runs.id, prNumber: s.runs.prNumber })
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, scope.orgId),
          eq(s.runs.projectId, projectId),
          eq(s.runs.repo, repo.toLowerCase()),
          eq(s.runs.event, "pull_request"),
          inArray(s.runs.status, [...ACTIVE_RUN]),
        ),
      );
    const byPr = new Map<number, string[]>();
    for (const r of rows) {
      if (r.prNumber === null) continue;
      byPr.set(r.prNumber, [...(byPr.get(r.prNumber) ?? []), r.id]);
    }
    return [...byPr].map(([number, runIds]) => ({ number, runIds }));
  });
}

/**
 * Active push runs of one repo as `{ ref, runIds }` per branch ref, for the poller to cancel the
 * ones whose branch was deleted. Scoped to the project; the caller filters by its own branch globs.
 */
export function listActivePushRuns(
  db: Db,
  scope: Scope,
  repo: string,
): Promise<{ ref: string; runIds: string[] }[]> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const rows = await h.orm
      .select({ id: s.runs.id, ref: s.runs.ref })
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, scope.orgId),
          eq(s.runs.projectId, projectId),
          eq(s.runs.repo, repo.toLowerCase()),
          eq(s.runs.event, "push"),
          inArray(s.runs.status, [...ACTIVE_RUN]),
        ),
      );
    const byRef = new Map<string, string[]>();
    for (const r of rows) {
      if (r.ref === null) continue;
      byRef.set(r.ref, [...(byRef.get(r.ref) ?? []), r.id]);
    }
    return [...byRef].map(([ref, runIds]) => ({ ref, runIds }));
  });
}
