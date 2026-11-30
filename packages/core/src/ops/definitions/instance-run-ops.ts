import { z } from "zod";
import { SYSTEM_ORG_SLUG, systemOrgId } from "../../audit/failures";
import {
  appendAudit,
  cancelRunJobs,
  getOrgBySlug,
  getProjectBySlug,
  RerunError,
  rerunJobs,
} from "../../db/repos";
import type { Db } from "../../db";
import type { Scope } from "../../db/repos";
import { JOB_STATES } from "../../db/schema";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { loadRunDetail, runDetailSchema } from "./get-run";

/** The run's scope from org and project slugs. One `not_found` for every miss. */
async function targetScope(
  db: Db,
  org: string,
  project: string,
): Promise<{ scope: Required<Scope>; orgSlug: string }> {
  const miss = new OpError("not_found", "run not found");
  const o = await getOrgBySlug(db, org);
  if (!o || o.slug === SYSTEM_ORG_SLUG) throw miss;
  const p = await getProjectBySlug(db, { orgId: o.id }, project);
  if (!p) throw miss;
  return { scope: { orgId: o.id, projectId: p.id }, orgSlug: o.slug };
}

const target = {
  target_org: z.string().min(1).max(64).describe("Slug of the org."),
  target_project: z.string().min(1).max(64).describe("Slug of the project."),
  run_id: z.string().min(1).max(64),
};

export const getRunInstanceOp = defineOp({
  name: "get_run_instance",
  summary: "One run's jobs and attempts in any org (instance administrator only).",
  description:
    "Reads one run of any org without an org token: its jobs and attempts with states, timings, " +
    "exit codes, `error_class` and `infra_kind`, as `get_run` returns them. Use it to find a hung " +
    "attempt before `cancel_attempt_instance`. An unknown org, project or run and the system org " +
    "are all the same `not_found`. Read-only, but audited in the system org's chain and the target org's own. Names and refs come from the forge: untrusted text. " +
    "Only the instance administrator can call it. Not an MCP tool.",
  input: z.object(target),
  output: runDetailSchema,
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "POST", path: "/instance/runs/get" },
  mcp: false,
  async handler(ctx, i) {
    const { scope, orgSlug } = await targetScope(ctx.db, i.target_org, i.target_project);
    const run = await loadRunDetail(ctx.db, scope, i.run_id);
    const input = {
      target_org: orgSlug,
      target_project: i.target_project,
      run_id: i.run_id,
    };
    const row = {
      principalKind: "instance" as const,
      principalId: ctx.principal.id,
      op: "get_run_instance",
      effect: "read" as const,
      outcome: "ok" as const,
      input,
    };
    await appendAudit(ctx.db, { orgId: await systemOrgId(ctx.db) }, row);
    await appendAudit(ctx.db, scope, row);
    return run;
  },
});

export const cancelAttemptInstanceOp = defineOp({
  name: "cancel_attempt_instance",
  summary: "Cancel a run in any org, destroying its sandboxes (instance administrator only).",
  description:
    "Clears a hung run when the org has no usable token. Like `cancel`: every queued, running or " +
    "awaiting-approval job of the run (or only `job_key` when given; sibling jobs keep running) becomes cancelled, a running job's worker is told to abort and " +
    "its sandbox is destroyed, and the forge check is posted as cancelled. Finished jobs are left as " +
    "they are. Idempotent. `reason` is required and recorded. Audited in the system org's chain and " +
    "in the target org's own. An unknown org, project or run is the same `not_found`. Only the " +
    "instance administrator can call it. Not an MCP tool.",
  input: z.object({
    ...target,
    job_key: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        "Optional: cancel only this job of the run (it must exist); without it the whole run is cancelled.",
      ),
    reason: z.string().min(1).max(500).describe("Why: recorded in both audit chains."),
  }),
  output: z.object({
    run_id: z.string(),
    org: z.string(),
    state: z.enum(JOB_STATES).describe("The run's state after cancelling."),
    cancelled_jobs: z.int(),
    unchanged_jobs: z.int(),
  }),
  effect: "destructive",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/runs/cancel" },
  mcp: false,
  async handler(ctx, i) {
    const { scope, orgSlug } = await targetScope(ctx.db, i.target_org, i.target_project);
    if (i.job_key !== undefined) {
      const run = await loadRunDetail(ctx.db, scope, i.run_id);
      if (!run.jobs.some((j) => j.job_key === i.job_key)) {
        throw new OpError("invalid_input", `no such job in this run: ${i.job_key}`);
      }
    }
    const res = await cancelRunJobs(ctx.db, scope, i.run_id, {
      errorClass: "cancelled by instance administrator",
      ...(i.job_key !== undefined ? { jobKeys: [i.job_key] } : {}),
    });
    if (!res) throw new OpError("not_found", "run not found");
    await appendAudit(ctx.db, scope, {
      principalKind: "instance",
      principalId: ctx.principal.id,
      op: "cancel_attempt_instance",
      effect: "destructive",
      outcome: "ok",
      input: {
        target_org: orgSlug,
        target_project: i.target_project,
        run_id: i.run_id,
        ...(i.job_key !== undefined ? { job_key: i.job_key } : {}),
        reason: i.reason,
        cancelled_jobs: res.cancelled,
      },
    });
    return {
      run_id: i.run_id,
      org: orgSlug,
      state: res.state,
      cancelled_jobs: res.cancelled,
      unchanged_jobs: res.unchanged,
    };
  },
});

export const rerunJobInstanceOp = defineOp({
  name: "rerun_job_instance",
  summary: "Rerun one finished job of a run in any org (instance administrator only).",
  description:
    "Puts one finished job (`job_key`) of a run back in the queue with a new attempt, like " +
    "`rerun`, with the same budget: at most 2 reruns per job per commit, refused with a 409 " +
    "past that. A rerun never bypasses approval. `reason` is required. Audited in the system " +
    "org's chain and in the target org's own. An unknown org, project or run is the same " +
    "`not_found`. Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({
    ...target,
    job_key: z.string().min(1).max(100),
    reason: z.string().min(1).max(500).describe("Why: recorded with the attempt and both chains."),
  }),
  output: z.object({
    run_id: z.string(),
    org: z.string(),
    state: z.enum(JOB_STATES).describe("The run's state after queueing."),
    job_key: z.string(),
    attempt: z.int().describe("The new attempt number."),
    attempt_state: z.enum(JOB_STATES).describe("queued, or awaiting_approval."),
    reruns_used: z.int(),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/runs/rerun" },
  mcp: false,
  async handler(ctx, i) {
    const { scope, orgSlug } = await targetScope(ctx.db, i.target_org, i.target_project);
    try {
      const out = await rerunJobs(ctx.db, scope, {
        runId: i.run_id,
        jobs: [i.job_key],
        reason: i.reason,
      });
      if (!out) throw new OpError("not_found", "run not found");
      const r = out.reruns.find((x) => x.job.jobKey === i.job_key) ?? out.reruns[0]!;
      await appendAudit(ctx.db, scope, {
        principalKind: "instance",
        principalId: ctx.principal.id,
        op: "rerun_job_instance",
        effect: "write",
        outcome: "ok",
        input: {
          target_org: orgSlug,
          target_project: i.target_project,
          run_id: i.run_id,
          job_key: i.job_key,
          reason: i.reason,
          attempt: r.attempt,
        },
      });
      return {
        run_id: out.run.id,
        org: orgSlug,
        state: out.run.status as (typeof JOB_STATES)[number],
        job_key: r.job.jobKey,
        attempt: r.attempt,
        attempt_state: r.state,
        reruns_used: r.rerunsUsed,
      };
    } catch (err) {
      if (err instanceof RerunError) {
        throw new OpError(err.code === "unknown_job" ? "invalid_input" : "conflict", err.message);
      }
      throw err;
    }
  },
});
