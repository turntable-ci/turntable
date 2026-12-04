// The release lane's own approver trust (#352). The main database holds approver keys and the
// approval policy, and the main role can write both, so a lane that verified against them would
// sign whatever a leaked main credential enrolled and approved. The lane instead checks an
// approval against the keys and the policy pinned in its own file (attest.ts), set only through
// its config channel or its own CLI. The database's `approvers` rows are a display copy at most.
// With nothing pinned, no approval counts (fail closed), and the policy defaults to the built-in
// strict one: two distinct people, the author excluded, for the protected environments.
import type { ApprovalTrust } from "../approvals/verifier";
import type { KeyPolicy } from "../approvals/key-policy";
import { toPolicy } from "../db/repos";
import type { AttestationStore } from "./attest";
import type { EnvPins } from "./env-pins";

/**
 * `envPins` are the operator's variables on this service (env-pins.ts). They are authoritative:
 * an environment key wins over a file pin of the same id (the file's revoke still denies it), and
 * an environment policy replaces the file's. They apply to every org the lane serves.
 */
export function pinnedApprovalTrust(
  attest: AttestationStore,
  envPins?: Pick<EnvPins, "approvers" | "policy">,
): ApprovalTrust {
  const fromEnv = new Map((envPins?.approvers ?? []).map((a) => [a.id, a]));
  const envPolicy = envPins?.policy;
  return {
    keys: (orgId) => ({
      async lookup(id) {
        const filed = attest.pinnedApprover(orgId, id);
        const env = fromEnv.get(id);
        if (env) return { ...env, signCount: 0, revoked: filed?.revoked === true };
        if (!filed) return undefined;
        return { ...filed, signCount: 0 };
      },
    }),
    envPolicy: (orgId, environment) =>
      toPolicy(
        environment,
        envPolicy
          ? { [environment]: envPolicy.entry }
          : (attest.pinnedPolicy(orgId)?.environments ?? {}),
        true,
        "strict",
      ),
    keyPolicy: (orgId): KeyPolicy => {
      if (envPolicy) return { ...envPolicy.keyPolicy };
      const p = attest.pinnedPolicy(orgId)?.keyPolicy;
      return p
        ? { mode: p.mode, presets: p.presets, aaguids: p.aaguids }
        : { mode: "any", presets: [], aaguids: [] };
    },
  };
}
