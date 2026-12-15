import { redactString } from "@turntable/redact";
import { assertTryRunVisible } from "../try-visibility";
import { z } from "zod";
import { cancelRunJobs, getRun, parseTrust } from "../../db/repos";
import { JOB_STATES } from "../../db/schema";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { principalLabel } from "../principal";
import { effectiveCancelProtected } from "../setting-guard";

export const cancel = defineOp({
  name: "cancel",
  summary: "Cancel a run: queued, running and waiting jobs become cancelled.",
  description:
    "Cancels a run by moving every queued, running or awaiting-approval job to cancelled. Jobs " +
    "that already finished are left as they are. Idempotent: cancelling a finished or already " +
    "cancelled run changes nothing. Destructive and audited; it needs the operator role. A running " +
    "job is stopped at once: its worker is told to abort and its sandbox is destroyed (a worker " +
    "in another process stops at its next heartbeat). An optional reason (up to 500 characters) is recorded in the audit entry and, redacted, in the cancel cause. Each cancelled attempt records the cause, " +
    "`cancelled by <kind>:<id>`, shown as `cancel_reason` by get_run. On a protected or release run an agent token is refused unless the project's cancel_protected setting (default operators) lets it; with agents_with_reason it needs a non-empty reason, with humans it is refused.",
  input: z.object({
    run_id: z.string().min(1).max(64),
    reason: z
      .preprocess(
        (v) => (typeof v === "string" ? (v.trim() === "" ? undefined : v.trim()) : v),
        z.string().max(500).optional(),
      )
      .describe(
        "Why (optional, up to 500 characters). Trimmed; blank counts as absent. Recorded in the audit entry.",
      ),
  }),
  output: z.object({
    run_id: z.string(),
    state: z.enum(JOB_STATES).describe("The run's state after cancelling."),
    cancelled_jobs: z.int(),
    unchanged_jobs: z.int().describe("Jobs already finished, left as they were."),
  }),
  effect: "destructive",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/runs/{run_id}/cancel" },
  async handler(ctx, input) {
    // One implementation (shared with supersession and Ctrl-C of a local run). Running attempts
    // are announced after commit, so a worker in this process aborts and destroys the sandbox at
    // once; another process's worker stops at its next heartbeat.
    const run = await getRun(ctx.db, ctx.scope, input.run_id);
    if (!run) throw new OpError("not_found", "run not found");
    assertTryRunVisible(ctx, run);
    // A protected or release run can be a deploy gate, and an agent reads untrusted text, so the
    // project's `cancel_protected` decides who may stop one (default operators: an agent token may; humans: none).
    const klass = parseTrust(run)?.class;
    if (
      (klass === "protected" || klass === "release") &&
      ctx.principal.kind === "token" &&
      ctx.principal.tokenKind === "agent"
    ) {
      const policy = await effectiveCancelProtected(ctx.settings, ctx.db, run.orgId, run.projectId);
      if (policy === "humans") {
        throw new OpError(
          "forbidden",
          "agent tokens may not cancel protected or release runs in this project (cancel_protected)",
        );
      }
      if (policy === "agents_with_reason" && !input.reason) {
        throw new OpError(
          "forbidden",
          "agent tokens must give a reason (1-500 characters) to cancel protected or release runs in this project (cancel_protected)",
        );
      }
    }
    const who = principalLabel(ctx.principal);
    // The reason is stored with the cause and shown as cancel_reason: redacted, one line.
    const why = input.reason
      ? redactString(input.reason)
          .replace(/[\u0000-\u001f\u007f]+/g, " ")
          .trim()
      : "";
    const res = await cancelRunJobs(ctx.db, ctx.scope, input.run_id, {
      errorClass: why ? `cancelled by ${who}: ${why}` : `cancelled by ${who}`,
    });
    if (!res) throw new OpError("not_found", "run not found");
    return {
      run_id: input.run_id,
      state: res.state,
      cancelled_jobs: res.cancelled,
      unchanged_jobs: res.unchanged,
    };
  },
});
