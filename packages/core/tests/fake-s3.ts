// A fake S3 bucket for tests: path-style, presigned requests only, verified with the same SigV4
// code the client signs with. Keeps the objects in memory and counts the bytes in and out.
import { verifyPresigned } from "../src/blob/sigv4";

export const FAKE_CREDS = {
  accessKeyId: "AKFAKEBUCKETKEY0001",
  secretAccessKey: ["fake", "bucket", "secret", "0123456789abcdef"].join("/"),
};

export function startFakeS3(o: { bucket?: string; now?: () => Date } = {}) {
  const bucket = o.bucket ?? "tt-test";
  const objects = new Map<string, Uint8Array>();
  const log: { method: string; key: string; status: number }[] = [];
  const stats = { putBytes: 0, getBytes: 0, refused: 0 };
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
    stop: () => server.stop(true),
  };
}
