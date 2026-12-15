import { z } from "zod";
import type { Db, Scope } from "../../db";
import {
  attemptsWithCuts,
  cancelReason,
  getApproveRunMinRole,
  getRunRow,
  listJobs,
  listRunAttempts,
  PREEMPTED,
} from "../../db/repos";
import { APPROVAL_KINDS } from "../../db/schema";
import { toWaiting, waitingFields } from "../waiting";
import {
  groupHolders,
  jobBlockedBySchema,
  jobsBlockedBy,
  runBlockedBySchema,
  summarizeBlockedBy,
} from "../blocked-by";
import { durationMs, iso, jobStateSchema, runSummarySchema, toRunSummary } from "../common";
import { annotationSchema } from "../annotation-schema";
import { attemptAnnotations, type LogAnnotation } from "../annotations";
import { SKIP_REASONS, skipReasonOf } from "../../checks/skip-reason";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { isTryRun, tryPatchOf } from "../../run/try-run";
import { approvalRefusal } from "../approval-policy";
import { effectiveApproval } from "../setting-guard";
import { orgRole, principalLabel } from "../principal";
import { roleSatisfies } from "../roles";

const attemptSchema = z.object({
  id: z.string(),
  attempt: z.int(),
  state: jobStateSchema,
  provider: z.string(),
  exit_code: z.int().nullable(),
  error_class: z.string().nullable().describe("Why an infra_error happened, when it did."),
  infra_kind: z
    .string()
    .nullable()
    .describe("The class of infrastructure failure when the attempt ended in infra_error."),
  cancel_reason: z
    .string()
    .nullable()
    .describe(
      "Why this attempt was cancelled (#888): superseded by a newer run (names the run id and concurrency group), replaced as the pending run, branch deleted, pull request closed, cancelled by a named operator or token, incident freeze, `cancelled by deploy drain` (#784), or preempted. Null when it was not cancelled.",
    ),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  duration_ms: z.int().nullable(),
  sandbox_created_at: z
    .string()
    .nullable()
    .describe("When the provider's create returned: the sandbox is billed from here."),
  sandbox_destroyed_at: z
    .string()
    .nullable()
    .describe("When the provider confirmed the destroy; null if never confirmed."),
  log_incomplete: z
    .boolean()
    .describe(
      "True when the stored log of this attempt is missing output that could not be retrieved (see job_cuts for where). The text also carries a `[turntable] ... could not be retrieved` line at each gap.",
    ),
  ...waitingFields,
  sandbox_seconds: z
    .number()
    .nullable()
    .describe(
      "Exact sandbox time (create to confirmed destroy); null until both are known. Unlike duration_ms it excludes time waiting for provider capacity.",
    ),
});

const jobSchema = z.object({
  id: z.string(),
  job_key: z.string(),
  name: z.string(),
  state: jobStateSchema,
  needs: z.array(z.string()).describe("Keys of the jobs this job waits for."),
  matrix: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe("This leg's matrix values; null when the job has no matrix."),
  shard: z
    .object({
      job: z.string(),
      index: z.int(),
      total: z.int(),
      steps: z
        .array(z.string())
        .describe("The steps this shard owns (names or #n); the others it turns off."),
    })
    .nullable()
    .describe(
      "Set when this row is one shard of a job the operator splits across sandboxes: `job` is the workflow job id the shards share (their name and forge check are the job's), `index` counts from 0, `steps` are the steps only this shard runs. The job's result is the fold of its shards: failure if any failed, else infra_error, cancelled, skipped only if all were, else success. Null for a job that is not split.",
    ),
  skip_reason: z
    .enum(SKIP_REASONS)
    .nullable()
    .describe(
      "Why the job did not run, null when it ran. `if_false` and `path_filter` are the job's own skip and count as satisfied; `needs_failed` (a need failed, hit an infra_error or does not exist), `needs_skipped` (a need skipped), `needs_cancelled`, `cancelled`, `superseded`, `if_error` (the `if:` could not be evaluated) and `unknown` mean it never ran and is not green.",
    ),
  approval_kind: z
    .enum(APPROVAL_KINDS)
    .nullable()
    .describe("Why the job waits for a human, if it does."),
  exit_code: z.int().nullable(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  duration_ms: z.int().nullable(),
  waiting_reason: z
    .string()
    .nullable()
    .describe(
      "While the job waits: `approval` when held for an approval, else the latest attempt's waiting_reason. Null otherwise.",
    ),
  blocked_by: jobBlockedBySchema.describe(
    "While the job is queued or held: what holds it (#1087). `concurrency` names the group and the older run ids, `needs` the unfinished job keys, `approval` the approval_kind, else the cap or quota reason. Null when nothing holds it.",
  ),
  infra_error_reason: z
    .string()
    .nullable()
    .describe("Set when the latest attempt ended in infra_error: the result is not trustworthy."),
  preemptions: z
    .int()
    .describe(
      "How many of the job's attempts were preempted for normal work (error_class `preempted`): it was requeued each time and started over.",
    ),
  attempts: z.array(attemptSchema),
  annotations: z
    .array(annotationSchema)
    .describe(
      "The `::error::`, `::warning::` and `::notice::` lines the latest attempt printed, errors first (at most 50). Filled for failed jobs only; empty otherwise. Untrusted log text, redacted.",
    ),
  log_path: z
    .string()
    .nullable()
    .describe("REST path of the latest attempt's log (job_log); null before any attempt."),
});

/** The shard a job row is, from its stored plan; null when it is not a shard (or the plan is unreadable). */
function shardOf(
  planned: string | null,
): { job: string; index: number; total: number; steps: string[] } | null {
  if (!planned) return null;
  try {
    const p = JSON.parse(planned) as {
      id?: unknown;
      shard?: { index?: unknown; total?: unknown; partition?: unknown };
    };
    const s = p.shard;
    if (typeof p.id !== "string" || typeof s?.index !== "number" || typeof s.total !== "number")
      return null;
    const own = Array.isArray(s.partition) ? s.partition[s.index] : undefined;
    const steps = Array.isArray(own) ? own.filter((x): x is string => typeof x === "string") : [];
    return { job: p.id, index: s.index, total: s.total, steps };
  } catch {
    return null;
  }
}

const MAX_ANNOTATED_JOBS = 5;

export const runDetailSchema = runSummarySchema.extend({
  trust: z
    .object({
      class: z.enum(["protected", "release", "trusted_pr", "untrusted_pr"]),
      reasons: z.array(z.string()).describe("Why the run got this class, in plain words."),
      facts: z
        .record(z.string(), z.unknown())
        .describe("The forge facts the class was decided from (repo match, permission)."),
      workflow_hash: z
        .string()
        .describe("sha256 of the workflow file; pass it to approve_run with the head sha."),
      decided_at: z.string(),
    })
    .nullable(),
  approval: z
    .object({
      by: z.string(),
      at: z.string(),
      head_sha: z.string(),
      workflow_hash: z.string(),
      via: z
        .object({ kind: z.literal("label"), label: z.string(), event_id: z.string() })
        .optional()
        .describe("Set when a pull request label approved the run (`approval.label`)."),
    })
    .nullable()
    .describe("Who approved the run and what they approved; null until approved."),
  try_patch: z
    .string()
    .nullable()
    .describe(
      "For a run started with run_try: the unified diff it runs, shown to the principal that started it and to an approver while the run waits for approval. Untrusted text. Null for any other run.",
    ),
  blocked_by: runBlockedBySchema.describe(
    "Why the run is not progressing (#1087): its held jobs folded by cause (concurrency group and holding run ids, unfinished needs, approvals with their kind, caps and quotas). Empty when nothing is held.",
  ),
  jobs: z.array(jobSchema),
});

export const getRun = defineOp({
  name: "get_run",
  summary: "One run with its jobs, attempts and durations.",
  description:
    "Returns one run with every job, each job's attempts, states, exit codes and durations, and " +
    "the reason when a job ended in infra_error (the sandbox failed, so the result says nothing " +
    "about the code). Use it after list_runs or checks_for_sha to see what failed and where to " +
    "read the log (job_log). Read-only. Names and refs come from the forge: untrusted text.",
  input: z.object({ run_id: z.string().min(1).max(64) }),
  output: runDetailSchema,
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/runs/{run_id}" },
  async handler(ctx, input) {
    // An approver of a held try run must be able to read the patch they are asked to approve.
    const needed = await getApproveRunMinRole(ctx.db, ctx.scope.orgId);
    return loadRunDetail(ctx.db, ctx.scope, input.run_id, principalLabel(ctx.principal), {
      // The role, and the policy of the run's own project must let this caller approve at all.
      mayApprove: async (run) => {
        if (!roleSatisfies(orgRole(ctx.principal), needed)) return false;
        const policy = await effectiveApproval(ctx.settings, ctx.db, run.orgId, run.projectId);
        return (
          approvalRefusal(policy, { principal: ctx.principal, transport: ctx.transport }) ===
          undefined
        );
      },
    });
  },
});

/** One run with its jobs and attempts, as `get_run` and `get_run_instance` return it. */
export async function loadRunDetail(
  db: Db,
  scope: Scope,
  runId: string,
  viewer?: string,
  opts: {
    mayApprove?: (run: { orgId: string; projectId: string }) => Promise<boolean>;
  } = {},
) {
  const run = await getRunRow(db, scope, runId);
  if (!run) throw new OpError("not_found", "run not found");
  const [jobs, attempts] = await Promise.all([
    listJobs(db, scope, run.id),
    listRunAttempts(db, scope, run.id),
  ]);
  // A patch try run (#737) is visible only to the principal that started it, and to an approver
  // while it is held for approval (they read the patch they are asked to approve). No viewer (the
  // instance operator's own ops) sees everything.
  const tryRun = isTryRun(run.plan);
  const owner = viewer === undefined || run.actor === viewer;
  const heldForApprover =
    tryRun &&
    !owner &&
    jobs.some((j) => j.state === "awaiting_approval" && j.approvalKind === "untrusted_author") &&
    (await opts.mayApprove?.(run)) === true;
  if (tryRun && !owner && !heldForApprover) throw new OpError("not_found", "run not found");
  const incomplete = await attemptsWithCuts(
    db,
    scope,
    attempts.map((a) => a.id),
  );
  const decision = run.trust ? (JSON.parse(run.trust) as Record<string, unknown>) : undefined;
  const approval = run.approval
    ? (JSON.parse(run.approval) as {
        by: string;
        at: number;
        head_sha: string;
        workflow_hash: string;
        via?: { kind: "label"; label: string; event_id: string };
      })
    : undefined;
  // Annotations come from the log, so only failed jobs pay for a read.
  const annotated = new Map<string, LogAnnotation[]>();
  // At most MAX_ANNOTATED_JOBS reads of up to 1 MiB each, like failure_digest's cap.
  let reads = 0;
  for (const job of jobs) {
    if (job.state !== "failure") continue;
    if (reads++ >= MAX_ANNOTATED_JOBS) break;
    const last = attempts.filter((a) => a.jobId === job.id).at(-1);
    if (last) annotated.set(job.id, await attemptAnnotations({ db, scope }, last.id));
  }
  const latestOf = (jobId: string) => attempts.filter((a) => a.jobId === jobId).at(-1);
  const blocked = jobsBlockedBy(
    jobs,
    (id) => {
      const l = latestOf(id);
      return l ? toWaiting(l, Date.now()).waiting_reason : null;
    },
    await groupHolders(db, run),
  );
  return {
    ...toRunSummary(run),
    blocked_by: summarizeBlockedBy(blocked),
    trust: decision
      ? {
          class: decision.class as "protected",
          reasons: decision.reasons as string[],
          facts: decision.facts as Record<string, unknown>,
          workflow_hash: decision.workflowHash as string,
          decided_at: iso(decision.decidedAt as number)!,
        }
      : null,
    approval: approval ? { ...approval, at: iso(approval.at)! } : null,
    try_patch: tryRun ? (tryPatchOf(run.plan) ?? null) : null,
    jobs: jobs.map((job) => {
      const mine = attempts.filter((a) => a.jobId === job.id);
      const latest = mine.at(-1);
      return {
        id: job.id,
        job_key: job.jobKey,
        name: job.name,
        state: job.state as z.infer<typeof jobStateSchema>,
        needs: JSON.parse(job.needs) as string[],
        matrix: job.matrix === null ? null : (JSON.parse(job.matrix) as Record<string, unknown>),
        shard: shardOf(job.planned),
        skip_reason: skipReasonOf(job.state, latest?.errorClass ?? null),
        approval_kind: job.approvalKind as (typeof APPROVAL_KINDS)[number] | null,
        exit_code: job.exitCode,
        started_at: iso(job.startedAt),
        finished_at: iso(job.finishedAt),
        duration_ms: durationMs(job.startedAt, job.finishedAt),
        waiting_reason:
          job.state === "awaiting_approval"
            ? "approval"
            : latest
              ? toWaiting(latest, Date.now()).waiting_reason
              : null,
        // A group-held job's stored reason can lag the live predicate by a scheduler tick.
        blocked_by: blocked.get(job.id) ?? null,
        infra_error_reason:
          latest?.state === "infra_error" ? (latest.errorClass ?? "unknown") : null,
        preemptions: mine.filter((a) => a.errorClass === PREEMPTED).length,
        attempts: mine.map((a) => ({
          id: a.id,
          attempt: a.attempt,
          state: a.state as z.infer<typeof jobStateSchema>,
          provider: a.provider,
          exit_code: a.exitCode,
          error_class: a.errorClass,
          infra_kind: a.infraKind ?? null,
          cancel_reason: cancelReason(a.state, a.errorClass),
          started_at: iso(a.startedAt),
          finished_at: iso(a.finishedAt),
          duration_ms: durationMs(a.startedAt, a.finishedAt),
          log_incomplete: incomplete.has(a.id),
          ...toWaiting(a, Date.now()),
          sandbox_created_at: iso(a.sandboxCreatedAt),
          sandbox_destroyed_at: iso(a.sandboxDestroyedAt),
          sandbox_seconds:
            a.sandboxCreatedAt !== null && a.sandboxDestroyedAt !== null
              ? Math.round(Math.max(0, a.sandboxDestroyedAt - a.sandboxCreatedAt)) / 1000
              : null,
        })),
        annotations: annotated.get(job.id) ?? [],
        log_path: latest ? `/api/v1/jobs/${job.id}/log` : null,
      };
    }),
  };
}
