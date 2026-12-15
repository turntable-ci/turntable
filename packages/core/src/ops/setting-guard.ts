// The refusals every path that changes a setting shares (#321): `set_setting`, and the ops and
// CLI commands that alias a setting (`set_project_settings`, `turntable policy set`). One place,
// so an alias can never be looser than the registry's own op.
import type { Db } from "../db";
import { allProjectRefs, getKeyPolicy, getOrgById, getProject, listApprovers } from "../db/repos";
import { notCountingReason } from "../approvals/identity";
import { keyPolicyViolation } from "../approvals/key-policy";
import type { ChecksMode } from "../db/repos";
import type { UntrustedRunApproval } from "../db/schema";
import {
  type CancelProtected,
  type ResultCacheMode,
  type ReleaseApprovalLevel,
  type ResultCacheUplift,
  type RunDispatchAgents,
  settingsRegistry,
  orgProviderSetting,
  projectProviderSetting,
  untrustedRunApprovalSetting,
} from "../settings/definitions";
import { loosens, type SettingDef } from "../settings/define";
import { type Resolved, resolveSetting, type SettingSubject } from "../settings/resolve";
import { createSettingsRuntime, type SettingsRuntime } from "../settings/resolve";
import { ambientSettings } from "../settings/ambient";
import { providerForOrg } from "../scheduler/provider-registry";
import { OpError } from "./errors";
import type { Principal } from "./principal";
import { roleSatisfies } from "./roles";

export type SettingCaller = {
  /** Absent for a person at the host (the CLI), who is the operator. */
  principal?: Principal | undefined;
  viaMcp?: boolean | undefined;
  /** A web session's fresh passkey step-up, verified by the dispatcher for exactly this input. */
  stepUpVerified?: boolean | undefined;
};

/**
 * Checks a change and returns the value to store (undefined for an unset) with the effective
 * value before. Refusals, most specific reason first, on every transport: a lock (a TOML value on
 * a setting MCP may not edit is still a lock), then who, then MCP, then the value. The subject
 * comes from the caller's own org, never from input.
 */
export async function guardSettingChange(
  rt: SettingsRuntime,
  db: Db,
  def: SettingDef,
  subject: SettingSubject,
  caller: SettingCaller,
  i: { value?: unknown; unset?: boolean | undefined },
): Promise<{ before: Resolved; next: unknown }> {
  if (def.bootOnly) {
    throw new OpError(
      "conflict",
      `${def.key} is read once at boot: set it in the environment or turntable.toml and restart`,
    );
  }
  const before = await resolveSetting(rt, db, def.key, subject);
  if (before.locked) {
    throw new OpError(
      "conflict",
      `${def.key} is locked: it is set by ${
        before.source === "env" ? `the environment (${before.origin})` : "turntable.toml"
      }; change it there`,
    );
  }
  const p = caller.principal;
  // An org principal on a setting with a strictness order may still tighten it: the value check
  // below refuses loosening, after the role and MCP refusals.
  const oneWay =
    (def.instanceAdminOnly === true && def.strictness !== undefined) ||
    def.trust === "tighten_only";
  if (p?.kind === "account")
    throw new OpError("forbidden", "an account session cannot change settings");
  if (p && p.kind !== "instance") {
    if (def.instanceAdminOnly && !def.strictness) {
      throw new OpError("forbidden", `only the instance administrator can change ${def.key}`);
    }
    if (def.scope !== "instance" && !roleSatisfies(p.role, def.role as never)) {
      throw new OpError("forbidden", `changing ${def.key} requires role ${def.role}`);
    }
  }
  if (caller.viaMcp && !def.mcpEditable) {
    throw new OpError(
      "forbidden",
      `${def.key} cannot be changed over MCP: ${def.mcpReason ?? "a human changes it"}`,
    );
  }
  const unset = i.unset === true;
  if (unset === (i.value !== undefined)) {
    throw new OpError("invalid_input", "give either a value to set or unset: true, not both");
  }
  if (unset) {
    if (oneWay && p) refuseLoosening(def, before, def.default, caller);
    return { before, next: undefined };
  }
  const parsed = def.type.safeParse(i.value);
  if (!parsed.success) {
    throw new OpError(
      "invalid_input",
      `${def.key}: ${parsed.error.issues.map((x) => x.message).join("; ")}`,
    );
  }
  const orgSlug =
    subject.orgSlug ?? (subject.orgId ? (await getOrgById(db, subject.orgId))?.slug : undefined);
  const refused = def.refuse?.(parsed.data, orgSlug !== undefined ? { orgSlug } : {});
  if (refused) throw new OpError("invalid_input", refused);
  if (def.ceiling && typeof parsed.data === "number") {
    const max = (await resolveSetting(rt, db, def.ceiling, {})).value as number;
    if (parsed.data > max)
      throw new OpError(
        "invalid_input",
        `${def.key} is at most ${max}: that is the instance ceiling (${def.ceiling}), which only the instance administrator raises`,
      );
  }
  if (oneWay && p) refuseLoosening(def, before, parsed.data, caller);
  if (
    (def.key === orgProviderSetting.key || def.key === projectProviderSetting.key) &&
    typeof parsed.data === "string" &&
    parsed.data !== ""
  ) {
    // Only a provider the org can use may be chosen (#907): its own, or an instance row open to it.
    const org = subject.orgId ? await getOrgById(db, subject.orgId) : undefined;
    const use = org ? await providerForOrg(db, org, parsed.data) : undefined;
    if (!use?.ok) {
      throw new OpError(
        "invalid_input",
        `${def.key}: provider ${parsed.data} is not available to this org`,
      );
    }
  }
  if (def.key === untrustedRunApprovalSetting.key && parsed.data === "human") {
    await requireApprover(db, subject.orgId);
  }
  return { before, next: parsed.data };
}

/**
 * Whether an org has an active approver that counts: not revoked, tied to a forge login, and its
 * key satisfying the org key policy. `human` approval can only be satisfied by such a key.
 */
export async function hasQualifyingApprover(db: Db, orgId: string): Promise<boolean> {
  const policy = await getKeyPolicy(db, orgId);
  const active = await listApprovers(db, orgId);
  return active.some(
    (a) => notCountingReason(a) === null && keyPolicyViolation(policy, a) === null,
  );
}

/** Message of the refusal; fixed, so it names no key, person or org. */
export const HUMAN_REQUIRES_APPROVER =
  "human_requires_approver: untrusted_run_approval=human needs the org to have an active approver " +
  "whose key satisfies the org key policy; enrol one first (turntable approvals bootstrap)";

async function requireApprover(db: Db, orgId: string | undefined): Promise<void> {
  if (orgId && (await hasQualifyingApprover(db, orgId))) return;
  throw new OpError("conflict", HUMAN_REQUIRES_APPROVER, { reason: "human_requires_approver" });
}

/**
 * Refuses a value less strict than the effective one. `before` is read in the caller's write
 * transaction. A current value the order does not list ranks as the strictest, so it fails closed.
 * Who may loosen a trust setting: the instance administrator never (the org's owner does), an org
 * session only with a verified step-up, an org token never.
 */
function refuseLoosening(
  def: SettingDef,
  before: Resolved,
  next: unknown,
  caller: SettingCaller,
): void {
  const order = def.strictness;
  const rank = (v: unknown): number => {
    const i = order!.indexOf(v as string);
    return i < 0 ? order!.length : i;
  };
  const loose = order ? rank(next) < rank(before.value) : loosens(def, before.value, next);
  if (!loose) return;
  const p = caller.principal!;
  if (p.kind === "instance") {
    if (def.trust !== "tighten_only") return;
    throw new OpError("forbidden", `only the org's owner can loosen ${def.key}`, {
      reason: "trust_loosening_needs_owner",
    });
  }
  if (p.kind === "session" && def.trust === "tighten_only") {
    if (caller.stepUpVerified) return;
    throw new OpError(
      "forbidden",
      `loosening ${def.key} needs a fresh passkey step-up (step_up_required): call session_step_up_challenge`,
      { reason: "step_up_required" },
    );
  }
  if (def.trust === "tighten_only") {
    throw new OpError(
      "forbidden",
      `only the org's owner can loosen ${def.key}, from a signed-in session with a passkey step-up`,
      { reason: "trust_loosening_needs_owner" },
    );
  }
  throw new OpError(
    "forbidden",
    `only the instance administrator can loosen ${def.key} (current: ${String(before.value)})`,
  );
}

/** The slugs a project's `turntable.toml` section is keyed by, from its ids. */
export async function projectSubject(
  db: Db,
  orgId: string,
  projectId: string,
): Promise<SettingSubject> {
  const org = await getOrgById(db, orgId);
  const project = await getProject(db, { orgId }, projectId);
  return {
    orgId,
    projectId,
    ...(org ? { orgSlug: org.slug } : {}),
    ...(project ? { projectSlug: project.slug } : {}),
  };
}

/**
 * The effective `untrusted_run_approval` of one project: environment, `turntable.toml`, the
 * stored value, then the default. A value that is not a known policy reads as `human` (fail
 * closed), though the resolver already refuses to use one.
 */
export async function effectiveApproval(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<UntrustedRunApproval> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "untrusted_run_approval",
    await projectSubject(db, orgId, projectId),
  );
  return r.value as UntrustedRunApproval;
}

/**
 * The effective `pr_approval_label` of one project, or "" when it is off. Read through the
 * process's ambient runtime by the poller, which has no op context. A value that is not a valid
 * label reads as off (fail closed): the resolver already refuses to use one.
 */
export async function effectivePrApprovalLabel(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<string> {
  const r = await resolveSetting(
    rt ?? ambientSettings(),
    db,
    "pr_approval_label",
    await projectSubject(db, orgId, projectId),
  );
  return typeof r.value === "string" ? r.value : "";
}

/** Whether `on: schedule` workflows run for a project (`schedules`, default on; fail closed). */
export async function effectiveSchedulesOn(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<boolean> {
  const r = await resolveSetting(
    rt ?? ambientSettings(),
    db,
    "schedules",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === "on";
}

/**
 * The effective `checks_mode` of one project: environment, `turntable.toml`, then the project's
 * `checks_mode` column (see db/repos/settings.ts), then `off`. Without a lock layer this is
 * exactly the column, so a project's mode is what it has always been. An unknown value reads as
 * `off` (nothing is posted), never as a mode that posts.
 */
export async function effectiveChecksMode(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<ChecksMode> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "checks_mode",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === "shadow" || r.value === "live" ? r.value : "off";
}

/** Whether a project lets a trusted pull request job keep `security_events: write` (default off). */
export async function effectivePrCodeScanningUpload(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<boolean> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "pr_code_scanning_upload",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === true;
}

/** Whether a project keeps one summary comment per pull request (`pr_summary_comment`, #735; default off). */
export async function effectivePrSummaryComment(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<boolean> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "pr_summary_comment",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === true;
}

/** Whether a project posts `skipped` checks for path-filtered workflows (#729; default off). */
export async function effectiveChecksSkipPathFiltered(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<boolean> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "checks_skip_path_filtered",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === true;
}

/** How many pending runs a project's concurrency group queues (`concurrency_queue_max`; 0 = off). */
export async function effectiveConcurrencyQueueMax(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<number> {
  const r = await resolveSetting(
    rt ?? ambientSettings(),
    db,
    "concurrency_queue_max",
    await projectSubject(db, orgId, projectId),
  );
  return typeof r.value === "number" && r.value > 0 ? r.value : 0;
}

/** Whether a project runs a step again after a transient failure (`step_retry`, #741; default off). */
export async function effectiveStepRetry(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<boolean> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "step_retry",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === true;
}

/**
 * The effective `run_dispatch_agents` of one project (environment, `turntable.toml`, stored value,
 * default). A value that is not a known policy reads as `none` (fail closed).
 */
export async function effectiveRunDispatchAgents(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<RunDispatchAgents> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "run_dispatch_agents",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === "any" || r.value === "unprivileged" ? r.value : "none";
}

/**
 * The effective `release_approval_level` of one project (environment, `turntable.toml`, stored
 * value, default). A value that is not a known level reads as `human` (fail closed).
 */
export async function effectiveReleaseApprovalLevel(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<ReleaseApprovalLevel> {
  const r = await resolveSetting(
    rt ?? ambientSettings(),
    db,
    "release_approval_level",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === "auto" ? "auto" : "human";
}

/**
 * The effective `cancel_protected` of one project. A value that is not a known policy reads as
 * `humans` (fail closed).
 */
export async function effectiveCancelProtected(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<CancelProtected> {
  const r = await resolveSetting(
    rt ?? createSettingsRuntime(settingsRegistry),
    db,
    "cancel_protected",
    await projectSubject(db, orgId, projectId),
  );
  return r.value === "any" || r.value === "operators" || r.value === "agents_with_reason"
    ? r.value
    : "humans";
}

/**
 * `org/project` slugs of every project whose effective `release_approval_level` is `auto` (the
 * doctor names them). Reads through the given runtime, so an environment or toml value counts.
 */
export async function listReleaseAutoProjects(
  rt: SettingsRuntime | undefined,
  db: Db,
): Promise<string[]> {
  const out: string[] = [];
  for (const p of await allProjectRefs(db)) {
    if ((await effectiveReleaseApprovalLevel(rt, db, p.orgId, p.id)) !== "auto") continue;
    const subject = await projectSubject(db, p.orgId, p.id);
    out.push(`${subject.orgSlug ?? p.orgId}/${subject.projectSlug ?? p.id}`);
  }
  return out.toSorted();
}

/**
 * How many projects resolve to `human` while their org's key policy is `any`: an ed25519 key file
 * on a machine where agents run lets an agent sign a statement, so `human` assumes `hardware`.
 */
export async function countHumanWithAnyKeyPolicy(
  rt: SettingsRuntime | undefined,
  db: Db,
): Promise<number> {
  const anyPolicy = new Map<string, boolean>();
  let n = 0;
  for (const p of await allProjectRefs(db)) {
    if ((await effectiveApproval(rt, db, p.orgId, p.id)) !== "human") continue;
    let any = anyPolicy.get(p.orgId);
    if (any === undefined) {
      any = (await getKeyPolicy(db, p.orgId)).mode === "any";
      anyPolicy.set(p.orgId, any);
    }
    if (any) n += 1;
  }
  return n;
}

/**
 * How many projects resolve to `human` while their org has no approver that counts (revoked
 * since, or the key policy tightened). A value from `turntable.toml` or the environment is not
 * refused at boot, so this is where it shows.
 */
export async function countHumanWithoutApprover(
  rt: SettingsRuntime | undefined,
  db: Db,
): Promise<number> {
  const covered = new Map<string, boolean>();
  let n = 0;
  for (const p of await allProjectRefs(db)) {
    if ((await effectiveApproval(rt, db, p.orgId, p.id)) !== "human") continue;
    let ok = covered.get(p.orgId);
    if (ok === undefined) {
      ok = await hasQualifyingApprover(db, p.orgId);
      covered.set(p.orgId, ok);
    }
    if (!ok) n += 1;
  }
  return n;
}

/** The effective result cache settings of one project. Unknown values read as the safe ones. */
export async function effectiveResultCache(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<{ mode: ResultCacheMode; uplift: ResultCacheUplift; ttlDays: number }> {
  const runtime = rt ?? createSettingsRuntime(settingsRegistry);
  const subject = await projectSubject(db, orgId, projectId);
  const [mode, uplift, ttl] = await Promise.all([
    resolveSetting(runtime, db, "result_cache", subject),
    resolveSetting(runtime, db, "result_cache_uplift", subject),
    resolveSetting(runtime, db, "result_cache_ttl_days", subject),
  ]);
  return {
    // `on` is not served yet: it reads as shadow, never as reuse.
    mode: mode.value === "shadow" || mode.value === "on" ? "shadow" : "off",
    uplift: uplift.value === "merge_group_to_push" ? "merge_group_to_push" : "off",
    ttlDays: typeof ttl.value === "number" && ttl.value >= 1 && ttl.value <= 30 ? ttl.value : 14,
  };
}

/** The effective eviction limits of one project (MiB; 0 means no limit). */
export async function effectiveResultCacheLimits(
  rt: SettingsRuntime | undefined,
  db: Db,
  orgId: string,
  projectId: string,
): Promise<{ maxMib: number; minFreeMib: number }> {
  const runtime = rt ?? createSettingsRuntime(settingsRegistry);
  const subject = await projectSubject(db, orgId, projectId);
  const [max, free] = await Promise.all([
    resolveSetting(runtime, db, "result_cache_max_mib", subject),
    resolveSetting(runtime, db, "result_cache_min_free_mib", {}),
  ]);
  const num = (v: unknown): number => (typeof v === "number" && v >= 0 ? v : 0);
  return { maxMib: num(max.value), minFreeMib: num(free.value) };
}
