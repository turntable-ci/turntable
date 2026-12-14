import { describe, expect, test } from "bun:test";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { pinFromPasskey } from "../src/lib/pin-assertions";
import { b64urlDecode } from "../src/lib/webauthn";

/** A software passkey behind the `credentials.get` interface, signing whatever challenge it gets. */
function fakeCredentials(rpId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const rawId = randomBytes(32);
  const challenges: string[] = [];
  const creds = {
    create: async () => null,
    get: async (o: { publicKey?: { challenge: BufferSource } }) => {
      const ch = Buffer.from(o.publicKey!.challenge as Uint8Array).toString("base64url");
      challenges.push(ch);
      const cd = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: rpId }));
      const authData = Buffer.concat([
        createHash("sha256").update(rpId).digest(),
        Buffer.from([5]),
        Buffer.alloc(4),
      ]);
      const sig = createSign("sha256")
        .update(Buffer.concat([authData, createHash("sha256").update(cd).digest()]))
        .sign(privateKey);
      return {
        rawId: rawId.buffer.slice(rawId.byteOffset, rawId.byteOffset + rawId.length),
        response: {
          clientDataJSON: new Uint8Array(cd).buffer,
          authenticatorData: new Uint8Array(authData).buffer,
          signature: new Uint8Array(sig).buffer,
        },
      };
    },
  };
  return {
    creds: creds as unknown as CredentialsContainer,
    credentialId: rawId.toString("base64url"),
    challenges,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

describe("pinning a passkey from two assertions in the browser", () => {
  test("asks twice over different random challenges and recovers the device's key", async () => {
    const k = fakeCredentials("ci.example.com");
    const r = await pinFromPasskey(
      { rpId: "ci.example.com", credentialId: k.credentialId, name: "alice", forgeLogin: "alice" },
      k.creds,
    );
    expect(k.challenges).toHaveLength(2);
    expect(k.challenges[0]).not.toBe(k.challenges[1]);
    expect(b64urlDecode(k.challenges[0]!)).toHaveLength(32);
    expect(r.entry).toMatchObject({
      name: "alice",
      kind: "webauthn",
      alg: "ES256",
      public_key: k.spki,
      credential_id: k.credentialId,
      forge_login: "alice",
      public_key_sha256: createHash("sha256").update(k.spki).digest("hex"),
    });
    expect(r.assertions).toHaveLength(2);
  });

  test("a cancelled ceremony is an error, not a key", async () => {
    const creds = {
      create: async () => null,
      get: async () => {
        throw new Error("no");
      },
    } as unknown as CredentialsContainer;
    await expect(
      pinFromPasskey({ rpId: "x", credentialId: "AAAA", name: "a" }, creds),
    ).rejects.toThrow(/cancelled/);
  });
});
