import type { Db } from "..";
import { plannedEnvironment } from "./approvals";
import { appendEvent } from "./events";
import { type Job, listJobs } from "./index";
import type { Scope } from "./scope";

/**
 * The hold a job waits in, matching the approval inbox item id (compared case-insensitively, the inbox keeps the environment's case): an untrusted-author hold covers
 * every job of the run, an environment or gate hold every job in that environment.
 */
export function approvalHoldKey(job: Pick<Job, "runId" | "approvalKind" | "planned">): string {
  const env = job.approvalKind === "untrusted_author" ? undefined : plannedEnvironment(job.planned);
  return env !== undefined ? `${job.runId}:${env.toLowerCase()}` : job.runId;
}

/**
 * Appends `approval.required` once per hold: only when no other job of the same hold is already
 * awaiting approval. The payload carries the hold key and kind only: jobs of a polled run are created and held one at
 * a time, so no job list is complete at this point.
 */
export async function announceApprovalHold(
  h: Db,
  scope: Scope,
  job: Job,
  extra: { attemptId?: string | undefined; payload?: Record<string, unknown> } = {},
): Promise<boolean> {
  const jobs = await listJobs(h, scope, job.runId);
  const current = jobs.find((j) => j.id === job.id) ?? job;
  const key = approvalHoldKey(current);
  const inHold = jobs.filter(
    (j) => j.id === current.id || (j.approvalKind !== null && approvalHoldKey(j) === key),
  );
  if (inHold.some((j) => j.id !== current.id && j.state === "awaiting_approval")) return false;
  await appendEvent(h, scope, {
    type: "approval.required",
    runId: job.runId,
    jobId: job.id,
    attemptId: extra.attemptId,
    payload: {
      ...extra.payload,
      hold_key: key,
      approval_kind: current.approvalKind,
    },
  });
  return true;
}
