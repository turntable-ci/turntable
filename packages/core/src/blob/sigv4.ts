// AWS Signature Version 4, by hand (no SDK, no dependency): just what the blob store needs, a
// query-signed ("presigned") URL for one object and one method. The primitives take the service
// name and the host so they can be checked against AWS's published vectors.
import { createHash, createHmac } from "node:crypto";

/** The longest a presigned URL may live, in seconds. Anything longer is refused, not clamped. */
export const MAX_PRESIGN_TTL_S = 600;

const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/** RFC 3986 encoding as SigV4 wants it: unreserved characters stay, everything else is %XX. */
export const uriEncode = (s: string, keepSlash = false): string =>
  [...new TextEncoder().encode(s)]
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === "/")
        ? c
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");

export const amzDate = (t: Date): string => t.toISOString().replace(/[-:]|\.\d{3}/g, "");

export type Creds = { accessKeyId: string; secretAccessKey: string };

export function signingKey(secret: string, date: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), "aws4_request");
}

export type PresignInput = Creds & {
  method: string;
  /** Host header value (with a port when not the default). */
  host: string;
  /** Absolute, already-encoded path. */
  path: string;
  region: string;
  service?: string;
  expiresIn: number;
  now: Date;
  /** Extra query parameters, signed with the rest (for example `list-type`). */
  query?: Record<string, string>;
  /** Raise the ceiling, for checking AWS's vectors (which use a day). Never set in the server. */
  maxTtl?: number;
};

/** The sorted, encoded query string. */
const canonicalQuery = (q: Record<string, string>): string =>
  Object.entries(q)
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

/** The query string (signature included) of a presigned request, signing only the host header. */
export function presignQuery(i: PresignInput): string {
  const max = i.maxTtl ?? MAX_PRESIGN_TTL_S;
  if (!Number.isInteger(i.expiresIn) || i.expiresIn < 1 || i.expiresIn > max)
    throw new RangeError(`a presigned URL must live 1 to ${max} seconds`);
  const stamp = amzDate(i.now);
  const date = stamp.slice(0, 8);
  const service = i.service ?? "s3";
  const scope = `${date}/${i.region}/${service}/aws4_request`;
  const q: Record<string, string> = {
    ...i.query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${i.accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(i.expiresIn),
    "X-Amz-SignedHeaders": "host",
  };
  const cq = canonicalQuery(q);
  const canonical = [i.method, i.path, cq, `host:${i.host}\n`, "host", "UNSIGNED-PAYLOAD"].join(
    "\n",
  );
  const sts = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const sig = createHmac("sha256", signingKey(i.secretAccessKey, date, i.region, service))
    .update(sts, "utf8")
    .digest("hex");
  return `${cq}&X-Amz-Signature=${sig}`;
}

/**
 * Checks a presigned request the way a bucket does: the signature, the 10 minute ceiling and the
 * expiry. The fake bucket of the tests uses it, so a tampered or expired URL is refused there.
 */
export function verifyPresigned(
  req: { method: string; host: string; url: URL },
  creds: Creds,
  o: { region: string; now: Date; service?: string },
): { ok: true } | { ok: false; reason: string } {
  const q: Record<string, string> = {};
  for (const [k, v] of req.url.searchParams) q[k] = v;
  const sig = q["X-Amz-Signature"];
  const stamp = q["X-Amz-Date"];
  const expires = Number(q["X-Amz-Expires"]);
  if (!sig || !stamp || !/^\d{8}T\d{6}Z$/.test(stamp)) return { ok: false, reason: "malformed" };
  if (!Number.isInteger(expires) || expires < 1 || expires > MAX_PRESIGN_TTL_S)
    return { ok: false, reason: "ttl" };
  const start = Date.parse(
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`,
  );
  if (o.now.getTime() > start + expires * 1000) return { ok: false, reason: "expired" };
  if (!q["X-Amz-Credential"]?.startsWith(`${creds.accessKeyId}/`))
    return { ok: false, reason: "credential" };
  const { "X-Amz-Signature": _s, ...rest } = q;
  const want = presignQuery({
    ...creds,
    method: req.method,
    host: req.host,
    path: req.url.pathname,
    region: o.region,
    ...(o.service ? { service: o.service } : {}),
    expiresIn: expires,
    now: new Date(start),
    query: Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith("X-Amz-"))),
  });
  const wantSig = want.slice(want.lastIndexOf("=") + 1);
  return wantSig === sig ? { ok: true } : { ok: false, reason: "signature" };
}

/**
 * The header-signed form (`Authorization`), used only by the test vectors from AWS's published
 * suite. The server presigns every request it makes.
 */
export function authorizationHeader(i: {
  creds: Creds;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  payload: string;
  region: string;
  service: string;
  now: Date;
}): string {
  const stamp = amzDate(i.now);
  const date = stamp.slice(0, 8);
  const names = Object.keys(i.headers)
    .map((h) => h.toLowerCase())
    .toSorted();
  const lower = Object.fromEntries(
    Object.entries(i.headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")]),
  );
  const canonical = [
    i.method,
    i.path,
    i.query,
    names.map((n) => `${n}:${lower[n]}\n`).join(""),
    names.join(";"),
    sha256(i.payload),
  ].join("\n");
  const scope = `${date}/${i.region}/${i.service}/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const sig = createHmac("sha256", signingKey(i.creds.secretAccessKey, date, i.region, i.service))
    .update(sts, "utf8")
    .digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${i.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
}
