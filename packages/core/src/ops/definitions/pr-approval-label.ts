// A project's `pr_approval_label` from the web (#684), after the `approval_policy` pattern (#664).
// The registry's `set_setting` refuses the key to every org principal (it is `instanceAdminOnly`),
// so a hosted tenant had to ask the instance administrator. These ops let an org owner's signed-in
// SESSION read and change it: no org token, no agent, no MCP. Setting a label (which lets anyone
// with write access release an untrusted pull request) needs a passkey step-up bound to the exact
// input. Clearing it only turns a path off, so the session alone suffices. Env and
// `turntable.toml` locks hold. Audited in the org's audit chain, tagged with the project.
import { z } from "zod";
import { appendAudit, getOrgById, getProject } from "../../db/repos";
import { getStoredSetting, lockSettingKey, putStoredSetting } from "../../db/repos/settings";
import { prApprovalLabelSetting, settingsRegistry } from "../../settings/definitions";
import {
  createSettingsRuntime,
  resolveSetting,
  type SettingSubject,
  storeTarget,
} from "../../settings/resolve";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";
import { recordSettingChange, settingLoosening } from "../setting-audit";

const def = prApprovalLabelSetting;

const view = z.object({
  project: z.string(),
  label: z.string().describe("The effective label; empty means label approval is off."),
  source: z.enum(["env", "toml", "db", "default"]),
  locked: z.boolean(),
  locked_by: z.string().nullable().describe("For a locked value, the variable or file."),
});

async function subjectOf(ctx: OpContext): Promise<SettingSubject & { projectId: string }> {
  if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
  const org = await getOrgById(ctx.db, ctx.scope.orgId);
  if (!org) throw new OpError("not_found", "no such org");
  const project = await getProject(ctx.db, { orgId: org.id }, ctx.scope.projectId);
  if (!project) throw new OpError("not_found", "no such project");
  return { orgId: org.id, orgSlug: org.slug, projectId: project.id, projectSlug: project.slug };
}

function viewOf(
  projectId: string,
  r: {
    value: unknown;
    source: "env" | "toml" | "db" | "default";
    locked: boolean;
    origin?: string;
  },
) {
  return {
    project: projectId,
    label: typeof r.value === "string" ? r.value : "",
    source: r.source,
    locked: r.locked,
    locked_by: !r.locked ? null : r.source === "env" ? (r.origin ?? "env") : "turntable.toml",
  };
}

export const getPrApprovalLabelOp = defineOp({
  name: "get_pr_approval_label",
  summary: "A project's pull request approval label, with its source and lock.",
  description:
    "Returns the project's effective `pr_approval_label` (empty is off), the layer it comes " +
    "from (`env`, `toml`, `db`, `default`) and whether it is locked by the environment or " +
    "turntable.toml. For an org owner. Read-only. Pass the project.",
  input: z.object({}),
  output: view,
  effect: "read",
  auth: { type: "token", minRole: "owner" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "GET", path: "/pr-approval-label" },
  mcp: false,
  async handler(ctx) {
    const subject = await subjectOf(ctx);
    const rt = ctx.settings ?? createSettingsRuntime(settingsRegistry);
    return viewOf(subject.projectId, await resolveSetting(rt, ctx.db, def.key, subject));
  },
});

export const setPrApprovalLabelOp = defineOp({
  name: "set_pr_approval_label",
  summary: "Set or clear a project's pull request approval label (org owner, web session).",
  description:
    "Sets `pr_approval_label`, the GitHub label that releases an untrusted pull request run " +
    "waiting for approval, or clears it with an empty `label` (label approval off). The value " +
    "is at most 50 characters, with no surrounding spaces, commas or control characters. Only an " +
    "owner's signed-in web session may call it: an org token of any role, an agent and MCP are " +
    "refused. Setting or changing a label needs a passkey step-up bound to exactly this input " +
    "(`step_up_required` without one); clearing needs only the session. Refused when the " +
    "environment or turntable.toml sets it. Audited in the org's audit chain, tagged with the project, with " +
    "the old and new values. The instance administrator's `instance_set_setting` still works. " +
    "Pass the project.",
  input: z.object({
    label: z
      .string()
      .max(50)
      .describe("The label name (for example `ci:approved`), or an empty string for off."),
  }),
  output: view,
  effect: "write",
  auth: { type: "token", minRole: "owner" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/pr-approval-label" },
  mcp: false,
  async handler(ctx, i) {
    if (ctx.principal.kind !== "session") {
      throw new OpError(
        "forbidden",
        "pr_approval_label is changed by an org owner from a signed-in web session",
        { reason: "pr_approval_label_needs_owner_session" },
      );
    }
    const rt = ctx.settings ?? createSettingsRuntime(settingsRegistry);
    const parsed = def.type.safeParse(i.label);
    if (!parsed.success) {
      throw new OpError(
        "invalid_input",
        `pr_approval_label: ${parsed.error.issues.map((x) => x.message).join("; ")}`,
      );
    }
    const label = parsed.data as string;
    const subject = await subjectOf(ctx);
    const orgId = subject.orgId!;
    const resolved = await ctx.db.transaction(async (tx) => {
      await lockSettingKey(tx, orgId, def.key);
      const before = await resolveSetting(rt, tx, def.key, subject);
      if (before.locked) {
        throw new OpError(
          "conflict",
          `pr_approval_label is locked: it is set by ${
            before.source === "env" ? `the environment (${before.origin})` : "turntable.toml"
          }; change it there`,
        );
      }
      const loosened = settingLoosening(def, before.value, label);
      if (loosened.length > 0 && ctx.stepUp?.action !== "set_pr_approval_label") {
        throw new OpError(
          "forbidden",
          "setting pr_approval_label needs a fresh passkey step-up (step_up_required): call session_step_up_challenge",
          { reason: "step_up_required" },
        );
      }
      const store = storeTarget(def, subject);
      const stored = await getStoredSetting(tx, store, def.key);
      const written = await putStoredSetting(
        tx,
        store,
        def.key,
        label,
        ctx.principal.id,
        ctx.now(),
        { raw: stored?.raw },
      );
      if (!written)
        throw new OpError("conflict", "pr_approval_label was changed by someone else; try again");
      const after = await resolveSetting(rt, tx, def.key, subject);
      await recordSettingChange(tx, {
        def,
        orgId,
        chains: [ctx.scope],
        principalKind: ctx.principal.kind,
        principalId: ctx.principal.id,
        from: before.value,
        to: after.value,
        source: after.source,
      });
      if (loosened.length > 0) {
        await appendAudit(tx, ctx.scope, {
          principalKind: ctx.principal.kind,
          principalId: ctx.principal.id,
          op: "pr_approval_label.set",
          effect: "write",
          outcome: "ok",
          input: { project: subject.projectId, loosened, step_up: true },
        });
      }
      return after;
    });
    return viewOf(subject.projectId, resolved);
  },
});
