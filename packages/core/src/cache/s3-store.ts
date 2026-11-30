// The cache blob store on an S3-compatible bucket (#911). Uploads still arrive through the server
// and are staged, validated and re-emitted on local disk exactly as before; only the promoted
// (served) blob lives in the bucket, under `cache/<org id>/<entry id>`. A job's lookup then gets a
// presigned GET for that one object, so the bytes go bucket to sandbox and the server sends none.
//
// The served blob is stored as written, not encrypted per org: a presigned URL is only useful if
// the sandbox can read the archive as it is. Entries over the client's upload limit stay on the
// local store and are streamed by the server as before.
import { readFile } from "node:fs/promises";
import type { BlobBucket } from "../blob/s3";
import { MAX_PRESIGN_TTL_S } from "../blob/sigv4";
import type { CacheBlobStore } from "./store";
import type { FsCacheStore } from "./store";

const keyOf = (orgId: string, id: number): string => `cache/${orgId}/${id}`;

export class S3CacheStore implements CacheBlobStore {
  readonly #local: FsCacheStore;
  readonly #bucket: BlobBucket;
  readonly #org = new Map<number, string>();
  constructor(local: FsCacheStore, bucket: BlobBucket) {
    this.#local = local;
    this.#bucket = bucket;
  }
  write(id: number, offset: number, bytes: Uint8Array): Promise<void> {
    return this.#local.write(id, offset, bytes);
  }
  stagedSize(id: number): Promise<number | null> {
    return this.#local.stagedSize(id);
  }
  stagedPath(id: number): Promise<string | null> {
    return this.#local.stagedPath(id);
  }
  scratchPath(id: number): Promise<string> {
    return this.#local.scratchPath(id);
  }
  scratchSize(id: number): Promise<number | null> {
    return this.#local.scratchSize(id);
  }
  async promote(id: number, orgId: string): Promise<void> {
    const size = await this.#local.scratchSize(id);
    if (size === null || size > this.#bucket.maxPutBytes) return this.#local.promote(id, orgId);
    const path = await this.#local.scratchPath(id);
    await this.#bucket.put(keyOf(orgId, id), await readFile(path));
    this.#org.set(id, orgId);
    // Only the bucket holds the served blob now: drop the scratch and staging files.
    await this.#local.delete(id);
  }
  async read(
    id: number,
    orgId: string,
    range?: { start: number; end: number },
  ): Promise<Response | null> {
    // A local blob (an entry over the upload limit) is served from disk.
    const local = await this.#local.read(id, orgId, range);
    if (local) return local;
    // Otherwise the server proxies the object (a client that ignored the redirect, tests): the
    // normal path is `presignRead`.
    return this.#bucket.get(keyOf(orgId, id), range).catch(() => null);
  }
  async presignRead(id: number, orgId: string): Promise<string | null> {
    if ((await this.#local.listServedIds()).includes(id)) return null;
    return this.#bucket.presignGet(keyOf(orgId, id), MAX_PRESIGN_TTL_S);
  }
  async #remote(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    for (const k of await this.#bucket.list("cache/")) {
      const m = /^cache\/([^/]+)\/(\d{1,15})$/.exec(k);
      if (m) out.set(Number(m[2]), m[1] as string);
    }
    return out;
  }
  async listServedIds(): Promise<number[]> {
    const remote = await this.#remote();
    for (const [id, org] of remote) this.#org.set(id, org);
    return [...new Set([...(await this.#local.listServedIds()), ...remote.keys()])];
  }
  async listIds(): Promise<number[]> {
    return [...new Set([...(await this.#local.listIds()), ...(await this.listServedIds())])];
  }
  async delete(id: number): Promise<void> {
    await this.#local.delete(id);
    // The org is known from this process's promotes or the last listing; otherwise look it up.
    // Best effort: the bucket's own lifecycle removes whatever this misses.
    try {
      const org = this.#org.get(id) ?? (await this.#remote()).get(id);
      if (org) {
        await this.#bucket.delete(keyOf(org, id));
        this.#org.delete(id);
      }
    } catch {
      // expires with the bucket lifecycle
    }
  }
}
