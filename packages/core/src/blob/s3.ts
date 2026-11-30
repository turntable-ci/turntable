// A small S3-compatible client (Cloudflare R2 is the target: region `auto`, path-style URLs).
// Every request is a presigned one sent through @turntable/net's safeFetch, so the SSRF rules
// apply to the bucket endpoint like any other outbound call.
import { streamTarballFile, type TarballFile } from "@turntable/act-runner";
import { safeFetch, type SafeFetch } from "@turntable/net";
import { MAX_PRESIGN_TTL_S, presignQuery, uriEncode, type Creds } from "./sigv4";

export type S3Config = Creds & {
  /** `https://<account>.r2.cloudflarestorage.com`, no bucket. */
  endpoint: string;
  bucket: string;
  region: string;
};

export type S3Options = {
  fetch?: SafeFetch;
  now?: () => Date;
  /** Largest object `put` sends (the body is held in memory). Default 1 GiB. */
  maxPutBytes?: number;
  /** The multipart part size (default `PART_BYTES`; a test seam). */
  partBytes?: number;
};

export class S3Error extends Error {}

/** The size of one multipart part. Every part but the last is this big (S3's minimum is 5 MiB). */
export const PART_BYTES = 64 * 1024 * 1024;

export interface BlobBucket {
  put(key: string, body: Uint8Array): Promise<void>;
  /**
   * Uploads a file as an S3 multipart upload, one part (`PART_BYTES`) in memory at a time. The
   * file's recorded sha-256 is checked across the parts as they are read, and a mismatch (or any
   * failed part) aborts the upload, so no object is left behind.
   */
  putFile(key: string, file: TarballFile): Promise<void>;
  /** The object (or a byte range of it), or null when it is missing. Held in memory. */
  get(key: string, range?: { start: number; end: number }): Promise<Response | null>;
  /** Best effort: a missing object is not an error. */
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  /** A GET URL for exactly this object, valid for `ttlSeconds` (at most 600). */
  presignGet(key: string, ttlSeconds?: number): string;
  readonly maxPutBytes: number;
}

export function createBucket(c: S3Config, o: S3Options = {}): BlobBucket {
  const ep = new URL(c.endpoint);
  const doFetch = o.fetch ?? safeFetch;
  const now = o.now ?? (() => new Date());
  const maxPutBytes = o.maxPutBytes ?? 1024 ** 3;
  const partBytes = o.partBytes ?? PART_BYTES;
  const objPath = (key: string): string =>
    `${ep.pathname.replace(/\/+$/, "")}/${uriEncode(c.bucket)}/${uriEncode(key, true)}`;
  const url = (method: string, path: string, ttl: number, query?: Record<string, string>) =>
    `${ep.protocol}//${ep.host}${path}?${presignQuery({
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
      method,
      host: ep.host,
      path,
      region: c.region,
      expiresIn: ttl,
      now: now(),
      ...(query ? { query } : {}),
    })}`;
  const fail = (what: string, res: Response): S3Error =>
    new S3Error(`bucket ${what} failed: ${res.status}`);
  return {
    maxPutBytes,
    presignGet: (key, ttl = MAX_PRESIGN_TTL_S) => url("GET", objPath(key), ttl),
    async put(key, body) {
      if (body.byteLength > maxPutBytes) throw new S3Error("object is over the upload limit");
      const res = await doFetch(url("PUT", objPath(key), 300), {
        method: "PUT",
        body,
        timeoutMs: 600_000,
      });
      if (!res.ok) throw fail("put", res);
    },
    async putFile(key, file) {
      if (file.bytes > maxPutBytes) throw new S3Error("object is over the upload limit");
      const obj = objPath(key);
      const started = await doFetch(url("POST", obj, 300, { uploads: "" }), {
        method: "POST",
        timeoutMs: 60_000,
      });
      if (!started.ok) throw fail("multipart start", started);
      const m = /<UploadId>([^<]+)<\/UploadId>/.exec(await started.text());
      if (!m) throw new S3Error("bucket multipart start returned no upload id");
      const uploadId = unxml(m[1] as string);
      const etags: string[] = [];
      try {
        // streamTarballFile throws, after the last part, when the file's hash is not the scan's:
        // the upload is completed only past that point.
        await streamTarballFile(file, partBytes, async (part, i) => {
          const res = await doFetch(url("PUT", obj, 600, { partNumber: String(i + 1), uploadId }), {
            method: "PUT",
            body: part,
            timeoutMs: 600_000,
          });
          if (!res.ok) throw fail("part put", res);
          const etag = res.headers.get("etag");
          if (!etag) throw new S3Error("bucket part put returned no etag");
          etags.push(etag);
        });
        const xml = `<CompleteMultipartUpload>${etags
          .map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escXml(e)}</ETag></Part>`)
          .join("")}</CompleteMultipartUpload>`;
        const done = await doFetch(url("POST", obj, 300, { uploadId }), {
          method: "POST",
          body: xml,
          timeoutMs: 600_000,
        });
        if (!done.ok) throw fail("multipart complete", done);
        // S3 can answer 200 with an error document.
        if (/<Error>/.test(await done.text()))
          throw new S3Error("bucket multipart complete failed");
      } catch (e) {
        await doFetch(url("DELETE", obj, 60, { uploadId }), { method: "DELETE" }).catch(() => {});
        throw e;
      }
    },
    async get(key, range) {
      const res = await doFetch(url("GET", objPath(key), 60), {
        ...(range ? { headers: { range: `bytes=${range.start}-${range.end}` } } : {}),
        maxBytes: maxPutBytes,
        timeoutMs: 600_000,
      });
      if (res.status === 404) return null;
      if (!res.ok) throw fail("get", res);
      return res;
    },
    async delete(key) {
      const res = await doFetch(url("DELETE", objPath(key), 60), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw fail("delete", res);
    },
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      for (;;) {
        const path = `${ep.pathname.replace(/\/+$/, "")}/${uriEncode(c.bucket)}`;
        const res = await doFetch(
          url("GET", path, 60, {
            "list-type": "2",
            prefix,
            ...(token ? { "continuation-token": token } : {}),
          }),
          { maxBytes: 64 * 1024 * 1024 },
        );
        if (!res.ok) throw fail("list", res);
        const xml = await res.text();
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unxml(m[1] as string));
        const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
        if (!next || !/<IsTruncated>true<\/IsTruncated>/.test(xml)) return keys;
        token = unxml(next[1] as string);
      }
    },
  };
}

const escXml = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const unxml = (s: string): string =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

/** The bucket settings, from the environment. `local` (the default) is undefined. */
export function bucketFromEnv(env: Record<string, string | undefined>): S3Config | undefined {
  const mode = (env.TURNTABLE_BLOB_STORE ?? "local").trim().toLowerCase();
  if (mode === "local" || mode === "") return undefined;
  if (mode !== "s3") throw new Error("TURNTABLE_BLOB_STORE must be `local` or `s3`");
  const need = (n: string): string => {
    const v = env[n]?.trim();
    if (!v) throw new Error(`${n} is required when TURNTABLE_BLOB_STORE=s3`);
    return v;
  };
  const endpoint = need("TURNTABLE_BLOB_S3_ENDPOINT");
  if (new URL(endpoint).protocol !== "https:" && env.TURNTABLE_NET_ALLOW_HOSTS === undefined)
    throw new Error("TURNTABLE_BLOB_S3_ENDPOINT must be https");
  return {
    endpoint,
    bucket: need("TURNTABLE_BLOB_S3_BUCKET"),
    region: env.TURNTABLE_BLOB_S3_REGION?.trim() || "auto",
    accessKeyId: need("TURNTABLE_BLOB_S3_ACCESS_KEY_ID"),
    secretAccessKey: need("TURNTABLE_BLOB_S3_SECRET_ACCESS_KEY"),
  };
}
