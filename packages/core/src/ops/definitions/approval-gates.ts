// Named approval gates per project (#816). A person approves one commit sha for a gate; a job
// whose `environment:` names the gate waits for that approval (or fails, by the gate's policy).
// The controller does the check, so the job needs no token to read a commit status.
import { z } from "zod";
import {
  approveGateSha,
  deleteGate,
  GATE_NAME,
  getGate,
  listGateApprovals,
  listGates,
  PROTECTED_ENVIRONMENTS,
  revokeGateSha,
  upsertGate,
} from "../../db/repos";
import { GATE_ON_UNAPPROVED } from "../../db/schema";
import { iso } from "../common";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";
import { orgRole, principalLabel } from "../principal";
import { type Role, roleSatisfies } from "../roles";

const GATE_ROLES = ["member", "admin", "owner"] as const;
const gateName = z
  .string()
  .regex(GATE_NAME)
  .describe("The gate's name: the `environment:` a job declares to be bound to it.");
const sha = z
  .string()
  .regex(/^[0-9a-fA-F]{40,64}$/)
  .describe("The full commit sha (40 or 64 hex characters). An abbreviation is refused.");

function project(ctx: OpContext): { orgId: string; projectId: string } {
  if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
  return { orgId: ctx.scope.orgId, projectId: ctx.scope.projectId };
}

/** A web session defining or deleting a gate changes who may release code: a fresh passkey step-up. */
function requireStepUpForSession(ctx: OpContext, action: string): void {
  if (ctx.principal.kind === "session" && ctx.stepUp?.action !== action)
    throw new OpError(
      "forbidden",
      `${action} needs a fresh passkey step-up (step_up_required): call session_step_up_challenge`,
      { reason: "step_up_required" },
    );
}

/**
 * Approving is a person's act: a web session with a fresh passkey step-up for exactly this
 * request, or the host's own member principal. A token (an agent's included) never approves.
 */
async function requirePerson(
  ctx: OpContext,
  action: string,
  gate: string,
): Promise<ReturnType<typeof project>> {
  const scope = project(ctx);
  const g = await getGate(ctx.db, scope, gate);
  if (!g) throw new OpError("not_found", `no approval gate named ${gate}`);
  const p = ctx.principal;
  if (p.kind !== "session" && p.kind !== "member")
    throw new OpError("forbidden", `${action} is a person's call: use the web app`, {
      reason: "approval_requires_human",
    });
  if (p.kind === "session" && ctx.stepUp?.action !== action)
    throw new OpError(
      "forbidden",
      `${action} needs a fresh passkey step-up (step_up_required): call session_step_up_challenge`,
      { reason: "step_up_required" },
    );
  if (!roleSatisfies(orgRole(p), g.minRole as Role))
    throw new OpError("forbidden", `gate ${gate} needs the ${g.minRole} role to ${action}`);
  return scope;
}

const gateShape = z.object({
  name: z.string(),
  on_unapproved: z.enum(GATE_ON_UNAPPROVED),
  min_role: z.enum(GATE_ROLES),
});

export const approvalGates = defineOp({
  name: "approval_gates",
  summary: "A project's approval gates and the approvals recorded for them.",
  description:
    "Lists the project's named approval gates (a job whose `environment:` names one waits for a " +
    "person to approve the run's exact commit sha) and the latest approvals and revocations, " +
    "newest first. Pass `sha` to see only that commit's, and `approved` then tells whether each " +
    "gate is approved at it. Names are plain; `approved_by` is a person's label. Read-only.",
  input: z.object({ sha: sha.optional() }),
  output: z.object({
    gates: z.array(gateShape.extend({ approved: z.boolean().nullable() })),
    approvals: z.array(
      z.object({
        gate: z.string(),
        sha: z.string(),
        approved_by: z.string(),
        approved_at: z.string(),
        revoked_at: z.string().nullable(),
        revoked_by: z.string().nullable(),
      }),
    ),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "GET", path: "/approval-gates" },
  async handler(ctx, i) {
    const scope = project(ctx);
    const gates = await listGates(ctx.db, scope);
    const approvals = await listGateApprovals(ctx.db, scope, { sha: i.sha });
    return {
      gates: gates.map((g) => ({
        name: g.name,
        on_unapproved: g.onUnapproved as (typeof GATE_ON_UNAPPROVED)[number],
        min_role: g.minRole as (typeof GATE_ROLES)[number],
        approved:
          i.sha === undefined
            ? null
            : approvals.some((a) => a.gate === g.name && a.revokedAt === null),
      })),
      approvals: approvals.map((a) => ({
        gate: a.gate,
        sha: a.sha,
        approved_by: a.approvedBy,
        approved_at: iso(a.createdAt)!,
        revoked_at: iso(a.revokedAt),
        revoked_by: a.revokedBy,
      })),
    };
  },
});

export const setApprovalGate = defineOp({
  name: "set_approval_gate",
  summary: "Create or change a project's approval gate (admin).",
  description:
    "Defines the gate `name` (the `environment:` a job declares) with what a bound job does while " +
    "its sha is unapproved: `wait` holds it (waiting_reason `approval`) until a person approves, " +
    "`fail` fails it at once with `approval_gate:<name>: sha not approved`. `min_role` is the " +
    "lowest org role that may approve and revoke (default admin). The names `production` and " +
    "`release` are protected environments with their own signed quorum and cannot be gates. " +
    "Applies to runs created after the change. Audited. Not an MCP tool.",
  input: z.object({
    name: gateName,
    on_unapproved: z.enum(GATE_ON_UNAPPROVED).default("wait"),
    min_role: z.enum(GATE_ROLES).default("admin"),
  }),
  output: gateShape,
  effect: "write",
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approval-gates" },
  mcp: false,
  async handler(ctx, i) {
    const scope = project(ctx);
    requireStepUpForSession(ctx, "set_approval_gate");
    if (PROTECTED_ENVIRONMENTS.includes(i.name.toLowerCase()))
      throw new OpError(
        "invalid_input",
        `${i.name} is a protected environment with its own approval policy; pick another name`,
      );
    await upsertGate(ctx.db, scope, {
      name: i.name,
      onUnapproved: i.on_unapproved,
      minRole: i.min_role,
      by: principalLabel(ctx.principal),
    });
    return { name: i.name, on_unapproved: i.on_unapproved, min_role: i.min_role };
  },
});

export const deleteApprovalGate = defineOp({
  name: "delete_approval_gate",
  summary: "Delete a project's approval gate and its approvals (admin).",
  description:
    "Removes the gate and every approval recorded for it. Jobs already held on it stay held " +
    "until their run is cancelled; new runs no longer treat the name as a gate. Audited. Not an " +
    "MCP tool.",
  input: z.object({ name: gateName }),
  output: z.object({ deleted: z.boolean() }),
  effect: "write",
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approval-gates/delete" },
  mcp: false,
  async handler(ctx, i) {
    requireStepUpForSession(ctx, "delete_approval_gate");
    return { deleted: await deleteGate(ctx.db, project(ctx), i.name) };
  },
});

export const approveGate = defineOp({
  name: "approve_gate",
  summary: "Approve one commit sha for an approval gate (a person, with a passkey step-up).",
  description:
    "Records that you approve exactly this `sha` for the gate, and releases the jobs of the " +
    "project's runs at that sha that wait on it. The approval is bound to the sha: a new push is " +
    "a new sha and needs a new approval. Only a person calls it: a signed-in web session with a " +
    "fresh passkey step-up for exactly this request (`step_up_required` without one), holding " +
    "the gate's `min_role` or above. A token, an agent included, is refused with " +
    "`approval_requires_human`. Audited. Not an MCP tool.",
  input: z.object({ gate: gateName, sha }),
  output: z.object({ gate: z.string(), sha: z.string(), created: z.boolean(), released: z.int() }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approval-gates/approve" },
  mcp: false,
  async handler(ctx, i) {
    const scope = await requirePerson(ctx, "approve_gate", i.gate);
    const r = await approveGateSha(ctx.db, scope, {
      gate: i.gate,
      sha: i.sha,
      by: principalLabel(ctx.principal),
    });
    return { gate: i.gate, sha: i.sha.toLowerCase(), ...r };
  },
});

export const revokeGate = defineOp({
  name: "revoke_gate",
  summary:
    "Revoke the approval of a commit sha for an approval gate (a person, with a passkey step-up).",
  description:
    "Revokes the live approval of `sha` for the gate: jobs created or rerun afterwards wait " +
    "again. A job that already started or was released keeps going. Same caller rules as " +
    "`approve_gate`. Audited. Not an MCP tool.",
  input: z.object({ gate: gateName, sha }),
  output: z.object({ gate: z.string(), sha: z.string(), revoked: z.int() }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approval-gates/revoke" },
  mcp: false,
  async handler(ctx, i) {
    const scope = await requirePerson(ctx, "revoke_gate", i.gate);
    const revoked = await revokeGateSha(ctx.db, scope, {
      gate: i.gate,
      sha: i.sha,
      by: principalLabel(ctx.principal),
    });
    return { gate: i.gate, sha: i.sha.toLowerCase(), revoked };
  },
});
