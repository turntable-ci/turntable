import { z } from "zod";
import { DispatchError } from "../../poll/dispatch";
import { GithubError, RateLimited } from "../../poll/github";
import { refundTokenRuns } from "../../db/repos";
import { MAX_TRIES_PER_HOUR, MAX_TRY_PATCH_BYTES, MAX_TRY_PATCH_FILES } from "../../run/try-run";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { approvalRefusal } from "../approval-policy";
import type { UntrustedRunApproval } from "../../db/schema";
import { principalLabel } from "../principal";
import { effectiveRunDispatchAgents } from "../setting-guard";
import { chargeTokenBudgets } from "../token-budget";

export const runTry = defineOp({
  name: "run_try",
  summary: "Run a workflow on a base commit plus an uncommitted patch, without pushing.",
  description:
    "Fast feedback for a change that is not committed or pushed. Takes `base_sha` (a full commit " +
    "sha of the project's repo), `patch` (a unified diff, `git diff` output, at most " +
    `${MAX_TRY_PATCH_BYTES} bytes and ${MAX_TRY_PATCH_FILES} files, text only) and a \`workflow\`, ` +
    "and optionally `jobs` (job ids; the jobs they need run too). The run is ALWAYS untrusted_pr, " +
    "whatever the caller's role: no secrets, no write token, the untrusted egress. It posts " +
    "nothing to the forge (no check, status or comment), and list_runs and get_run show it only " +
    "to the principal that started it. The workflow file and local actions are read at the base " +
    "commit; a patch that changes anything under .github/workflows or .github/actions is " +
    "refused, as is a path outside the tree, under .git, a symlink or binary content. The " +
    "workflow's trigger filters are not applied (you chose the workflow); `event` is the event it " +
    "sees (push or pull_request). The patch is applied inside the sandbox and committed on top of " +
    "the base, so a checkout step sees the patched files; a patch that does not apply fails the " +
    `job with that reason. At most ${MAX_TRIES_PER_HOUR} starts per principal per hour (refused ` +
    "with the reset time), and a token's own run budgets (#739) apply. An agent token is refused " +
    "when the project's run_dispatch_agents policy is none. The run follows the project's " +
    "untrusted_run_approval as an untrusted pull request does: under no_agents (the default) a " +
    "run started with an agent token, or over MCP, is held for a human's approval (the callers " +
    "approve_run refuses) and a person's token over REST is not, under human " +
    "every run is held, under any none is (`held` in the result says which). Only a repo this project ingests, and " +
    "only when ingest is on. Needs operator or higher. The patch is stored with the run and " +
    "never written to the audit log. Writes and is audited.",
  input: z.object({
    base_sha: z
      .string()
      .regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/)
      .describe("Full commit sha the patch applies to."),
    patch: z
      .string()
      .min(1)
      .max(MAX_TRY_PATCH_BYTES)
      .describe(`A unified diff against base_sha, at most ${MAX_TRY_PATCH_BYTES} bytes.`),
    workflow: z
      .string()
      .min(1)
      .max(200)
      .describe("Workflow file under .github/workflows/, e.g. .github/workflows/ci.yml."),
    jobs: z
      .array(z.string().min(1).max(100))
      .max(50)
      .optional()
      .describe("Job ids to run; their needs come along. Default: every job."),
    event: z
      .enum(["push", "pull_request"])
      .default("push")
      .describe("The event the workflow sees. Its trigger filters are not applied."),
    repo: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      .optional()
      .describe("owner/name; only needed when the project ingests more than one repo."),
  }),
  output: z.object({
    run_id: z.string(),
    repo: z.string(),
    sha: z.string().describe("The base commit; the patch is applied on top in the sandbox."),
    trust_class: z.literal("untrusted_pr"),
    held: z.boolean().describe("True when the run waits for approval before any job starts."),
  }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/tries" },
  // Forge round trips (the workflow file) must not hold the write transaction.
  outsideTransaction: true,
  // The patch is source code: never in the audit log.
  logOmitFields: ["patch"],
  auditDetail: (o) => ({ run_id: o.run_id, resolved_repo: o.repo, resolved_sha: o.sha }),
  async handler(ctx, input) {
    if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
    if (!ctx.runDispatcher) {
      throw new OpError("unavailable", "this server cannot start runs (no poller)");
    }
    if (ctx.principal.kind === "account") {
      throw new OpError("forbidden", "not available to this principal");
    }
    const scope = { orgId: ctx.scope.orgId, projectId: ctx.scope.projectId };
    const agentPolicy =
      ctx.principal.kind === "token" && ctx.principal.tokenKind === "agent"
        ? await effectiveRunDispatchAgents(ctx.settings, ctx.db, scope.orgId, scope.projectId)
        : undefined;
    const charges = await chargeTokenBudgets(ctx);
    try {
      const out = await ctx.runDispatcher(scope, input.repo, {
        workflow: input.workflow,
        ref: input.base_sha,
        inputs: {},
        actor: principalLabel(ctx.principal),
        role: ctx.principal.role,
        ...(agentPolicy ? { agentPolicy } : {}),
        tryPatch: {
          patch: input.patch,
          jobs: input.jobs,
          event: input.event,
          settings: ctx.settings,
          // The one rule approve_run uses: a caller refused as an approver is held. This
          // includes a person's token over MCP under no_agents.
          hold: (policy) =>
            // An unknown policy holds (fail closed).
            !["human", "no_agents", "any"].includes(policy) ||
            approvalRefusal(policy as UntrustedRunApproval, {
              principal: ctx.principal,
              transport: ctx.transport,
            }) !== undefined,
        },
      });
      return {
        run_id: out.runId,
        repo: out.repo,
        sha: out.sha,
        trust_class: "untrusted_pr" as const,
        held: out.held,
      };
    } catch (err) {
      // The run never started: give the charge back.
      if (charges.length > 0) await refundTokenRuns(ctx.db, { orgId: ctx.scope.orgId }, charges);
      if (err instanceof DispatchError) throw new OpError(err.code, err.message);
      if (err instanceof RateLimited)
        throw new OpError("rate_limited", "GitHub rate limit: try again shortly");
      if (err instanceof GithubError) {
        throw new OpError(
          "unavailable",
          `GitHub answered ${err.status} while reading the workflow`,
        );
      }
      throw err;
    }
  },
});
