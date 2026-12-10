// Recovers a passkey's P-256 public key from two of its own WebAuthn assertions (#1067).
//
// A passkey never exports its key after registration, and the main service's copy is untrusted
// (the lane pins keys "from your own device"). An ES256 signature (r, s) over a message with hash
// e fixes the key to two candidates, Q = r^-1 (s R - e G) for the two points R with x = r. Two
// assertions over different messages give two such pairs; only the real key is in both. The key
// is then checked by verifying BOTH assertions against it. Nothing here reads a database, the
// network or the main service, and nothing runs but BigInt and WebCrypto, so the same file runs
// in the CLI and in the browser page.

type Bytes = Uint8Array<ArrayBuffer>;

const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

type Point = { x: bigint; y: bigint } | null;

const mod = (a: bigint, m: bigint): bigint => ((a % m) + m) % m;

function pow(base: bigint, exp: bigint, m: bigint): bigint {
  let r = 1n;
  let b = mod(base, m);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
  }
  return r;
}

const inv = (a: bigint, m: bigint): bigint => pow(a, m - 2n, m);

function add(p: Point, q: Point): Point {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y, P) === 0n) return null;
    const l = mod((3n * p.x * p.x - 3n) * inv(2n * p.y, P), P);
    const x = mod(l * l - 2n * p.x, P);
    return { x, y: mod(l * (p.x - x) - p.y, P) };
  }
  const l = mod((q.y - p.y) * inv(q.x - p.x, P), P);
  const x = mod(l * l - p.x - q.x, P);
  return { x, y: mod(l * (p.x - x) - p.y, P) };
}

function mul(k: bigint, p: Point): Point {
  let r: Point = null;
  let a = p;
  for (let e = mod(k, N); e > 0n; e >>= 1n) {
    if (e & 1n) r = add(r, a);
    a = add(a, a);
  }
  return r;
}

const G: Point = { x: GX, y: GY };

export class AssertionKeyError extends Error {}

/** One assertion as `navigator.credentials.get` gives it: every field base64url. */
export type Assertion = {
  credential_id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
};

export type RecoveredKey = {
  /** SPKI DER, standard base64: the `public_key` of an approver entry. */
  publicKey: string;
  credentialId: string;
  alg: "ES256";
};

export function b64urlToBytes(text: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new AssertionKeyError("not base64url");
  const pad = "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const toBig = (b: Bytes): bigint => BigInt("0x" + (b.length ? toHex(b) : "0"));
const toHex = (b: Bytes): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function fixed(n: bigint, len: number): Bytes {
  const h = n.toString(16).padStart(len * 2, "0");
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Strict DER ECDSA-Sig-Value: SEQUENCE { INTEGER r, INTEGER s }. */
export function parseDerSignature(sig: Bytes): { r: bigint; s: bigint } {
  const bad = (): never => {
    throw new AssertionKeyError("the signature is not a DER ECDSA signature");
  };
  if (sig.length < 8 || sig[0] !== 0x30) return bad();
  let i = 2;
  if (sig[1]! & 0x80) {
    if (sig[1] !== 0x81) return bad();
    i = 3;
  }
  const bodyLen = i === 2 ? sig[1]! : sig[2]!;
  if (i + bodyLen !== sig.length) return bad();
  const int = (): bigint => {
    if (sig[i] !== 0x02) return bad();
    const len = sig[i + 1]!;
    if (len === 0 || len > 33 || i + 2 + len > sig.length) return bad();
    const v = toBig(sig.subarray(i + 2, i + 2 + len));
    i += 2 + len;
    return v;
  };
  const r = int();
  const s = int();
  if (i !== sig.length) return bad();
  if (r <= 0n || r >= N || s <= 0n || s >= N) return bad();
  return { r, s };
}

async function sha256(b: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", b));
}

/** The public keys (as "x:y" hex) an ES256 signature over `msg` can have come from: at most four. */
export async function candidateKeys(
  msg: Bytes,
  derSignature: Bytes,
): Promise<Map<string, { x: bigint; y: bigint }>> {
  const { r, s } = parseDerSignature(derSignature);
  const e = toBig(await sha256(msg)) % N;
  const rInv = inv(r, N);
  const out = new Map<string, { x: bigint; y: bigint }>();
  // x = r, or r + n when that is still below p (probability about 2^-128: kept for correctness).
  for (const x of [r, r + N]) {
    if (x >= P) continue;
    const y2 = mod(x * x * x - 3n * x + B, P);
    const y0 = pow(y2, (P + 1n) / 4n, P);
    if (mod(y0 * y0, P) !== y2) continue;
    for (const y of [y0, mod(P - y0, P)]) {
      const q = mul(rInv, add(mul(s, { x, y }), mul(mod(N - e, N), G)));
      if (q) out.set(`${q.x.toString(16)}:${q.y.toString(16)}`, q);
    }
  }
  return out;
}

const SPKI_PREFIX = Uint8Array.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200".match(/../g)!.map((h) => parseInt(h, 16)),
);

function spkiOf(q: { x: bigint; y: bigint }): Bytes {
  const out = new Uint8Array(SPKI_PREFIX.length + 65);
  out.set(SPKI_PREFIX);
  out[SPKI_PREFIX.length] = 4;
  out.set(fixed(q.x, 32), SPKI_PREFIX.length + 1);
  out.set(fixed(q.y, 32), SPKI_PREFIX.length + 33);
  return out;
}

/** The raw 64-byte (r || s) form WebCrypto verifies. */
function p1363(der: Bytes): Bytes {
  const { r, s } = parseDerSignature(der);
  const out = new Uint8Array(64);
  out.set(fixed(r, 32));
  out.set(fixed(s, 32), 32);
  return out;
}

async function message(a: Assertion): Promise<{ msg: Bytes; rpIdHash: string; challenge: string }> {
  const authData = b64urlToBytes(a.authenticator_data);
  const clientData = b64urlToBytes(a.client_data_json);
  if (authData.length < 37) throw new AssertionKeyError("authenticator_data is too short");
  let cd: { type?: unknown; challenge?: unknown };
  try {
    cd = JSON.parse(new TextDecoder().decode(clientData)) as typeof cd;
  } catch {
    throw new AssertionKeyError("client_data_json is not JSON");
  }
  if (cd.type !== "webauthn.get") throw new AssertionKeyError("client data is not a webauthn.get");
  if (typeof cd.challenge !== "string") throw new AssertionKeyError("client data has no challenge");
  const hash = await sha256(clientData);
  const msg = new Uint8Array(authData.length + 32);
  msg.set(authData);
  msg.set(hash, authData.length);
  return { msg, rpIdHash: toHex(authData.subarray(0, 32)), challenge: cd.challenge };
}

async function verifies(spki: Bytes, msg: Bytes, derSig: Bytes): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      spki,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, p1363(derSig), msg);
  } catch {
    return false;
  }
}

/**
 * Recovers the key two assertions of one passkey share, and verifies it against both. Throws
 * AssertionKeyError when they are not two assertions of one credential over different challenges
 * for one relying party, when no single key fits both, or when a check fails. The result comes
 * from the two assertions alone.
 */
export async function recoverFromAssertions(a: Assertion, b: Assertion): Promise<RecoveredKey> {
  if (a.credential_id !== b.credential_id)
    throw new AssertionKeyError("the assertions are from different credentials");
  if (a.credential_id.length === 0) throw new AssertionKeyError("credential_id is empty");
  b64urlToBytes(a.credential_id);
  const [ma, mb] = await Promise.all([message(a), message(b)]);
  if (ma.rpIdHash !== mb.rpIdHash)
    throw new AssertionKeyError("the assertions are for different relying parties");
  if (ma.challenge === mb.challenge)
    throw new AssertionKeyError(
      "the assertions have the same challenge: use two different random challenges",
    );
  const sigA = b64urlToBytes(a.signature);
  const sigB = b64urlToBytes(b.signature);
  const ca = await candidateKeys(ma.msg, sigA);
  const cb = await candidateKeys(mb.msg, sigB);
  const common = [...ca.keys()].filter((k) => cb.has(k));
  if (common.length !== 1)
    throw new AssertionKeyError(
      common.length === 0
        ? "no key fits both assertions: they are not from one ES256 passkey"
        : "the assertions do not pin one key: use two assertions over different challenges",
    );
  const spki = spkiOf(ca.get(common[0]!)!);
  if (!(await verifies(spki, ma.msg, sigA)) || !(await verifies(spki, mb.msg, sigB)))
    throw new AssertionKeyError("the recovered key does not verify both assertions");
  let bin = "";
  for (const x of spki) bin += String.fromCharCode(x);
  return { publicKey: btoa(bin), credentialId: a.credential_id, alg: "ES256" };
}
