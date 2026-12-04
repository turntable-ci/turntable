// The `bucket` log store (#1012). A running attempt's chunks stay in `log_chunks`, so the live
// tail, `range` and `grep` are unchanged. When the attempt is over, `compactAttempt` moves its log
// into one object in an S3-compatible bucket: `logs/<org>/<project>/<run>/<attempt>.jsonl.gz`.
//
// The object is a run of gzip members, so `gunzip` reads the whole file. Each member holds a batch
// of chunks as JSON lines, `{"o": offset, "b": base64}`, and the row in `log_objects` carries an
// index of the members: the chunk offsets each covers and its byte range in the object. A read
// fetches only the members it needs with ranged GETs, so a tail of a large log is one member.
//
// The move is ordered so a crash never loses a byte: write the object, verify it, record it, and
// only then delete the rows, and only when they are still exactly what was written. A crash
// anywhere leaves both copies, and the sweeper finishes the move.
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";
import { FINISHED_STATES } from "../db/job-state";
import { chunkMatcher, DbLogStore } from "./db-store";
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

type ObjectRecord = {
  objectKey: string;
  chunks: number;
  size: number;
  storedBytes: number;
  objectBytes: number;
  sha256: string;
  members: Member[];
};

export type BucketOptions = {
  /** Uncompressed bytes per gzip member. Default 1 MiB. */
  memberBytes?: number | undefined;
  /** Decoded members kept in memory. Default 64 MiB. */
  cacheBytes?: number | undefined;
  /** A test hook: runs after the object is written and recorded, before the rows go. */
  afterRecord?: (() => void | Promise<void>) | undefined;
  /** A test hook: runs after the object is written, before it is recorded. */
  afterWrite?: (() => void | Promise<void>) | undefined;
};

const PAGE_CHUNKS = 200;
const DEFAULT_MEMBER_BYTES = 1024 * 1024;
const DEFAULT_CACHE_BYTES = 64 * 1024 * 1024;

/** The object key of an attempt's log. Ids are ULIDs, but anything unusual is refused. */
export function objectKeyOf(key: LogKey, runId: string): string {
  for (const part of [key.orgId, key.projectId, runId, key.attemptId]) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(part)) throw new Error("log object key: unsafe id");
  }
  return `logs/${key.orgId}/${key.projectId}/${runId}/${key.attemptId}.jsonl.gz`;
}

/** Shared by every handle: the bucket client, the member cache and the options. */
export class BucketBackend {
  readonly s3: S3Client;
  readonly opts: BucketOptions;
  readonly memberBytes: number;
  readonly cacheBytes: number;
  #cache = new Map<string, { chunks: LogChunk[]; bytes: number }>();
  #cacheBytes = 0;

  constructor(s3: S3Client, opts: BucketOptions = {}) {
    this.s3 = s3;
    this.opts = opts;
    this.memberBytes = opts.memberBytes ?? DEFAULT_MEMBER_BYTES;
    this.cacheBytes = opts.cacheBytes ?? DEFAULT_CACHE_BYTES;
  }

  /** The decoded chunks of one member, from memory or one ranged GET. LRU by bytes. */
  async member(rec: ObjectRecord, m: Member): Promise<LogChunk[]> {
    const ck = `${rec.sha256}:${m.s}`;
    const hit = this.#cache.get(ck);
    if (hit) {
      this.#cache.delete(ck);
      this.#cache.set(ck, hit);
      return hit.chunks;
    }
    const raw = await this.s3.get(rec.objectKey, [m.s, m.s + m.n - 1]);
    if (!raw) throw new Error("the log object is missing from the bucket");
    if (raw.length !== m.n) throw new Error("the log object is shorter than its index says");
    const chunks = decodeMember(gunzipSync(raw));
    const bytes = chunks.reduce((n, c) => n + c.bytes.length, 0) + 64 * chunks.length;
    if (bytes <= this.cacheBytes) {
      this.#cache.set(ck, { chunks, bytes });
      this.#cacheBytes += bytes;
      while (this.#cacheBytes > this.cacheBytes) {
        const oldest = this.#cache.keys().next().value as string;
        this.#cacheBytes -= this.#cache.get(oldest)?.bytes ?? 0;
        this.#cache.delete(oldest);
      }
    }
    return chunks;
  }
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

export class BucketLogStore implements LogStore {
  readonly kind = "bucket";
  readonly #db: Db;
  readonly #be: BucketBackend;
  readonly #live: DbLogStore;

  constructor(db: Db, backend: BucketBackend) {
    this.#db = db;
    this.#be = backend;
    this.#live = new DbLogStore(db);
  }

  async #record(key: LogKey): Promise<ObjectRecord | undefined> {
    const [r] = await this.#db.run((h) =>
      h.orm
        .select()
        .from(s.logObjects)
        .where(
          and(
            eq(s.logObjects.orgId, key.orgId),
            eq(s.logObjects.projectId, key.projectId),
            eq(s.logObjects.attemptId, key.attemptId),
          ),
        )
        .limit(1),
    );
    return r ? { ...r, members: JSON.parse(r.members) as Member[] } : undefined;
  }

  /**
   * Serves a read from the object when the attempt has one, else from the database. A read that
   * found no rows asks again for the object once: the move may have finished in between.
   */
  async #dispatch<T>(
    key: LogKey,
    fromObject: (rec: ObjectRecord) => Promise<T>,
    fromDb: () => Promise<T>,
    empty: (v: T) => boolean,
  ): Promise<T> {
    const rec = await this.#record(key);
    if (rec) return fromObject(rec);
    const v = await fromDb();
    if (!empty(v)) return v;
    const again = await this.#record(key);
    return again ? fromObject(again) : v;
  }

  // ---- writes: live chunks stay in the database ----

  append(key: LogKey, offset: number, bytes: Uint8Array): Promise<void> {
    return this.#live.append(key, offset, bytes);
  }

  // ---- reads ----

  #pick(rec: ObjectRecord, pred: (m: Member) => boolean): Member[] {
    return rec.members.filter(pred);
  }

  read(key: LogKey, fromOffset = 0): Promise<LogChunk[]> {
    return this.#dispatch(
      key,
      async (rec) => {
        const out: LogChunk[] = [];
        for (const m of this.#pick(rec, (x) => x.l >= fromOffset)) {
          for (const c of await this.#be.member(rec, m)) if (c.offset >= fromOffset) out.push(c);
        }
        return out;
      },
      () => this.#live.read(key, fromOffset),
      (v) => v.length === 0,
    );
  }

  async range(key: LogKey, from: number, to: number): Promise<Buffer> {
    if (to <= from) return Buffer.alloc(0);
    return this.#dispatch(
      key,
      async (rec) => {
        const chunks: LogChunk[] = [];
        for (const m of this.#pick(rec, (x) => x.f < to && x.e > from)) {
          chunks.push(...(await this.#be.member(rec, m)));
        }
        return assembleRange(chunks, from, to);
      },
      () => this.#live.range(key, from, to),
      (v) => v.length === 0,
    );
  }

  async tail(key: LogKey, maxBytes: number): Promise<{ start: number; bytes: Buffer }> {
    const { size } = await this.stat(key);
    const start = Math.max(0, size - maxBytes);
    return { start, bytes: await this.range(key, start, size) };
  }

  stat(key: LogKey): Promise<{ chunks: number; size: number }> {
    return this.#dispatch(
      key,
      (rec) => Promise.resolve({ chunks: rec.chunks, size: rec.size }),
      () => this.#live.stat(key),
      (v) => v.chunks === 0,
    );
  }

  grep(key: LogKey, q: LogGrepQuery): Promise<LogGrepResult> {
    return this.#dispatch(
      key,
      async (rec) => {
        const match = chunkMatcher(q);
        const hits: number[] = [];
        for (const m of this.#pick(rec, (x) => x.l >= q.from)) {
          for (const c of await this.#be.member(rec, m)) {
            if (c.offset < q.from || !match(c.bytes.toString("utf8"))) continue;
            hits.push(c.offset);
            if (hits.length >= q.limit) return { hits, next: c.offset + 1 };
          }
        }
        return { hits, next: null };
      },
      () => this.#live.grep(key, q),
      (v) => v.hits.length === 0 && v.next === null,
    );
  }

  // ---- deletes ----

  async deleteAttempt(key: LogKey): Promise<void> {
    await this.#live.deleteAttempt(key);
    const rec = await this.#record(key);
    if (!rec) return;
    // The object first: a crash leaves a row that names a missing object (a retry removes it),
    // never an object nothing points to.
    await this.#be.s3.delete(rec.objectKey);
    await this.#db.orm.delete(s.logObjects).where(eq(s.logObjects.attemptId, key.attemptId));
  }

  async deleteProject(orgId: string, projectId: string): Promise<void> {
    await this.#live.deleteProject(orgId, projectId);
    const rows = await this.#db.run((h) =>
      h.orm
        .select({ attemptId: s.logObjects.attemptId, objectKey: s.logObjects.objectKey })
        .from(s.logObjects)
        .where(and(eq(s.logObjects.orgId, orgId), eq(s.logObjects.projectId, projectId))),
    );
    for (const r of rows) {
      await this.#be.s3.delete(r.objectKey);
      await this.#db.orm.delete(s.logObjects).where(eq(s.logObjects.attemptId, r.attemptId));
    }
  }

  async orgBytes(orgId: string): Promise<number> {
    const live = await this.#live.orgBytes(orgId);
    // From the sizes recorded on the attempts: the bucket is never listed.
    const [row] = await this.#db.run((h) =>
      h.orm
        .select({ n: sql<number>`coalesce(sum(${s.logObjects.storedBytes}), 0)`.mapWith(Number) })
        .from(s.logObjects)
        .where(eq(s.logObjects.orgId, orgId)),
    );
    return live + Number(row?.n ?? 0);
  }

  async flush(): Promise<void> {}
}

// ---- compaction ----

export type CompactOutcome = "moved" | "finished" | "already" | "empty" | "changed";

/** The rows of an attempt in `log_chunks`, in offset order, a page at a time. */
async function* dbChunks(db: Db, key: LogKey): AsyncGenerator<LogChunk> {
  let from = 0;
  for (;;) {
    const page = await db.run((h) =>
      h.orm
        .select({ offset: s.logChunks.offset, bytes: s.logChunks.bytes })
        .from(s.logChunks)
        .where(
          and(
            eq(s.logChunks.orgId, key.orgId),
            eq(s.logChunks.projectId, key.projectId),
            eq(s.logChunks.attemptId, key.attemptId),
            sql`${s.logChunks.offset} >= ${from}`,
          ),
        )
        .orderBy(asc(s.logChunks.offset))
        .limit(PAGE_CHUNKS),
    );
    if (page.length === 0) return;
    yield* page;
    from = (page.at(-1)?.offset ?? from) + 1;
  }
}

/** Builds the object from chunks in offset order: gzip members of JSON lines, and their index. */
export async function buildObject(
  source: AsyncIterable<LogChunk>,
  memberBytes: number,
): Promise<{
  body: Buffer;
  members: Member[];
  chunks: number;
  size: number;
  storedBytes: number;
}> {
  const parts: Buffer[] = [];
  const members: Member[] = [];
  let at = 0;
  let chunks = 0;
  let size = 0;
  let storedBytes = 0;
  let lines: string[] = [];
  let pending = 0;
  let cur: { f: number; l: number; e: number } | undefined;
  const closeMember = (): void => {
    if (!cur) return;
    const gz = gzipSync(Buffer.from(lines.join(""), "utf8"));
    members.push({ ...cur, s: at, n: gz.length });
    parts.push(gz);
    at += gz.length;
    lines = [];
    pending = 0;
    cur = undefined;
  };
  for await (const c of source) {
    const end = c.offset + c.bytes.length;
    lines.push(`${JSON.stringify({ o: c.offset, b: c.bytes.toString("base64") })}\n`);
    cur = cur
      ? { f: cur.f, l: c.offset, e: Math.max(cur.e, end) }
      : { f: c.offset, l: c.offset, e: end };
    pending += c.bytes.length;
    chunks += 1;
    size = Math.max(size, end);
    storedBytes += c.bytes.length;
    if (pending >= memberBytes) closeMember();
  }
  closeMember();
  return { body: Buffer.concat(parts), members, chunks, size, storedBytes };
}

async function attemptInfo(
  db: Db,
  key: LogKey,
): Promise<{ runId: string; finishedAt: number | null } | undefined> {
  const [r] = await db.run((h) =>
    h.orm
      .select({ runId: s.jobs.runId, finishedAt: s.jobAttempts.finishedAt })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(
        and(
          eq(s.jobAttempts.id, key.attemptId),
          eq(s.jobAttempts.orgId, key.orgId),
          eq(s.jobAttempts.projectId, key.projectId),
        ),
      )
      .limit(1),
  );
  return r;
}

/** Deletes the rows of an attempt only while they are still what the record says. */
async function deleteRowsIfUnchanged(
  db: Db,
  key: LogKey,
  want: { chunks: number; size: number },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const now = await new DbLogStore(tx).stat(key);
    if (now.chunks === 0) return true;
    if (now.chunks !== want.chunks || now.size !== want.size) return false;
    await new DbLogStore(tx).deleteAttempt(key);
    return true;
  });
}

/**
 * Moves one finished attempt's log to the bucket. Idempotent, and the finish of an interrupted
 * move: an object already recorded for rows that still match is verified and the rows are deleted.
 * Rows that changed since (a late chunk) are written again as a new object over the old one.
 */
export async function compactAttempt(
  db: Db,
  be: BucketBackend,
  key: LogKey,
): Promise<CompactOutcome> {
  const live = new DbLogStore(db);
  const have = await live.stat(key);
  const [rec] = await db.run((h) =>
    h.orm
      .select()
      .from(s.logObjects)
      .where(
        and(
          eq(s.logObjects.orgId, key.orgId),
          eq(s.logObjects.projectId, key.projectId),
          eq(s.logObjects.attemptId, key.attemptId),
        ),
      )
      .limit(1),
  );
  if (have.chunks === 0) return rec ? "already" : "empty";
  if (rec && rec.chunks === have.chunks && rec.size === have.size) {
    // Written and recorded, rows not yet deleted: verify the object before they go.
    const head = await be.s3.head(rec.objectKey);
    if (head && head.size === rec.objectBytes) {
      return (await deleteRowsIfUnchanged(db, key, have)) ? "finished" : "changed";
    }
  }
  const info = await attemptInfo(db, key);
  if (!info) return "empty";
  const runId = info.runId;
  const objectKey = objectKeyOf(key, runId);
  // Rows that arrived after an earlier move (a late chunk) join the chunks already in the object;
  // the first write at an offset wins, as everywhere else.
  const source: AsyncIterable<LogChunk> = rec
    ? (async function* () {
        const old = await new BucketLogStore(db, be).read(key);
        const seen = new Set(old.map((c) => c.offset));
        const all = [...old];
        for await (const c of dbChunks(db, key)) if (!seen.has(c.offset)) all.push(c);
        yield* all.sort((x, y) => x.offset - y.offset);
      })()
    : dbChunks(db, key);
  const built = await buildObject(source, be.memberBytes);
  const sha = createHash("sha256").update(built.body).digest("hex");
  const md5 = createHash("md5").update(built.body).digest("hex");
  await be.s3.put(objectKey, built.body);
  await be.opts.afterWrite?.();
  // Verify what the bucket holds: its size, and its ETag when that is a plain MD5 (not multipart).
  const head = await be.s3.head(objectKey);
  if (!head || head.size !== built.body.length) {
    throw new Error("the bucket does not hold the log object that was just written");
  }
  if (head.etag && /^[0-9a-f]{32}$/.test(head.etag) && head.etag !== md5) {
    throw new Error("the bucket's copy of the log object does not match what was written");
  }
  const values = {
    orgId: key.orgId,
    projectId: key.projectId,
    attemptId: key.attemptId,
    objectKey,
    chunks: built.chunks,
    size: built.size,
    storedBytes: built.storedBytes,
    objectBytes: built.body.length,
    sha256: sha,
    members: JSON.stringify(built.members),
    // The retention clock is the attempt's end, so a log moved late does not live longer.
    createdAt: info.finishedAt ?? Date.now(),
  };
  await db.transaction(async (tx) => {
    await tx.orm
      .insert(s.logObjects)
      .values(values)
      .onConflictDoUpdate({ target: s.logObjects.attemptId, set: values });
  });
  await be.opts.afterRecord?.();
  return (await deleteRowsIfUnchanged(db, key, have)) ? "moved" : "changed";
}

// ---- sweeper ----

/** Finished attempts that still have rows in `log_chunks`, after `afterId`. */
export function listCompactable(
  db: Db,
  o: { finishedBefore: number; afterId: string; limit: number },
): Promise<LogKey[]> {
  return db.run((h) =>
    h.orm
      .select({
        orgId: s.jobAttempts.orgId,
        projectId: s.jobAttempts.projectId,
        attemptId: s.jobAttempts.id,
      })
      .from(s.jobAttempts)
      .where(
        and(
          inArray(s.jobAttempts.state, [...FINISHED_STATES]),
          lt(s.jobAttempts.finishedAt, o.finishedBefore),
          gt(s.jobAttempts.id, o.afterId),
          sql`exists (select 1 from ${s.logChunks} where ${s.logChunks.attemptId} = ${s.jobAttempts.id})`,
        ),
      )
      .orderBy(asc(s.jobAttempts.id))
      .limit(o.limit),
  );
}

/** How many finished attempts still have rows in the database. */
export async function countCompactable(db: Db, finishedBefore: number): Promise<number> {
  const [r] = await db.run((h) =>
    h.orm
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(s.jobAttempts)
      .where(
        and(
          inArray(s.jobAttempts.state, [...FINISHED_STATES]),
          lt(s.jobAttempts.finishedAt, finishedBefore),
          sql`exists (select 1 from ${s.logChunks} where ${s.logChunks.attemptId} = ${s.jobAttempts.id})`,
        ),
      ),
  );
  return Number(r?.n ?? 0);
}

export type SweepResult = {
  scanned: number;
  moved: number;
  failed: number;
  /** Whether another page of finished attempts remains. */
  more: boolean;
  bytes: number;
  errors: string[];
};

/** Compacts up to `limit` finished attempts. `graceMs` leaves a late chunk time to arrive. */
export async function sweepFinished(
  db: Db,
  be: BucketBackend,
  o: { now: number; graceMs: number; limit: number; afterId?: string },
): Promise<SweepResult & { lastId: string }> {
  const keys = await listCompactable(db, {
    finishedBefore: o.now - o.graceMs,
    afterId: o.afterId ?? "",
    limit: o.limit,
  });
  const out: SweepResult & { lastId: string } = {
    scanned: 0,
    moved: 0,
    failed: 0,
    more: keys.length >= o.limit,
    bytes: 0,
    errors: [],
    lastId: o.afterId ?? "",
  };
  for (const key of keys) {
    out.scanned += 1;
    out.lastId = key.attemptId;
    try {
      const before = await new DbLogStore(db).stat(key);
      const r = await compactAttempt(db, be, key);
      if (r === "moved" || r === "finished") {
        out.moved += 1;
        out.bytes += before.size;
      } else if (r === "changed") out.failed += 1;
    } catch (err) {
      out.failed += 1;
      if (out.errors.length < 20) {
        out.errors.push(`${key.attemptId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return out;
}

/** Deletes the objects of attempts whose log was moved before `cutoff`, `limit` at a time. */
export async function expireObjects(
  db: Db,
  be: BucketBackend,
  o: { cutoff: number; limit: number },
): Promise<number> {
  const rows = await db.run((h) =>
    h.orm
      .select({ attemptId: s.logObjects.attemptId, objectKey: s.logObjects.objectKey })
      .from(s.logObjects)
      .where(lt(s.logObjects.createdAt, o.cutoff))
      .orderBy(asc(s.logObjects.createdAt))
      .limit(o.limit),
  );
  for (const r of rows) {
    await be.s3.delete(r.objectKey);
    await db.orm.delete(s.logObjects).where(eq(s.logObjects.attemptId, r.attemptId));
  }
  return rows.length;
}
