// The project's pull request approval label (#684): a GitHub label that releases an untrusted PR
// run waiting for approval. An org owner sets or clears it; setting it needs a passkey
// confirmation for exactly this value, clearing does not. Read-only when the environment or
// turntable.toml sets it, and then it names where.
import { useState } from "react";
import { getBackend } from "@/api";
import type { PrApprovalLabel } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { meetsRole, type Role } from "@/lib/roles";
import { useAsync } from "@/lib/use-async";
import { signWithPasskey } from "@/lib/webauthn";

/** The server's own limit: a GitHub label name. */
export const LABEL_MAX = 50;

/** Why a label cannot be saved, or null when it can. Mirrors the server, which decides. */
export function labelProblem(v: string): string | null {
  if (v.length > LABEL_MAX) return `At most ${LABEL_MAX} characters.`;
  if (v !== v.trim()) return "No spaces at the start or end.";
  if (/[\u0000-\u001f\u007f,]/.test(v)) return "No commas or control characters.";
  return null;
}

const SOURCE: Record<PrApprovalLabel["source"], string> = {
  env: "the environment",
  toml: "turntable.toml",
  db: "this page",
  default: "the default (off)",
};

export function PrApprovalLabelPanel({
  current,
  canEdit,
  busy,
  error,
  onSave,
}: {
  current: PrApprovalLabel;
  canEdit: boolean;
  busy: boolean;
  error: string | null;
  onSave: (label: string) => void;
}) {
  const [text, setText] = useState(current.label);
  const problem = labelProblem(text);
  return (
    <section data-section="pr-approval-label" className="mt-8">
      <h2 className="text-base font-semibold tracking-tight">Pull request approval label</h2>
      <p className="mt-1 text-[13px] text-dim">
        For a project in <span className="font-mono">approval</span> mode: a person with write
        access can release a waiting pull request run by adding this label, with no passkey. The run
        still gets no secrets. Current:{" "}
        <span className="font-mono">{current.label === "" ? "off" : current.label}</span>, set by{" "}
        {SOURCE[current.source]}.
      </p>
      {current.locked ? (
        <p className="mt-2 text-[13px]">
          Read-only: set by <span className="font-mono">{current.lockedBy ?? "the host"}</span>.
          Change it there.
        </p>
      ) : canEdit ? (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem) onSave(text);
          }}
        >
          <label className="text-sm">
            Label (empty turns it off)
            <input
              className="ml-2 w-64 rounded border border-line bg-transparent px-2 py-1 font-mono text-[13px]"
              value={text}
              maxLength={LABEL_MAX}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          {problem ? <p className="text-[13px] text-red-600">{problem}</p> : null}
          <div>
            <Button type="submit" size="sm" variant="secondary" disabled={busy || problem !== null}>
              {text === "" ? "Turn off" : "Save"}
            </Button>
          </div>
        </form>
      ) : (
        <p className="mt-2 text-[13px] text-dim">An org owner changes this.</p>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function PrApprovalLabelSection({ project, role }: { project: string; role: Role | null }) {
  const { api } = getBackend();
  const state = useAsync(() => api.getPrApprovalLabel({ project }), [api, project]);
  const [override, setOverride] = useState<PrApprovalLabel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (state.data === null) return state.error ? null : <Skeleton className="mt-8 h-16" />;
  const save = async (label: string) => {
    setBusy(true);
    setError(null);
    try {
      try {
        setOverride(await api.setPrApprovalLabel({ project, label }));
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes("step_up_required")) throw e;
        const c = await api.stepUpChallenge({
          action: "set_pr_approval_label",
          input: { project, label },
        });
        const key = c.passkeys[0];
        if (!key) throw new Error("No passkey of yours is enrolled to confirm this.");
        const sig = await signWithPasskey({
          challenge: c.challenge,
          rpId: c.rpId,
          passkeyId: key.passkeyId,
        });
        setOverride(
          await api.setPrApprovalLabel({
            project,
            label,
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
          }),
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the approval label");
    } finally {
      setBusy(false);
    }
  };
  return (
    <PrApprovalLabelPanel
      key={JSON.stringify(override)}
      current={override ?? state.data}
      canEdit={role !== null && meetsRole(role, "owner")}
      busy={busy}
      error={error}
      onSave={save}
    />
  );
}
