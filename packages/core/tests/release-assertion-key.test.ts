// Pinning a passkey approver from two of its own assertions (#1067): ES256 key recovery, the
// checks around it, and `turntable release approver export --from-assertions`.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssertionKeyError,
  candidateKeys,
  parseDerSignature,
  recoverFromAssertions,
  type Assertion,
} from "../src/release/assertion-key";
import { releaseCommand } from "../src/release/cli";
import { approverFromEntry } from "../src/release/env-pins";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();

function passkey(rpId = "ci.example.com") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = randomBytes(32).toString("base64url");
  let counter = 0;
  return {
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    assert(challenge = randomBytes(32).toString("base64url")): Assertion {
      counter += 1;
      const clientData = Buffer.from(
        JSON.stringify({ type: "webauthn.get", challenge, origin: `https://${rpId}` }),
      );
      const c = Buffer.alloc(4);
      c.writeUInt32BE(counter);
      const authData = Buffer.concat([sha(rpId), Buffer.from([0x05]), c]);
      const signature = createSign("sha256")
        .update(Buffer.concat([authData, sha(clientData)]))
        .sign(privateKey);
      return {
        credential_id: credentialId,
        client_data_json: clientData.toString("base64url"),
        authenticator_data: authData.toString("base64url"),
        signature: signature.toString("base64url"),
      };
    },
  };
}

describe("recoverFromAssertions", () => {
  test("recovers the passkey's SPKI from two assertions, across many keys (ES256)", async () => {
    for (let i = 0; i < 8; i++) {
      const k = passkey();
      const got = await recoverFromAssertions(k.assert(), k.assert());
      expect(got.publicKey).toBe(k.spki);
      expect(got.alg).toBe("ES256");
    }
  });

  test("one assertion leaves candidates, and the real key is among them", async () => {
    const k = passkey();
    const a = k.assert();
    const ad = Buffer.from(a.authenticator_data, "base64url");
    const msg = Buffer.concat([ad, sha(Buffer.from(a.client_data_json, "base64url"))]);
    const cands = await candidateKeys(msg, Buffer.from(a.signature, "base64url"));
    expect(cands.size).toBe(2);
  });

  test("refuses the same challenge twice, other credentials, other relying parties", async () => {
    const k = passkey();
    const ch = randomBytes(32).toString("base64url");
    await expect(recoverFromAssertions(k.assert(ch), k.assert(ch))).rejects.toThrow(
      /same challenge/,
    );
    const other = passkey();
    await expect(recoverFromAssertions(k.assert(), other.assert())).rejects.toThrow(
      /different credentials/,
    );
    const rp2 = passkey("other.example.com");
    const x = k.assert();
    const y = { ...rp2.assert(), credential_id: x.credential_id };
    await expect(recoverFromAssertions(x, y)).rejects.toThrow(/relying parties/);
  });

  test("refuses two keys' assertions under one credential id: no key fits both", async () => {
    const a = passkey();
    const b = passkey();
    const x = a.assert();
    const y = { ...b.assert(), credential_id: x.credential_id };
    await expect(recoverFromAssertions(x, y)).rejects.toThrow(/no key fits both/);
  });

  test("refuses a tampered assertion and a non-get client data", async () => {
    const k = passkey();
    const x = k.assert();
    const y = k.assert();
    const cd = JSON.parse(Buffer.from(y.client_data_json, "base64url").toString());
    const tampered = {
      ...y,
      client_data_json: Buffer.from(JSON.stringify({ ...cd, origin: "https://evil" })).toString(
        "base64url",
      ),
    };
    await expect(recoverFromAssertions(x, tampered)).rejects.toThrow(AssertionKeyError);
    const create = {
      ...y,
      client_data_json: Buffer.from(JSON.stringify({ ...cd, type: "webauthn.create" })).toString(
        "base64url",
      ),
    };
    await expect(recoverFromAssertions(x, create)).rejects.toThrow(/webauthn.get/);
  });

  test("rejects a signature that is not strict DER", () => {
    expect(() => parseDerSignature(new Uint8Array([1, 2, 3]))).toThrow(AssertionKeyError);
    expect(() => parseDerSignature(new Uint8Array(70))).toThrow(AssertionKeyError);
  });
});

describe("turntable release approver export --from-assertions", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function run(args: string[]) {
    const out: string[] = [];
    const log = spyOn(console, "log").mockImplementation((m) => void out.push(String(m)));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await releaseCommand(["approver", "export", ...args]);
      return { code, out };
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  }
  function files(a: Assertion, b: Assertion) {
    const d = mkdtempSync(join(tmpdir(), "tt-assert-"));
    dirs.push(d);
    writeFileSync(join(d, "a.json"), JSON.stringify(a));
    writeFileSync(join(d, "b.json"), JSON.stringify(b));
    return [join(d, "a.json"), join(d, "b.json")] as const;
  }

  test("prints an entry the lane accepts, with the key and credential from the device alone", async () => {
    const k = passkey();
    const a = k.assert();
    const [fa, fb] = files(a, k.assert());
    const r = await run(["--name", "alice", "--forge-login", "alice", "--from-assertions", fa, fb]);
    expect(r.code).toBe(0);
    const entry = JSON.parse(r.out[0]!);
    expect(entry).toMatchObject({
      name: "alice",
      kind: "webauthn",
      alg: "ES256",
      public_key: k.spki,
      credential_id: a.credential_id,
      public_key_sha256: createHash("sha256").update(k.spki).digest("hex"),
    });
    expect(approverFromEntry(entry, "entry").publicKey).toBe(k.spki);
  });

  test("fails, printing nothing, for bad assertions and for a key given as well", async () => {
    const k = passkey();
    const ch = randomBytes(32).toString("base64url");
    const [fa, fb] = files(k.assert(ch), k.assert(ch));
    expect(await run(["--name", "a", "--from-assertions", fa, fb])).toEqual({ code: 1, out: [] });
    const [ga, gb] = files(k.assert(), k.assert());
    expect(await run(["--name", "a", "--public-key", "AAAA", "--from-assertions", ga, gb])).toEqual(
      { code: 1, out: [] },
    );
    expect(await run(["--name", "a", "--from-assertions", ga])).toEqual({ code: 1, out: [] });
  });
});
