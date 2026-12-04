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
  /** Method and key of every request, in order. */
  calls: { method: string; key: string; range: string | undefined }[];
  /** While set, requests fail with this error. */
  down: Error | undefined;
  /** Bytes transferred by GETs, for the ranged-read assertions. */
  bytesServed: number;
  /** Store a different body than the one sent (a corrupting store). */
  corrupt: boolean;
};

// Built at runtime: secret-like literals never live in the repo.
export const FAKE_KEY_ID = ["AKIA", "TESTONLY", "FAKE"].join("");
export const FAKE_SECRET = ["fake", "secret", "for", "tests", "only"].join("/");

export function fakeS3(bucket: string, region: string): FakeS3 {
  const f: FakeS3 = {
    objects: new Map(),
    calls: [],
    down: undefined,
    bytesServed: 0,
    corrupt: false,
    fetch: undefined as unknown as SafeFetch,
  };
  f.fetch = async (input, init) => {
    if (f.down) throw f.down;
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const prefix = `/${bucket}/`;
    if (!url.pathname.startsWith(prefix))
      return new Response("<Code>NoSuchBucket</Code>", { status: 404 });
    const key = decodeURIComponent(url.pathname.slice(prefix.length));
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
      extra: headers.get("range") ? { range: headers.get("range") as string } : undefined,
    });
    if (headers.get("authorization") !== want.authorization) {
      return new Response("<Code>SignatureDoesNotMatch</Code>", { status: 403 });
    }
    const etag = (b: Buffer): string => `"${createHash("md5").update(b).digest("hex")}"`;
    if (method === "PUT") {
      const stored = f.corrupt ? Buffer.concat([body, Buffer.from("x")]) : body;
      f.objects.set(key, stored);
      return new Response(null, { status: 200, headers: { etag: etag(stored) } });
    }
    const obj = f.objects.get(key);
    if (!obj) return new Response("<Code>NoSuchKey</Code>", { status: 404 });
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-length": String(obj.length), etag: etag(obj) },
      });
    }
    if (method === "DELETE") {
      f.objects.delete(key);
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
