// Pinning a passkey approver for a shell-less release lane (#1067). A passkey never exports its
// key, so the page asks the passkey for two assertions over random challenges and recovers the key
// from them, in this browser. Nothing is sent to the server, and the key never comes from it.
import { recoverFromAssertions, type Assertion } from "@turntable/core/assertion-key";
import { b64urlEncode, CeremonyError, type CredentialsLike } from "@/lib/webauthn";
import { b64urlDecode } from "@/lib/webauthn";

export type PinResult = {
  /** The entry for TURNTABLE_RELEASE_APPROVERS. */
  entry: Record<string, string>;
  /** The two assertions, for `turntable release approver export --from-assertions`. */
  assertions: [Assertion, Assertion];
};

async function assertOnce(
  o: { rpId: string; credentialId: string },
  credentials: CredentialsLike,
): Promise<Assertion> {
  let cred: Credential | null;
  try {
    cred = await credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32))),
        rpId: o.rpId,
        allowCredentials: [{ type: "public-key", id: b64urlDecode(o.credentialId) }],
        userVerification: "required",
        timeout: 120_000,
      },
    });
  } catch {
    throw new CeremonyError("The request was cancelled, timed out or the key was not found.");
  }
  const pk = cred as PublicKeyCredential | null;
  const res = pk?.response as AuthenticatorAssertionResponse | undefined;
  if (!pk || !res || !("signature" in res)) throw new CeremonyError("No signature was returned.");
  return {
    credential_id: b64urlEncode(pk.rawId),
    client_data_json: b64urlEncode(res.clientDataJSON),
    authenticator_data: b64urlEncode(res.authenticatorData),
    signature: b64urlEncode(res.signature),
  };
}

/** Two assertions of the passkey, the key recovered from them and checked against both. */
export async function pinFromPasskey(
  o: { rpId: string; credentialId: string; name: string; forgeLogin?: string },
  credentials: CredentialsLike = navigator.credentials,
): Promise<PinResult> {
  const a = await assertOnce(o, credentials);
  const b = await assertOnce(o, credentials);
  const key = await recoverFromAssertions(a, b);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key.publicKey)),
  );
  return {
    assertions: [a, b],
    entry: {
      name: o.name,
      kind: "webauthn",
      alg: "ES256",
      public_key: key.publicKey,
      public_key_sha256: [...digest].map((x) => x.toString(16).padStart(2, "0")).join(""),
      credential_id: key.credentialId,
      ...(o.forgeLogin ? { forge_login: o.forgeLogin } : {}),
    },
  };
}
