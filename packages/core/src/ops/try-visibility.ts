// Who may see a patch try run (#737). A try run runs an unreviewed diff, so every op that takes a
// run or job id answers `not_found` for anyone but the principal that started it. The one
// exception is get_run for an approver of a run held for approval (see loadRunDetail): they must
// read the patch they are asked to approve.
import { getRun, listJobs } from "../db/repos";
import { isTryRun } from "../run/try-run";
import type { OpContext } from "./define";
import { OpError } from "./errors";
import { principalLabel } from "./principal";

/** Throws `not_found` when `run` is a try run started by someone other than the caller. */
export function assertTryRunVisible(
  ctx: OpContext,
  run: { plan: string | null; actor: string | null },
  what = "run",
): void {
  if (isTryRun(run.plan) && run.actor !== principalLabel(ctx.principal)) {
    throw new OpError("not_found", `${what} not found`);
  }
}

/** The same check for an op that holds a job: loads the job's run first. */
export async function assertJobTryVisible(ctx: OpContext, job: { runId: string }): Promise<void> {
  const run = await getRun(ctx.db, ctx.scope, job.runId);
  if (run) assertTryRunVisible(ctx, run, "job");
}

/**
 * For the approval ops: another principal's try run is visible only while a job of it waits for
 * an untrusted-author approval (the approver must reach it); otherwise `not_found`.
 */
export async function assertTryRunApprovable(
  ctx: OpContext,
  run: { id: string; plan: string | null; actor: string | null },
): Promise<void> {
  if (!isTryRun(run.plan) || run.actor === principalLabel(ctx.principal)) return;
  const jobs = await listJobs(ctx.db, ctx.scope, run.id);
  if (!jobs.some((j) => j.state === "awaiting_approval" && j.approvalKind === "untrusted_author")) {
    throw new OpError("not_found", "run not found");
  }
}
