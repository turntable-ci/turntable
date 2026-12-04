// A test double of an S3-compatible API for the calls the bucket log store makes: put, get with a
// range, head and delete on path-style URLs. It holds objects in memory and checks what a real
// store checks: the SigV4 signature (recomputed here from the known secret), and that the signed
// payload hash matches the bytes sent. A request it does not understand fails the test.
import { createHash } from "node:crypto";
import type { SafeFetch } from "@turntable/net";
import { signV4 } from "../src/logstore/s3-client";

export type FakeS3 = {
  fetch: SafeFetch;
  objects: Map<string, Buffer>;
  /** `x-amz-meta-*` of each object, names without the prefix. */
  meta: Map<string, Record<string, string>>;
  /** Upload time of each object (epoch ms); tests move it to age an object. */
  modified: Map<string, number>;
  /** Method and key of every request, in order. */
  calls: { method: string; key: string; range: string | undefined }[];
  /** While set, requests fail with this error. */
  down: Error | undefined;
  /** Bytes transferred by GETs, for the ranged-read assertions. */
  bytesServed: number;
  /** Store a different body than the one sent (a corrupting store). */
  corrupt: boolean;
  /** Report an ETag that is 32 hex characters but not the body's MD5 (SSE-KMS). */
  kmsEtag: boolean;
};

// Built at runtime: secret-like literals never live in the repo.
export const FAKE_KEY_ID = ["AKIA", "TESTONLY", "FAKE"].join("");
export const FAKE_SECRET = ["fake", "secret", "for", "tests", "only"].join("/");

export function fakeS3(bucket: string, region: string): FakeS3 {
  const f: FakeS3 = {
    objects: new Map(),
    meta: new Map(),
    modified: new Map(),
    calls: [],
    down: undefined,
    bytesServed: 0,
    corrupt: false,
    kmsEtag: false,
    fetch: undefined as unknown as SafeFetch,
  };
  f.fetch = async (input, init) => {
    if (f.down) throw f.down;
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const prefix = `/${bucket}/`;
    const isList = url.pathname === `/${bucket}` || url.pathname === prefix;
    if (!isList && !url.pathname.startsWith(prefix))
      return new Response("<Code>NoSuchBucket</Code>", { status: 404 });
    const key = isList ? "" : decodeURIComponent(url.pathname.slice(prefix.length));
    f.calls.push({ method, key, range: headers.get("range") ?? undefined });
    const body = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
    // The signature and the payload hash.
    const payload = headers.get("x-amz-content-sha256") ?? "";
    if (payload !== createHash("sha256").update(body).digest("hex")) {
      return new Response("<Code>XAmzContentSHA256Mismatch</Code>", { status: 400 });
    }
    const date = headers.get("x-amz-date") ?? "";
    const at = Date.parse(
      date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
    );
    const metaIn: Record<string, string> = {};
    headers.forEach((v, k) => {
      if (k.startsWith("x-amz-meta-")) metaIn[k] = v;
    });
    const want = signV4({
      method,
      host: url.host,
      path: url.pathname,
      payloadSha256: payload,
      region,
      service: "s3",
      accessKeyId: FAKE_KEY_ID,
      secretAccessKey: FAKE_SECRET,
      at,
      extra: {
        ...(headers.get("range") ? { range: headers.get("range") as string } : {}),
        ...metaIn,
      },
      query: url.search.slice(1) || undefined,
    });
    if (headers.get("authorization") !== want.authorization) {
      return new Response("<Code>SignatureDoesNotMatch</Code>", { status: 403 });
    }
    const etag = (b: Buffer): string =>
      `"${createHash("md5")
        .update(f.kmsEtag ? Buffer.concat([b, b]) : b)
        .digest("hex")}"`;
    if (isList) {
      const q = url.searchParams;
      const pre = q.get("prefix") ?? "";
      const keys = [...f.objects.keys()].filter((k) => k.startsWith(pre)).sort();
      // Pages of 2 so the continuation path runs on small test data.
      // The token is the last key served, like a real store's, so deleting while paging is safe.
      const after = q.get("continuation-token");
      const rest = after ? keys.filter((k) => k > after) : keys;
      const page = rest.slice(0, 2);
      const more = rest.length > 2;
      const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const xml =
        `<ListBucketResult><IsTruncated>${more}</IsTruncated>` +
        (more ? `<NextContinuationToken>${page[1]}</NextContinuationToken>` : "") +
        page
          .map(
            (k) =>
              `<Contents><Key>${esc(k)}</Key><Size>${f.objects.get(k)?.length}</Size>` +
              `<LastModified>${new Date(f.modified.get(k) ?? Date.now()).toISOString()}</LastModified></Contents>`,
          )
          .join("") +
        "</ListBucketResult>";
      return new Response(xml, { status: 200 });
    }
    if (method === "PUT") {
      const stored = f.corrupt ? Buffer.concat([body, Buffer.from("x")]) : body;
      f.objects.set(key, stored);
      f.modified.set(key, Date.now());
      f.meta.set(
        key,
        Object.fromEntries(
          Object.entries(metaIn).map(([k, v]) => [k.slice("x-amz-meta-".length), v]),
        ),
      );
      return new Response(null, { status: 200, headers: { etag: etag(stored) } });
    }
    const obj = f.objects.get(key);
    if (!obj) return new Response("<Code>NoSuchKey</Code>", { status: 404 });
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(obj.length),
          etag: etag(obj),
          ...Object.fromEntries(
            Object.entries(f.meta.get(key) ?? {}).map(([k, v]) => [`x-amz-meta-${k}`, v]),
          ),
        },
      });
    }
    if (method === "DELETE") {
      f.objects.delete(key);
      f.meta.delete(key);
      f.modified.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === "GET") {
      const m = /^bytes=(\d+)-(\d+)$/.exec(headers.get("range") ?? "");
      const out = m ? obj.subarray(Number(m[1]), Number(m[2]) + 1) : obj;
      f.bytesServed += out.length;
      return new Response(out, { status: m ? 206 : 200 });
    }
    throw new Error(`fake S3: unsupported ${method}`);
  };
  return f;
}
