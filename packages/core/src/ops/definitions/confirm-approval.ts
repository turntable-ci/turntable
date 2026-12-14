// `confirm` approval level (#1070): one click in a signed-in web session releases a hold, with no
// key ceremony. A web session only, with a GitHub sign-in from the last 10 minutes (the re-auth
// window). Never for a release environment: the release lane can only verify a signature, so a
// confirmation would make it take main's word. The level is read for THIS hold from the org's
// settings, so a stricter level (passkey, hardware) refuses it.
import { z } from "zod";
import { authorBlocked } from "../../approvals/apply";
import { type ApprovalLevel, releaseLevelRefusal } from "../../approvals/policy-setting";
import {
  ApproveError,
  approveRun,
  getApproveRunMinRole,
  getEnvPolicy,
  getIdentityByUserId,
  getProject,
  getProjectSigning,
  getRun,
  getRunHoldLevel,
  getSessionSignedInAt,
  isReleaseEnvironment,
  parseTrust,
  releaseEnvironmentJobs,
  waitingEnvironments,
} from "../../db/repos";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { principalLabel } from "../principal";
import { type Role, roleSatisfies } from "../roles";
import { effectiveApproval } from "../setting-guard";

/** How recent the person's GitHub sign-in must be to confirm. */
export const CONFIRM_SIGN_IN_MS = 10 * 60_000;

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}): OpError =>
  new OpError("forbidden", `${reason}: ${message}`, { reason, ...extra }, { refused: reason });

export const confirmApprovalOp = defineOp({
  name: "confirm_approval",
  summary: "Release a held run or environment with one click, when its level is confirm.",
  description:
    "The `confirm` approval level: a person who has read the review screen (commit, workflow " +
    "hash, environment) releases the hold from a signed-in web session, with no passkey. Pass " +
    "the run's head_sha and workflow_hash, and `environment` for a job waiting in an " +
    "environment (without it the run's untrusted-author hold is released, under the org's " +
    "`run_hold_approval_level`). Refused unless the level that applies is exactly `confirm` " +
    "(`level_requires_signature` for passkey and hardware), for a release environment " +
    "(`confirm_never_satisfies_release`: the release lane only verifies a signature), when the " +
    "sign-in is older than 10 minutes (`fresh_sign_in_required`), when the project requires a " +
    "human signature (`untrusted_run_approval` human), and for the author of the run unless the " +
    "environment allows it. Not for tokens, agents or MCP. Audited.",
  input: z.object({
    run_id: z.string().min(1).max(64),
    head_sha: z.string().regex(/^[0-9a-fA-F]{40,64}$/),
    workflow_hash: z.string().regex(/^[0-9a-fA-F]{64}$/),
    environment: z.string().min(1).max(100).optional(),
  }),
  output: z.object({
    run_id: z.string(),
    level: z.literal("confirm"),
    released_jobs: z.int(),
    state: z.string(),
    confirmed_by: z.string(),
  }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/runs/{run_id}/confirm" },
  mcp: false,
  async handler(ctx, input) {
    const p = ctx.principal;
    if (p.kind !== "session") {
      throw refuse("confirm_needs_session", "confirm is a click in a signed-in web session");
    }
    const signedInAt = p.sessionHash ? await getSessionSignedInAt(ctx.db, p.sessionHash) : null;
    if (signedInAt === null || ctx.now() - signedInAt > CONFIRM_SIGN_IN_MS) {
      throw refuse(
        "fresh_sign_in_required",
        "sign in with GitHub again: confirming needs a sign-in from the last 10 minutes",
      );
    }
    const run = await getRun(ctx.db, ctx.scope, input.run_id);
    if (!run) throw new OpError("not_found", "run not found");
    const trust = parseTrust(run);
    if (run.sha === null || run.sha.toLowerCase() !== input.head_sha.toLowerCase())
      throw new OpError("conflict", "head_sha is not the sha of this run");
    if (!trust || trust.workflowHash !== input.workflow_hash.toLowerCase())
      throw new OpError("conflict", "workflow_hash is not the hash of this run's workflow");
    const orgId = ctx.scope.orgId;
    const runScope = { orgId, projectId: run.projectId };
    const login = (await getIdentityByUserId(ctx.db, p.id))?.login ?? null;
    const by = `${principalLabel(p)} (confirmed)`;

    if (input.environment !== undefined) {
      const environment = input.environment;
      const policy = await getEnvPolicy(ctx.db, orgId, environment, ctx.settings);
      const release =
        (await isReleaseEnvironment(ctx.db, orgId, environment)) ||
        (await getProjectSigning(ctx.db, runScope)).environment === environment;
      if (release) {
        throw refuse(
          "confirm_never_satisfies_release",
          releaseLevelRefusal("confirm") ?? "confirm cannot release a release environment",
        );
      }
      if (policy.level !== "confirm") {
        throw refuse(
          "level_requires_signature",
          `${environment} is at level ${policy.level}, not confirm`,
          { level: policy.level },
        );
      }
      if (!(await waitingEnvironments(ctx.db, runScope, run.id)).includes(environment))
        throw new OpError("conflict", "no job of this run waits for approval in that environment");
      const blocked = authorBlocked(policy, login, run);
      if (blocked !== null)
        throw refuse(
          "approver_is_author",
          blocked === "author"
            ? "the author of a run cannot approve it"
            : "cannot establish that you are not the author of this run",
        );
      const r = await releaseEnvironmentJobs(ctx.db, runScope, run.id, environment);
      return {
        run_id: run.id,
        level: "confirm" as const,
        released_jobs: r.released,
        state: r.state,
        confirmed_by: by,
      };
    }

    // The run's untrusted-author hold.
    let needed: Role = await getApproveRunMinRole(ctx.db, orgId);
    if (run.ref.startsWith("refs/tags/") && trust.class === "release") needed = "release_operator";
    if (!roleSatisfies(p.role, needed))
      throw new OpError("forbidden", `confirm_approval requires role ${needed} in this org`);
    const project = await getProject(ctx.db, { orgId }, run.projectId);
    if (!project) throw new OpError("not_found", "run not found");
    // A tag held for a release operator is a release decision: it needs the release lane's rule.
    if (run.ref.startsWith("refs/tags/") && trust.class === "release") {
      throw refuse(
        "confirm_never_satisfies_release",
        releaseLevelRefusal("confirm") ?? "confirm cannot release a release run",
      );
    }
    const level: ApprovalLevel = await getRunHoldLevel(ctx.db, orgId, ctx.settings);
    if (level !== "confirm") {
      throw refuse("level_requires_signature", `run holds are at level ${level}, not confirm`, {
        level,
      });
    }
    if ((await effectiveApproval(ctx.settings, ctx.db, orgId, run.projectId)) === "human") {
      throw refuse(
        "approval_requires_human",
        "this project requires an enrolled approver's signed statement",
      );
    }
    if (login !== null && run.actor && login.toLowerCase() === run.actor.toLowerCase())
      throw refuse("approver_is_author", "the author of a run cannot approve it");
    try {
      const res = await approveRun(ctx.db, ctx.scope, run.id, {
        headSha: input.head_sha,
        workflowHash: input.workflow_hash,
        by,
        now: ctx.now(),
      });
      if (!res) throw new OpError("not_found", "run not found");
      return {
        run_id: run.id,
        level: "confirm" as const,
        released_jobs: res.released,
        state: res.state,
        confirmed_by: by,
      };
    } catch (err) {
      if (err instanceof ApproveError) throw new OpError("conflict", err.message);
      throw err;
    }
  },
});
