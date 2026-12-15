// Approving a run held for an untrusted author from the run page (#668). Pure, so the flow and
// the summary are tested without a browser: the passkey signer is injected.
import type { TurntableApi } from "@/api/client";
import type { ApproveResult, Run, TrustClass } from "@/api/types";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40,64}$/;

/**
 * Where the forge shows the exact commit being approved. Always the sha-bound commit link: a
 * pull request's files page shows its current head, and a held run for an older sha stays
 * approvable after a newer push, so that link could show an approver code they are not approving.
 * Null when the repo or sha does not look like one (forge text never becomes a link it does not fit).
 */
export function forgeDiffUrl(repo: string | null | undefined, sha: string | null): string | null {
  if (!repo || !REPO.test(repo) || repo.split("/").some((p) => p === "." || p === "..")) {
    return null;
  }
  if (sha === null || !SHA.test(sha.toLowerCase())) return null;
  return `https://github.com/${repo}/commit/${sha.toLowerCase()}`;
}

/** What an approved run will and will not get, by its class. Approving never raises the class. */
export function trustSummary(klass: TrustClass | null | undefined): {
  gets: string[];
  never: string[];
} {
  if (klass === "release" || klass === "protected")
    return {
      gets: ["Runs this exact commit and workflow with its class's access."],
      never: ["Any change to the commit or the workflow: that needs a new approval."],
    };
  return {
    gets: ["Runs this exact commit and workflow in a sandbox, under the untrusted network policy."],
    never: [
      "No secrets.",
      "No write token.",
      "No higher trust class: approving does not raise it.",
    ],
  };
}

export type PasskeySigner = (o: { challenge: string; rpId: string; passkeyId: string }) => Promise<{
  credential_id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
}>;

/**
 * Approves a held run. A web session confirms with the person's passkey: a step-up issued for
 * exactly this run, head sha and workflow hash, signed, then sent beside the approval. A token
 * (a person's, on a host without sign-in) approves as before; the server applies the project's
 * policy either way.
 */
export async function approveHeldRun(
  api: Pick<TurntableApi, "approveRun" | "stepUpChallenge">,
  args: { runId: string; headSha: string; workflowHash: string; session: boolean },
  sign: PasskeySigner,
): Promise<ApproveResult> {
  const call = { runId: args.runId, headSha: args.headSha, workflowHash: args.workflowHash };
  if (!args.session) return api.approveRun(call);
  const c = await api.stepUpChallenge({
    action: "approve_run",
    input: { run_id: args.runId, head_sha: args.headSha, workflow_hash: args.workflowHash },
  });
  const key = c.passkeys[0];
  if (!key) throw new Error("No passkey of yours is enrolled in this org to approve with.");
  const sig = await sign({ challenge: c.challenge, rpId: c.rpId, passkeyId: key.passkeyId });
  return api.approveRun({
    ...call,
    stepUp: {
      id: c.id,
      approver: key.approver,
      signature: {
        credential_id: sig.credential_id,
        client_data_json: sig.client_data_json,
        authenticator_data: sig.authenticator_data,
        signature: sig.signature,
      },
    },
  });
}

/** The fields of a run the held-run summary reads. */
export type HeldRunFacts = Pick<Run, "actor" | "sha" | "prNumber" | "trustClass" | "trust">;

/**
 * Why the approve button is off, or "" when it is on. It waits for `whoami`: a click before the
 * caller is known would send no step-up and the server would refuse it with a confusing error.
 */
export function approveDisabledReason(o: {
  allowed: boolean;
  reason: string;
  bindable: boolean;
  whoamiLoaded: boolean;
}): string {
  if (!o.allowed) return o.reason;
  if (!o.bindable) return "This run has no recorded sha or workflow hash to approve.";
  if (!o.whoamiLoaded) return "Checking who you are.";
  return "";
}
