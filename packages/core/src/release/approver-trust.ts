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

export function pinnedApprovalTrust(attest: AttestationStore): ApprovalTrust {
  return {
    keys: (orgId) => ({
      async lookup(id) {
        const a = attest.pinnedApprover(orgId, id);
        if (!a) return undefined;
        return { ...a, signCount: 0 };
      },
    }),
    envPolicy: (orgId, environment) =>
      toPolicy(environment, attest.pinnedPolicy(orgId)?.environments ?? {}, true, "strict"),
    keyPolicy: (orgId): KeyPolicy => {
      const p = attest.pinnedPolicy(orgId)?.keyPolicy;
      return p
        ? { mode: p.mode, presets: p.presets, aaguids: p.aaguids }
        : { mode: "any", presets: [], aaguids: [] };
    },
  };
}
