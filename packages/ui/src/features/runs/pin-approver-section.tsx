import { KeyRound } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { pinFromPasskey, type PinResult } from "@/lib/pin-assertions";
import { webauthnAvailable } from "@/lib/webauthn";

/**
 * Pins a passkey approver on a release lane that has no shell (hosted). The key is recovered from
 * two assertions made here, on this device; the server's own copy is never read.
 */
export function PinApproverSection(props: {
  passkeys: { id: string; person: string; forgeLogin: string | null; passkeyId: string | null }[];
}) {
  const [who, setWho] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [out, setOut] = useState<PinResult | null>(null);
  const pick = props.passkeys.find((p) => p.id === who && p.passkeyId !== null);

  const run = async () => {
    if (!pick?.passkeyId) return;
    setBusy(true);
    setErr(null);
    setOut(null);
    try {
      setOut(
        await pinFromPasskey({
          rpId: window.location.hostname,
          credentialId: pick.passkeyId,
          name: pick.id,
          ...(pick.forgeLogin ? { forgeLogin: pick.forgeLogin } : {}),
        }),
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not recover the key.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="pin-h" className="mt-6">
      <h2 id="pin-h" className="mb-2 text-sm font-semibold">
        Pin an approver on the release lane
      </h2>
      <div className="space-y-3 rounded-xl border border-line p-4">
        <p className="text-sm text-dim">
          A release lane without a shell cannot pin a key itself, and a passkey never exports its
          key. Touch the passkey twice: the key is recovered from its two signatures in this browser
          and checked against both. Paste the result into <code>TURNTABLE_RELEASE_APPROVERS</code>{" "}
          on the release service.
        </p>
        <label htmlFor="pin-who" className="text-sm font-medium">
          Passkey
        </label>
        <select
          id="pin-who"
          value={who}
          onChange={(e) => setWho(e.target.value)}
          className="block h-9 w-full rounded-md border border-line bg-transparent px-2 text-sm"
        >
          <option value="">Choose…</option>
          {props.passkeys
            .filter((p) => p.passkeyId !== null)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.person}
              </option>
            ))}
        </select>
        <Button
          type="button"
          disabled={busy || !pick || !webauthnAvailable()}
          onClick={() => void run()}
        >
          <KeyRound />
          Recover the key from two assertions
        </Button>
        {err ? (
          <p role="alert" className="text-sm text-st-failure">
            {err}
          </p>
        ) : null}
        {out ? (
          <div className="space-y-2">
            <p className="text-sm">Verified against both assertions. The entry:</p>
            <Input readOnly aria-label="Approver entry" value={JSON.stringify(out.entry)} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
