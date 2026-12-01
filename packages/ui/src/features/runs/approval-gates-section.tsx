// A project's approval gates (#816): a job whose `environment:` names a gate waits until a person
// approves the run's exact commit sha. Admins define gates; people with the gate's role approve
// or revoke a sha, each with a passkey confirmation for exactly that request.
import { useState } from "react";
import { getBackend } from "@/api";
import type { ApprovalGate, GateApprovalRow } from "@/api/client";
import type { StepUpProof } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { meetsRole, type Role } from "@/lib/roles";
import { useAsync } from "@/lib/use-async";
import { signWithPasskey } from "@/lib/webauthn";

const SHA = /^[0-9a-fA-F]{40,64}$/;

export function ApprovalGatesPanel({
  gates,
  approvals,
  canDefine,
  role,
  busy,
  error,
  onDefine,
  onDelete,
  onApprove,
}: {
  gates: ApprovalGate[];
  approvals: GateApprovalRow[];
  canDefine: boolean;
  role: Role | null;
  busy: boolean;
  error: string | null;
  onDefine: (g: Pick<ApprovalGate, "name" | "onUnapproved" | "minRole">) => void;
  onDelete: (name: string) => void;
  onApprove: (gate: string, sha: string, revoke: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"wait" | "fail">("wait");
  const [minRole, setMinRole] = useState<ApprovalGate["minRole"]>("admin");
  const [sha, setSha] = useState<Record<string, string>>({});
  return (
    <section data-section="approval-gates" className="mt-8">
      <h2 className="text-base font-semibold tracking-tight">Approval gates</h2>
      <p className="mt-1 text-[13px] text-dim">
        A job whose <span className="font-mono">environment:</span> names a gate waits until a
        person approves the exact commit sha. A new push needs a new approval.
      </p>
      {gates.length === 0 ? <p className="mt-2 text-[13px] text-dim">No gates defined.</p> : null}
      {gates.map((g) => {
        const mine = approvals.filter((a) => a.gate === g.name).slice(0, 5);
        const can = role !== null && meetsRole(role, g.minRole);
        const value = sha[g.name] ?? "";
        return (
          <div key={g.name} data-gate={g.name} className="mt-3 rounded border border-line p-3">
            <div className="text-sm">
              <span className="font-mono">{g.name}</span>:{" "}
              {g.onUnapproved === "wait" ? "waits" : "fails"} until approved; approve as {g.minRole}{" "}
              or above
              {canDefine ? (
                <Button
                  size="sm"
                  variant="secondary"
                  className="ml-3"
                  disabled={busy}
                  onClick={() => onDelete(g.name)}
                >
                  Delete
                </Button>
              ) : null}
            </div>
            {mine.length > 0 ? (
              <ul className="mt-2 text-[13px] text-dim">
                {mine.map((a) => (
                  <li key={`${a.sha}-${a.approvedAt}`} className="font-mono">
                    {a.sha.slice(0, 12)} {a.revokedAt ? "revoked" : "approved"} by {a.approvedBy}
                  </li>
                ))}
              </ul>
            ) : null}
            {can ? (
              <form
                className="mt-2 flex flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (SHA.test(value.trim())) onApprove(g.name, value.trim(), false);
                }}
              >
                <input
                  aria-label={`Commit sha for ${g.name}`}
                  className="w-80 rounded border border-line bg-transparent px-2 py-1 font-mono text-[13px]"
                  placeholder="full commit sha"
                  value={value}
                  onChange={(e) => setSha({ ...sha, [g.name]: e.target.value })}
                />
                <Button type="submit" size="sm" variant="secondary" disabled={busy}>
                  Approve
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => SHA.test(value.trim()) && onApprove(g.name, value.trim(), true)}
                >
                  Revoke
                </Button>
              </form>
            ) : null}
          </div>
        );
      })}
      {canDefine ? (
        <form
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() !== "") onDefine({ name: name.trim(), onUnapproved: mode, minRole });
          }}
        >
          <input
            aria-label="New gate name"
            className="rounded border border-line bg-transparent px-2 py-1 font-mono text-[13px]"
            placeholder="migration-approval"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select
            aria-label="When unapproved"
            className="rounded border border-line bg-transparent px-2 py-1"
            value={mode}
            onChange={(e) => setMode(e.target.value as "wait" | "fail")}
          >
            <option value="wait">wait</option>
            <option value="fail">fail</option>
          </select>
          <select
            aria-label="Approve as"
            className="rounded border border-line bg-transparent px-2 py-1"
            value={minRole}
            onChange={(e) => setMinRole(e.target.value as ApprovalGate["minRole"])}
          >
            <option value="member">member</option>
            <option value="admin">admin</option>
            <option value="owner">owner</option>
          </select>
          <Button type="submit" size="sm" variant="secondary" disabled={busy}>
            Add gate
          </Button>
        </form>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ApprovalGatesSection({ project, role }: { project: string; role: Role | null }) {
  const { api } = getBackend();
  const [tick, setTick] = useState(0);
  const state = useAsync(() => api.listApprovalGates({ project }), [api, project, tick]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (state.data === null) return state.error ? null : <Skeleton className="mt-8 h-16" />;
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the approval gate");
    } finally {
      setBusy(false);
    }
  };
  // Always a passkey confirmation for exactly this request: it changes who may release code.
  const confirm = async (
    action: "approve_gate" | "revoke_gate" | "set_approval_gate" | "delete_approval_gate",
    input: Record<string, unknown>,
  ): Promise<StepUpProof> => {
    const c = await api.stepUpChallenge({ action, input: { project, ...input } });
    const key = c.passkeys[0];
    if (!key) throw new Error("No passkey of yours is enrolled to confirm this.");
    const sig = await signWithPasskey({
      challenge: c.challenge,
      rpId: c.rpId,
      passkeyId: key.passkeyId,
    });
    return {
      id: c.id,
      approver: key.approver,
      signature: {
        credential_id: sig.credential_id,
        client_data_json: sig.client_data_json,
        authenticator_data: sig.authenticator_data,
        signature: sig.signature,
      },
    };
  };
  const approve = (gate: string, sha: string, revoke: boolean) =>
    run(async () => {
      const stepUp = await confirm(revoke ? "revoke_gate" : "approve_gate", { gate, sha });
      await api.approveGate({ project, gate, sha, revoke, stepUp });
    });
  return (
    <ApprovalGatesPanel
      gates={state.data.gates}
      approvals={state.data.approvals}
      canDefine={role !== null && meetsRole(role, "admin")}
      role={role}
      busy={busy}
      error={error}
      onDefine={(g) =>
        void run(async () => {
          const stepUp = await confirm("set_approval_gate", {
            name: g.name,
            on_unapproved: g.onUnapproved,
            min_role: g.minRole,
          });
          await api.setApprovalGate({ project, ...g, stepUp });
        })
      }
      onDelete={(name) =>
        void run(async () => {
          const stepUp = await confirm("delete_approval_gate", { name });
          await api.deleteApprovalGate({ project, name, stepUp });
        })
      }
      onApprove={(gate, sha, revoke) => void approve(gate, sha, revoke)}
    />
  );
}
