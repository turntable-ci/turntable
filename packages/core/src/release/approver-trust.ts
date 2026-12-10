// The release lane's own approver trust (#352). The main database holds approver keys and the
// approval policy, and the main role can write both, so a lane that verified against them would
// sign whatever a leaked main credential enrolled and approved. The lane instead checks an
// approval against the keys and the policy pinned in its own file (attest.ts), set only through
// its config channel or its own CLI. The database's `approvers` rows are a display copy at most.
// With nothing pinned, no approval counts (fail closed), and the policy defaults to the built-in
// strict one: two distinct people, the author excluded, for every environment; with several pinned,
// the strictest pinned entry applies whatever environment name the project row says.
import type { ApprovalTrust } from "../approvals/verifier";
import type { ApprovalPolicyMap, EnvPolicyEntry } from "../approvals/policy-setting";
import type { KeyPolicy } from "../approvals/key-policy";
import { toPolicy, type EnvPolicy } from "../db/repos";
import type { AttestationStore, PinnedApprover } from "./attest";
import type { EnvPins } from "./env-pins";

/** The pins that apply to one org: the unscoped ones, then that org's own (its own policy wins). */
export function envPinsForOrg(
  envPins: Pick<EnvPins, "approvers" | "orgApprovers" | "policy" | "orgPolicies"> | undefined,
  orgIds: ReadonlyMap<string, string> | undefined,
  orgId: string,
): { approvers: PinnedApprover[]; policy: EnvPins["policy"] } {
  let approvers = [...(envPins?.approvers ?? [])];
  let policy = envPins?.policy;
  for (const [slug, id] of orgIds ?? []) {
    if (id !== orgId) continue;
    const scoped = envPins?.orgApprovers[slug];
    if (scoped)
      approvers = [...approvers.filter((a) => !scoped.some((s) => s.id === a.id)), ...scoped];
    policy = envPins?.orgPolicies[slug] ?? policy;
  }
  return { approvers, policy };
}

/**
 * `envPins` are the operator's variables on this service (env-pins.ts). They are authoritative:
 * an environment key wins over a file pin of the same id (the file's revoke still denies it), and
 * an environment policy replaces the file's. Unscoped ones apply to every org; scoped ones (by org
 * slug, resolved to `orgIds` at boot) apply to that org only, so a key pinned for one org is
 * unknown to every other.
 */
export function pinnedApprovalTrust(
  attest: AttestationStore,
  envPins?: Pick<EnvPins, "approvers" | "orgApprovers" | "policy" | "orgPolicies">,
  orgIds?: ReadonlyMap<string, string>,
): ApprovalTrust {
  return {
    keys: (orgId) => {
      const fromEnv = new Map(
        envPinsForOrg(envPins, orgIds, orgId).approvers.map((a) => [a.id, a]),
      );
      return {
        async lookup(id) {
          const filed = attest.pinnedApprover(orgId, id);
          const env = fromEnv.get(id);
          if (env) return { ...env, signCount: 0, revoked: filed?.revoked === true };
          if (!filed) return undefined;
          return { ...filed, signCount: 0 };
        },
      };
    },
    envPolicy: (orgId, environment) => {
      const envPolicy = envPinsForOrg(envPins, orgIds, orgId).policy;
      // The one way to zero approvals: this org's own entry in the lane's environment (#1070). It
      // is exact for the org, whatever environment name the project row carries.
      if (envPolicy?.auto === true) {
        return {
          environment,
          required: 0,
          allowAuthorApproval: true,
          keyPolicy: "any",
          source: "configured",
          gated: true,
          locked: true,
          auto: { source: "lane_env" },
        };
      }
      return laneEnvPolicy(
        environment,
        envPolicy
          ? { [environment]: envPolicy.entry }
          : (attest.pinnedPolicy(orgId)?.environments ?? {}),
      );
    },
    keyPolicy: (orgId): KeyPolicy => {
      const envPolicy = envPinsForOrg(envPins, orgIds, orgId).policy;
      if (envPolicy) return { ...envPolicy.keyPolicy };
      const p = attest.pinnedPolicy(orgId)?.keyPolicy;
      return p
        ? { mode: p.mode, presets: p.presets, aaguids: p.aaguids }
        : { mode: "any", presets: [], aaguids: [] };
    },
  };
}

/**
 * The policy for an environment, failing closed. The environment name comes from the project row,
 * which the main role can write, so the name must not pick a weaker pin: the lane applies the
 * strictest pinned entry whatever the name says (most approvals, author excluded unless every
 * entry allows it, hardware if any entry asks for it). A name with no pin of its own is floored at
 * the gated default of two people with the author excluded.
 */
function laneEnvPolicy(environment: string, pinned: ApprovalPolicyMap): EnvPolicy {
  const entries = Object.values(pinned);
  if (entries.length === 1 && pinned[environment]) {
    return toPolicy(environment, pinned, true, "strict");
  }
  const named = pinned[environment] !== undefined;
  const strictest: EnvPolicyEntry = {
    required: Math.max(named ? 1 : 2, ...entries.map((e) => e.required)),
    allow_author_approval: named && entries.every((e) => e.allow_author_approval),
    key_policy: entries.some((e) => e.key_policy === "hardware") ? "hardware" : "any",
  };
  return toPolicy(environment, { [environment]: strictest }, true, "strict");
}
