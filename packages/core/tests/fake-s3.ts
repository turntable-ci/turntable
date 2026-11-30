// A fake S3 bucket for tests: path-style, presigned requests only, verified with the same SigV4
// code the client signs with. Keeps the objects in memory and counts the bytes in and out.
import { createHash } from "node:crypto";
import { verifyPresigned } from "../src/blob/sigv4";

export const FAKE_CREDS = {
  accessKeyId: "AKFAKEBUCKETKEY0001",
  secretAccessKey: ["fake", "bucket", "secret", "0123456789abcdef"].join("/"),
};

/**
 * `digestOnly`: multipart parts are streamed through a hash and dropped, so a test can push a
 * very large object without the fake holding it (the object's entry is its size and digest).
 */
export function startFakeS3(
  o: {
    bucket?: string;
    now?: () => Date;
    digestOnly?: boolean;
    failPart?: number;
    onMultipart?: (key: string, m: { bytes: number; sha256: string; parts: number }) => void;
  } = {},
) {
  const bucket = o.bucket ?? "tt-test";
  const objects = new Map<string, Uint8Array>();
  const log: { method: string; key: string; status: number }[] = [];
  const stats = { putBytes: 0, getBytes: 0, refused: 0 };
  const uploads = new Map<
    string,
    {
      key: string;
      parts: Map<number, Uint8Array>;
      hash: ReturnType<typeof createHash>;
      bytes: number;
      sizes: number[];
    }
  >();
  /** The finished multipart objects: size and sha-256 (hex), and the part count. */
  const multipart = new Map<string, { bytes: number; sha256: string; parts: number }>();
  let aborted = 0;
  let nextUpload = 1;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const v = verifyPresigned({ method: req.method, host: url.host, url }, FAKE_CREDS, {
        region: "auto",
        now: o.now?.() ?? new Date(),
      });
      const prefix = `/${bucket}`;
      const key = decodeURIComponent(url.pathname.slice(prefix.length + 1));
      const done = (
        status: number,
        body?: string | Uint8Array,
        headers?: Record<string, string>,
      ) => {
        log.push({ method: req.method, key, status });
        return new Response(body ?? null, { status, ...(headers ? { headers } : {}) });
      };
      if (!v.ok) {
        stats.refused++;
        return done(403, `denied: ${v.reason}`);
      }
      if (!url.pathname.startsWith(`${prefix}/`) && url.pathname !== prefix) return done(404);
      const uploadId = url.searchParams.get("uploadId");
      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const id = `up${nextUpload++}`;
        uploads.set(id, { key, parts: new Map(), hash: createHash("sha256"), bytes: 0, sizes: [] });
        return done(
          200,
          `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      if (uploadId !== null) {
        const up = uploads.get(uploadId);
        if (!up || up.key !== key) return done(404, "<Error><Code>NoSuchUpload</Code></Error>");
        if (req.method === "DELETE") {
          uploads.delete(uploadId);
          aborted++;
          return done(204);
        }
        if (req.method === "PUT") {
          const n = Number(url.searchParams.get("partNumber"));
          if (o.failPart === n) return done(500);
          // Parts arrive in order: the object's hash is taken across them as they stream in.
          let size = 0;
          const chunks: Uint8Array[] = [];
          for await (const c of req.body as unknown as AsyncIterable<Uint8Array>) {
            size += c.length;
            up.hash.update(c);
            if (!o.digestOnly) chunks.push(c);
          }
          up.bytes += size;
          up.sizes.push(size);
          stats.putBytes += size;
          if (!o.digestOnly) up.parts.set(n, Buffer.concat(chunks));
          return done(200, undefined, { etag: `"etag-${n}"` });
        }
        if (req.method === "POST") {
          const listed = [...(await req.text()).matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)]
            .length;
          if (listed !== up.sizes.length)
            return done(400, "<Error><Code>InvalidPart</Code></Error>");
          uploads.delete(uploadId);
          const sha256 = up.hash.digest("hex");
          multipart.set(key, { bytes: up.bytes, sha256, parts: listed });
          o.onMultipart?.(key, { bytes: up.bytes, sha256, parts: listed });
          objects.set(
            key,
            o.digestOnly
              ? new Uint8Array(0)
              : Buffer.concat(
                  [...up.parts.entries()].toSorted((a, b) => a[0] - b[0]).map(([, b]) => b),
                ),
          );
          return done(200, "<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
        }
      }
      if (req.method === "PUT") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        stats.putBytes += bytes.length;
        objects.set(key, bytes);
        return done(200);
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return done(204);
      }
      if (req.method === "GET" && url.pathname === prefix) {
        const p = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(p)).toSorted();
        return done(
          200,
          `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`,
        );
      }
      if (req.method === "GET") {
        const b = objects.get(key);
        if (!b) return done(404);
        stats.getBytes += b.length;
        return done(200, b);
      }
      return done(405);
    },
  });
  return {
    bucket,
    endpoint: `http://127.0.0.1:${server.port}`,
    host: "127.0.0.1",
    objects,
    log,
    stats,
    multipart,
    uploads,
    aborted: () => aborted,
    stop: () => server.stop(true),
  };
}
