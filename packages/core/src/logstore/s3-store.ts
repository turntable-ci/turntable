// The `s3` log store (#1012), for any S3-compatible object store (R2, S3, MinIO, GCS interop).
// An object store cannot append, so the open attempt is spooled to local disk (the disk adapter)
// and the live tail is served from the spool. `finish` uploads one object, verifies it, and only
// then deletes the spool; a boot sweeper uploads the spools a crash left behind. There is no
// database step.
//
// The object, `logs/<org>/<project>/<attempt>.jsonl.gz`, is a run of gzip members, so `gunzip`
// reads it. Each member holds a batch of chunks as JSON lines, `{"o": offset, "b": base64}`, and
// the last member is the offset index: the chunk offsets each member covers and its byte range in
// the object. The index's own position is in the object's `tt-index` metadata, so a read is one
// HEAD, one ranged GET for the index (cached) and ranged GETs for only the members it needs.
import { gunzip as gunzipCb, gzip as gzipCb } from "node:zlib";
import { promisify } from "node:util";
import { chunkMatcher } from "./db-store";
import type { DiskLogStore } from "./disk-store";
import type { S3Client } from "./s3-client";
import {
  assembleRange,
  type LogChunk,
  type LogGrepQuery,
  type LogGrepResult,
  type LogKey,
  type LogStore,
} from "./types";

/** One gzip member of an object: the chunk offsets it covers and where it sits in the object. */
export type Member = {
  /** Offset of the first chunk. */
  f: number;
  /** Offset of the last chunk. */
  l: number;
  /** The end of the highest chunk in it. */
  e: number;
  /** Byte start in the object. */
  s: number;
  /** Byte length in the object. */
  n: number;
};

export type ObjectIndex = { v: 1; chunks: number; size: number; members: Member[] };

export type S3StoreOptions = {
  /** Uncompressed bytes per gzip member. Default 1 MiB. */
  memberBytes?: number | undefined;
  /** Decoded members kept in memory. Default 64 MiB. */
  cacheBytes?: number | undefined;
  /** A test hook: runs after the object is written, before it is verified. */
  afterWrite?: (() => void | Promise<void>) | undefined;
  /** A test hook: runs after the object is verified, before the spool is deleted. */
  afterVerify?: (() => void | Promise<void>) | undefined;
};

const DEFAULT_MEMBER_BYTES = 1024 * 1024;
const DEFAULT_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_INDEXES = 1024;
const MAX_DONE = 4096;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The object key of an attempt's log. Ids are ULIDs, but anything unusual is refused. */
const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

export function objectKeyOf(key: LogKey): string {
  for (const part of [key.orgId, key.projectId, key.attemptId]) {
    if (!SAFE_ID.test(part)) throw new Error("log object key: unsafe id");
  }
  return `logs/${key.orgId}/${key.projectId}/${key.attemptId}.jsonl.gz`;
}

function decodeMember(text: Buffer): LogChunk[] {
  const out: LogChunk[] = [];
  for (const line of text.toString("utf8").split("\n")) {
    if (line === "") continue;
    const j = JSON.parse(line) as { o: number; b: string };
    out.push({ offset: j.o, bytes: Buffer.from(j.b, "base64") });
  }
  return out;
}

/** Builds the object from chunks in offset order: gzip members of JSON lines, then the index. */
export async function buildObject(
  chunks: readonly LogChunk[],
  memberBytes: number,
): Promise<{ body: Buffer; index: ObjectIndex; indexAt: [number, number] }> {
  const parts: Buffer[] = [];
  const members: Member[] = [];
  let at = 0;
  let size = 0;
  let lines: string[] = [];
  let pending = 0;
  let cur: { f: number; l: number; e: number } | undefined;
  const closeMember = async (): Promise<void> => {
    if (!cur) return;
    const gz = await gzip(Buffer.from(lines.join(""), "utf8"));
    members.push({ ...cur, s: at, n: gz.length });
    parts.push(gz);
    at += gz.length;
    lines = [];
    pending = 0;
    cur = undefined;
  };
  for (const c of chunks) {
    const end = c.offset + c.bytes.length;
    lines.push(`${JSON.stringify({ o: c.offset, b: c.bytes.toString("base64") })}\n`);
    cur = cur
      ? { f: cur.f, l: c.offset, e: Math.max(cur.e, end) }
      : { f: c.offset, l: c.offset, e: end };
    pending += c.bytes.length;
    size = Math.max(size, end);
    if (pending >= memberBytes) await closeMember();
  }
  await closeMember();
  const index: ObjectIndex = { v: 1, chunks: chunks.length, size, members };
  const gz = await gzip(Buffer.from(`${JSON.stringify({ index })}\n`, "utf8"));
  parts.push(gz);
  return { body: Buffer.concat(parts), index, indexAt: [at, gz.length] };
}

function mergeChunks(a: readonly LogChunk[], b: readonly LogChunk[]): LogChunk[] {
  const seen = new Set(a.map((c) => c.offset));
  return [...a, ...b.filter((c) => !seen.has(c.offset))].sort((x, y) => x.offset - y.offset);
}

export type RecoverResult = { uploaded: number; failed: number; errors: string[] };

export class S3LogStore implements LogStore {
  readonly kind = "s3";
  readonly s3: S3Client;
  readonly spool: DiskLogStore;
  readonly #opts: S3StoreOptions;
  readonly #memberBytes: number;
  readonly #cacheMax: number;
  #indexes = new Map<string, { index: ObjectIndex; etag: string | undefined }>();
  #members = new Map<string, { chunks: LogChunk[]; bytes: number }>();
  #memberBytesHeld = 0;
  #chain = new Map<string, Promise<unknown>>();
  /** Attempts finished by this process: a chunk that still arrives is marked for a re-upload. */
  #done = new Set<string>();

  constructor(s3: S3Client, spool: DiskLogStore, opts: S3StoreOptions = {}) {
    this.s3 = s3;
    this.spool = spool;
    this.#opts = opts;
    this.#memberBytes = opts.memberBytes ?? DEFAULT_MEMBER_BYTES;
    this.#cacheMax = opts.cacheBytes ?? DEFAULT_CACHE_BYTES;
  }

  // ---- the object ----

  /** The object's index, or undefined when the attempt has no object. Cached. */
  async #index(key: LogKey): Promise<{ index: ObjectIndex; etag: string | undefined } | undefined> {
    const ok = objectKeyOf(key);
    const hit = this.#indexes.get(ok);
    if (hit) return hit;
    const head = await this.s3.head(ok);
    if (!head) return undefined;
    const m = /^(\d+)-(\d+)$/.exec(head.meta["tt-index"] ?? "");
    if (!m) throw new Error("the log object has no index");
    const start = Number(m[1]);
    const len = Number(m[2]);
    const raw = await this.s3.get(ok, [start, start + len - 1]);
    if (!raw || raw.length !== len)
      throw new Error("the log object is shorter than its index says");
    const index = (JSON.parse((await gunzip(raw)).toString("utf8")) as { index: ObjectIndex })
      .index;
    const entry = { index, etag: head.etag };
    this.#indexes.set(ok, entry);
    while (this.#indexes.size > MAX_INDEXES) {
      this.#indexes.delete(this.#indexes.keys().next().value as string);
    }
    return entry;
  }

  /** The decoded chunks of one member, from memory or one ranged GET. LRU by bytes. */
  async #member(key: LogKey, etag: string | undefined, m: Member): Promise<LogChunk[]> {
    const ok = objectKeyOf(key);
    const ck = `${ok}:${etag ?? ""}:${m.s}`;
    const hit = this.#members.get(ck);
    if (hit) {
      this.#members.delete(ck);
      this.#members.set(ck, hit);
      return hit.chunks;
    }
    const raw = await this.s3.get(ok, [m.s, m.s + m.n - 1]);
    if (!raw) throw new Error("the log object is missing from the bucket");
    if (raw.length !== m.n) throw new Error("the log object is shorter than its index says");
    const chunks = decodeMember(await gunzip(raw));
    const bytes = chunks.reduce((n, c) => n + c.bytes.length, 0) + 64 * chunks.length;
    if (bytes <= this.#cacheMax) {
      this.#members.set(ck, { chunks, bytes });
      this.#memberBytesHeld += bytes;
      while (this.#memberBytesHeld > this.#cacheMax) {
        const oldest = this.#members.keys().next().value as string;
        this.#memberBytesHeld -= this.#members.get(oldest)?.bytes ?? 0;
        this.#members.delete(oldest);
      }
    }
    return chunks;
  }

  #forgetObject(key: LogKey): void {
    const ok = objectKeyOf(key);
    this.#indexes.delete(ok);
    for (const ck of [...this.#members.keys()]) {
      if (ck.startsWith(`${ok}:`)) {
        this.#memberBytesHeld -= this.#members.get(ck)?.bytes ?? 0;
        this.#members.delete(ck);
      }
    }
  }

  async #objectChunks(key: LogKey, o: { from?: number } = {}): Promise<LogChunk[]> {
    const have = await this.#index(key);
    if (!have) return [];
    const out: LogChunk[] = [];
    for (const m of have.index.members) {
      if (o.from !== undefined && m.l < o.from) continue;
      for (const c of await this.#member(key, have.etag, m)) {
        if (o.from === undefined || c.offset >= o.from) out.push(c);
      }
    }
    return out;
  }

  /**
   * Where a read comes from. An open attempt is only in the spool. A spool with a marker is a
   * finish that has not completed (or a late chunk), so the object and the spool are merged.
   * Without a spool the object is the log.
   */
  async #mode(key: LogKey): Promise<"spool" | "both" | "object"> {
    const sp = await this.spool.stat(key);
    if (sp.chunks === 0) return "object";
    return (await this.spool.isFinished(key)) ? "both" : "spool";
  }

  async #all(key: LogKey): Promise<LogChunk[]> {
    return mergeChunks(await this.#objectChunks(key), await this.spool.read(key));
  }

  // ---- writes ----

  async append(key: LogKey, offset: number, bytes: Uint8Array): Promise<void> {
    await this.spool.append(key, offset, bytes);
    if (this.#done.has(objectKeyOf(key))) await this.spool.finish(key);
  }

  async #serial<T>(key: LogKey, fn: () => Promise<T>): Promise<T> {
    const id = objectKeyOf(key);
    const prev = this.#chain.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.#chain.set(id, tail);
    try {
      return await next;
    } finally {
      if (this.#chain.get(id) === tail) this.#chain.delete(id);
    }
  }

  /**
   * Uploads the attempt's log as one object, verifies it, and deletes the spool. Idempotent: an
   * object already there is merged with whatever the spool holds. A failure leaves the spool and its
   * marker, and the sweeper tries again.
   */
  finish(key: LogKey): Promise<void> {
    return this.#serial(key, async () => {
      await this.spool.finish(key);
      const before = await this.spool.stat(key);
      if (before.chunks === 0) return;
      const ok = objectKeyOf(key);
      const chunks = mergeChunks(await this.#objectChunks(key), await this.spool.read(key));
      const built = await buildObject(chunks, this.#memberBytes);
      await this.s3.put(ok, built.body, { "tt-index": `${built.indexAt[0]}-${built.indexAt[1]}` });
      this.#forgetObject(key);
      await this.#opts.afterWrite?.();
      // Verify what the bucket holds: its size and index pointer. The ETag is not checked: it is
      // not an MD5 under SSE-KMS or SSE-C, and the signed payload hash covers the bytes.
      const head = await this.s3.head(ok);
      if (!head || head.size !== built.body.length) {
        throw new Error("the bucket does not hold the log object that was just written");
      }
      if (head.meta["tt-index"] !== `${built.indexAt[0]}-${built.indexAt[1]}`) {
        throw new Error("the bucket lost the log object's index pointer");
      }
      await this.#opts.afterVerify?.();
      this.#done.add(ok);
      while (this.#done.size > MAX_DONE)
        this.#done.delete(this.#done.values().next().value as string);
      // A chunk that arrived while the object was built keeps the spool for the next upload.
      const after = await this.spool.stat(key);
      if (after.chunks === before.chunks && after.size === before.size) {
        await this.spool.deleteAttempt(key);
      }
    });
  }

  /** Uploads the spools a crash or an outage left: those finished, and those the caller says are. */
  async recover(isFinished: (key: LogKey) => Promise<boolean>): Promise<RecoverResult> {
    const out: RecoverResult = { uploaded: 0, failed: 0, errors: [] };
    for (const a of await this.spool.scan()) {
      try {
        if (a.finishedAt === undefined && !(await isFinished(a.key))) continue;
        await this.finish(a.key);
        out.uploaded += 1;
      } catch (err) {
        out.failed += 1;
        if (out.errors.length < 20) {
          out.errors.push(
            `${a.key.attemptId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    return out;
  }

  /** Deletes objects uploaded before `cutoff`, scanning up to `pages` pages from `token`. */
  async expire(o: {
    cutoff: number;
    pages: number;
    token?: string | undefined;
  }): Promise<{ deleted: number; next: string | undefined }> {
    let deleted = 0;
    let token = o.token;
    for (let i = 0; i < o.pages; i++) {
      const page = await this.s3.list("logs/", token);
      for (const obj of page.objects) {
        if (obj.lastModified > 0 && obj.lastModified < o.cutoff) {
          await this.s3.delete(obj.key);
          deleted += 1;
        }
      }
      token = page.next;
      if (!token) return { deleted, next: undefined };
    }
    return { deleted, next: token };
  }

  /** Bytes of the objects of an org (listed) and of its spooled attempts. */
  async orgBytes(orgId: string): Promise<number> {
    if (!SAFE_ID.test(orgId)) throw new Error("log object key: unsafe id");
    let n = await this.spool.orgBytes(orgId);
    let token: string | undefined;
    do {
      const page = await this.s3.list(`logs/${orgId}/`, token);
      for (const o of page.objects) n += o.size;
      token = page.next;
    } while (token);
    return n;
  }

  /** Bytes of the objects (listed, at most `maxPages` pages) plus the spool; `complete` says whether the listing ended. */
  async usage(maxPages: number): Promise<{ bytes: number; complete: boolean }> {
    let bytes = (await this.spool.usage()).bytes;
    let token: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.s3.list("logs/", token);
      for (const o of page.objects) bytes += o.size;
      token = page.next;
      if (!token) return { bytes, complete: true };
    }
    return { bytes, complete: false };
  }

  // ---- reads ----

  async read(key: LogKey, fromOffset = 0): Promise<LogChunk[]> {
    const mode = await this.#mode(key);
    if (mode === "spool") return this.spool.read(key, fromOffset);
    if (mode === "object") return this.#objectChunks(key, { from: fromOffset });
    return (await this.#all(key)).filter((c) => c.offset >= fromOffset);
  }

  async range(key: LogKey, from: number, to: number): Promise<Buffer> {
    if (to <= from) return Buffer.alloc(0);
    const mode = await this.#mode(key);
    if (mode === "spool") return this.spool.range(key, from, to);
    if (mode === "both") return assembleRange(await this.#all(key), from, to);
    const have = await this.#index(key);
    if (!have) return Buffer.alloc(0);
    const chunks: LogChunk[] = [];
    for (const m of have.index.members) {
      if (m.f < to && m.e > from) chunks.push(...(await this.#member(key, have.etag, m)));
    }
    return assembleRange(chunks, from, to);
  }

  async tail(key: LogKey, maxBytes: number): Promise<{ start: number; bytes: Buffer }> {
    const { size } = await this.stat(key);
    const start = Math.max(0, size - maxBytes);
    return { start, bytes: await this.range(key, start, size) };
  }

  /**
   * The object's own index, read from the bucket now: a HEAD and a ranged GET that bypass the
   * spool and the index cache. A log held only in the spool has no object and counts as empty.
   */
  async durableStat(key: LogKey): Promise<{ chunks: number; size: number }> {
    this.#indexes.delete(objectKeyOf(key));
    const have = await this.#index(key);
    return have ? { chunks: have.index.chunks, size: have.index.size } : { chunks: 0, size: 0 };
  }

  async stat(key: LogKey): Promise<{ chunks: number; size: number }> {
    const mode = await this.#mode(key);
    if (mode === "spool") return this.spool.stat(key);
    if (mode === "both") {
      const all = await this.#all(key);
      return {
        chunks: all.length,
        size: all.reduce((n, c) => Math.max(n, c.offset + c.bytes.length), 0),
      };
    }
    const have = await this.#index(key);
    return have ? { chunks: have.index.chunks, size: have.index.size } : { chunks: 0, size: 0 };
  }

  async grep(key: LogKey, q: LogGrepQuery): Promise<LogGrepResult> {
    const mode = await this.#mode(key);
    if (mode === "spool") return this.spool.grep(key, q);
    const match = chunkMatcher(q);
    const hits: number[] = [];
    const chunks =
      mode === "both" ? (await this.#all(key)).filter((c) => c.offset >= q.from) : undefined;
    const scan = async (list: LogChunk[]): Promise<LogGrepResult | undefined> => {
      for (const c of list) {
        if (c.offset < q.from || !match(c.bytes.toString("utf8"))) continue;
        hits.push(c.offset);
        if (hits.length >= q.limit) return { hits, next: c.offset + 1 };
      }
      return undefined;
    };
    if (chunks) return (await scan(chunks)) ?? { hits, next: null };
    const have = await this.#index(key);
    if (!have) return { hits, next: null };
    for (const m of have.index.members) {
      if (m.l < q.from) continue;
      const r = await scan(await this.#member(key, have.etag, m));
      if (r) return r;
    }
    return { hits, next: null };
  }

  // ---- deletes ----

  async deleteAttempt(key: LogKey): Promise<void> {
    await this.spool.deleteAttempt(key);
    await this.s3.delete(objectKeyOf(key));
    this.#forgetObject(key);
    this.#done.delete(objectKeyOf(key));
  }

  async deleteProject(orgId: string, projectId: string): Promise<void> {
    if (!SAFE_ID.test(orgId) || !SAFE_ID.test(projectId)) {
      throw new Error("log object key: unsafe id");
    }
    await this.spool.deleteProject(orgId, projectId);
    const prefix = `logs/${orgId}/${projectId}/`;
    let token: string | undefined;
    do {
      const page = await this.s3.list(prefix, token);
      for (const o of page.objects) await this.s3.delete(o.key);
      token = page.next;
    } while (token);
    for (const k of [...this.#indexes.keys()]) if (k.startsWith(prefix)) this.#indexes.delete(k);
    for (const k of [...this.#done]) if (k.startsWith(prefix)) this.#done.delete(k);
    for (const ck of [...this.#members.keys()]) {
      if (ck.startsWith(prefix)) {
        this.#memberBytesHeld -= this.#members.get(ck)?.bytes ?? 0;
        this.#members.delete(ck);
      }
    }
  }

  async flush(): Promise<void> {}
}
