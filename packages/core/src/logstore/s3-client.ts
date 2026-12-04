// A small S3-compatible client (#1012): path-style requests signed with AWS Signature Version 4,
// sent through the control plane's one outbound client, so there is no SDK dependency. It does
// only what the bucket log store needs: put, get (optionally a byte range), head and delete of
// one object. Works with Cloudflare R2 (region `auto`), AWS S3, MinIO and any compatible store.
import { createHash, createHmac } from "node:crypto";
import { createHttpClient, type SafeFetch } from "@turntable/net";

export type S3Options = {
  /** Base URL of the S3 API, for example `https://<account>.r2.cloudflarestorage.com`. */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Deadline of one request. Default 30 s. */
  requestTimeoutMs?: number | undefined;
  /** Injectable for tests; defaults to the outbound client allowing only the endpoint's host. */
  fetch?: SafeFetch | undefined;
  now?: (() => number) | undefined;
};

export class S3Error extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "S3Error";
    this.status = status;
  }
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

const sha256Hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const hmac = (key: Uint8Array | string, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest();

/** RFC 3986 percent-encoding of one path segment (S3 signs the path encoded once). */
const encodeSegment = (s: string): string =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export type SignInput = {
  method: string;
  /** Host header value, including a non-default port. */
  host: string;
  /** The already-encoded absolute path. */
  path: string;
  payloadSha256: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Epoch ms. */
  at: number;
  /** More headers to sign (lower-case names), for example `range`. */
  extra?: Record<string, string> | undefined;
};

/** The signed headers for one request (Signature Version 4, `Authorization` header form). */
export function signV4(i: SignInput): Record<string, string> {
  const iso = new Date(i.at).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = iso.slice(0, 8);
  const headers: Record<string, string> = {
    host: i.host,
    "x-amz-content-sha256": i.payloadSha256,
    "x-amz-date": iso,
    ...i.extra,
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    i.method,
    i.path,
    "", // no query string
    ...names.map((n) => `${n}:${headers[n]}`),
    "",
    names.join(";"),
    i.payloadSha256,
  ].join("\n");
  const scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", iso, scope, sha256Hex(canonical)].join("\n");
  const kDate = hmac(`AWS4${i.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, i.region), i.service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  return {
    "x-amz-content-sha256": i.payloadSha256,
    "x-amz-date": iso,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, ` +
      `SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

export type S3Head = { size: number; etag: string | undefined };

export class S3Client {
  readonly #o: S3Options;
  readonly #base: URL;
  readonly #fetch: SafeFetch;
  readonly #timeout: number;

  constructor(o: S3Options) {
    const u = new URL(o.endpoint);
    if (u.username || u.password) {
      throw new S3Error("the bucket endpoint must not carry credentials");
    }
    if (u.search || u.hash) throw new S3Error("the bucket endpoint must be a plain base URL");
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(o.bucket)) {
      throw new S3Error("invalid bucket name");
    }
    if (!/^[a-z0-9-]{1,40}$/.test(o.region)) throw new S3Error("invalid bucket region");
    this.#o = o;
    this.#base = u;
    this.#timeout = o.requestTimeoutMs ?? 30_000;
    // Only the bucket host may be private or plain http, so it needs no entry in the global allow
    // list (which org webhooks would share).
    this.#fetch =
      o.fetch ??
      createHttpClient({ allowHosts: [u.hostname.replace(/^\[|\]$/g, "")], userAgent: "turntable" })
        .fetch;
  }

  #path(key: string): string {
    const prefix = this.#base.pathname.replace(/\/+$/, "");
    return `${prefix}/${encodeSegment(this.#o.bucket)}/${key.split("/").map(encodeSegment).join("/")}`;
  }

  async #send(
    method: string,
    key: string,
    o: { body?: Uint8Array; range?: [number, number]; maxBytes?: number } = {},
  ): Promise<Response> {
    const path = this.#path(key);
    const range = o.range ? `bytes=${o.range[0]}-${o.range[1]}` : undefined;
    const signed = signV4({
      method,
      host: this.#base.host,
      path,
      payloadSha256: o.body ? sha256Hex(o.body) : EMPTY_SHA256,
      region: this.#o.region,
      service: "s3",
      accessKeyId: this.#o.accessKeyId,
      secretAccessKey: this.#o.secretAccessKey,
      at: (this.#o.now ?? Date.now)(),
      extra: range ? { range } : undefined,
    });
    const headers: Record<string, string> = { ...signed };
    if (range) headers.range = range;
    if (o.body) headers["content-type"] = "application/gzip";
    try {
      return await this.#fetch(new URL(path, this.#base.origin), {
        method,
        headers,
        ...(o.body ? { body: o.body } : {}),
        redirect: "error",
        timeoutMs: this.#timeout,
        maxBytes: o.maxBytes ?? 64 * 1024 * 1024,
      });
    } catch (err) {
      throw new S3Error(
        `bucket request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async #fail(res: Response, what: string): Promise<never> {
    const text = await res.text().catch(() => "");
    // The error code is enough; the body of an error never carries the object.
    const code = /<Code>([^<]{1,64})<\/Code>/.exec(text)?.[1];
    throw new S3Error(`bucket ${what} answered ${res.status}${code ? ` ${code}` : ""}`, res.status);
  }

  /** Stores an object. The signed payload hash makes the store verify the bytes it received. */
  async put(key: string, body: Uint8Array): Promise<{ etag: string | undefined }> {
    const res = await this.#send("PUT", key, { body, maxBytes: 1024 * 1024 });
    if (!res.ok) return this.#fail(res, "put");
    await res.arrayBuffer().catch(() => {});
    return { etag: res.headers.get("etag")?.replace(/"/g, "") ?? undefined };
  }

  /** The bytes of an object, or `[from, to]` inclusive of it. Undefined when it does not exist. */
  async get(key: string, range?: [number, number]): Promise<Buffer | undefined> {
    const max = range ? range[1] - range[0] + 1 : 512 * 1024 * 1024;
    const res = await this.#send("GET", key, {
      ...(range ? { range } : {}),
      maxBytes: max + 1024,
    });
    if (res.status === 404) return undefined;
    if (!res.ok) return this.#fail(res, "get");
    const body = Buffer.from(await res.arrayBuffer());
    if (range && res.status === 200) {
      // A store that ignored the range sent the whole object: cut it here.
      return body.subarray(range[0], range[1] + 1);
    }
    return body;
  }

  async head(key: string): Promise<S3Head | undefined> {
    const res = await this.#send("HEAD", key);
    if (res.status === 404) return undefined;
    if (!res.ok) return this.#fail(res, "head");
    const len = Number(res.headers.get("content-length"));
    if (!Number.isInteger(len) || len < 0) throw new S3Error("bucket head sent no size");
    return { size: len, etag: res.headers.get("etag")?.replace(/"/g, "") ?? undefined };
  }

  /** Removes an object. A missing one is fine. */
  async delete(key: string): Promise<void> {
    const res = await this.#send("DELETE", key, { maxBytes: 1024 * 1024 });
    if (!res.ok && res.status !== 404) return this.#fail(res, "delete");
    await res.arrayBuffer().catch(() => {});
  }
}
