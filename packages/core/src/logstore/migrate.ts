// Copies recent logs between any two adapters (#717, #1012): by default from `log_chunks` into the
// configured adapter. Attempts come from the database, in id order, so any source can be walked
// with its own `stat` and `read`. Safe to run again: an attempt whose store copy already has the same chunk count and size is skipped, and a
// partly copied one is completed: only the offsets the store lacks are written.
// Verification compares chunk count and size per attempt after the copy is flushed.
import type { Db } from "../db";
import { listLoggedAttempts, readLogChunkPage } from "../db/repos/log-migrate";
import { DbLogStore } from "./db-store";
import { attemptIsOver } from "./log-sweeper";
import type { LogKey, LogStore } from "./types";

export type LogMigrationResult = {
  attempts: number;
  copied: number;
  skipped: number;
  chunks: number;
  bytes: number;
  verified: number;
  mismatches: string[];
  /** Pass as `after` to continue when the batch hit its `limit`; null when it reached the end. */
  next: string | null;
};

const PAGE_CHUNKS = 200;
const ATTEMPT_PAGE = 100;
const MAX_MISMATCHES = 50;
export const DEFAULT_CONCURRENCY = 8;

export async function migrateLogs(
  db: Db,
  store: LogStore,
  o: {
    days: number;
    now: number;
    /** The source adapter. Default: `log_chunks` in the database. */
    from?: LogStore | undefined;
    /** Most attempts looked at in this call. Default: all of them. */
    limit?: number | undefined;
    /** Continue after this attempt id. */
    after?: string | undefined;
    /** Attempts copied at once. Default 8. */
    concurrency?: number | undefined;
  },
): Promise<LogMigrationResult> {
  const src = o.from ?? new DbLogStore(db);
  const budget = o.limit ?? Number.POSITIVE_INFINITY;
  const since = o.now - o.days * 86_400_000;
  const out: LogMigrationResult = {
    attempts: 0,
    copied: 0,
    skipped: 0,
    chunks: 0,
    bytes: 0,
    verified: 0,
    mismatches: [],
    next: null,
  };
  const concurrency = Math.max(1, o.concurrency ?? DEFAULT_CONCURRENCY);
  let after = o.after ?? "";
  for (;;) {
    const room = budget - out.attempts;
    if (room <= 0) {
      out.next = after;
      break;
    }
    const page = await listLoggedAttempts(
      db,
      since,
      after,
      Math.min(ATTEMPT_PAGE, room),
      src.kind === "sqlite",
    );
    if (page.length === 0) break;
    // Attempts of a page run `concurrency` at a time. The cursor only moves over the leading run of
    // attempts that finished, so a failure never skips an attempt: the next call retries from it.
    // Each attempt reports its own counts; only the leading run is added to the result, so the
    // totals never include an attempt past `next` (the next call copies and counts it).
    const done: (AttemptCounts | undefined)[] = new Array(page.length).fill(undefined);
    let nextIdx = 0;
    const fail: { first?: { idx: number; err: unknown } } = {};
    const stopped = (): boolean => fail.first !== undefined;
    const worker = async (): Promise<void> => {
      while (!stopped()) {
        const idx = nextIdx++;
        const key = page[idx];
        if (!key) return;
        try {
          done[idx] = await copyAttempt(db, src, store, key);
        } catch (err) {
          if (!fail.first || idx < fail.first.idx) fail.first = { idx, err };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, page.length) }, worker));
    const lead = done.findIndex((d) => d === undefined);
    const upto = lead === -1 ? page.length : lead;
    for (const d of done.slice(0, upto)) addCounts(out, d as AttemptCounts);
    out.attempts += upto;
    if (upto > 0) after = (page[upto - 1] as LogKey).attemptId;
    const failed = fail.first;
    if (failed) {
      // Nothing moved in the whole call: surface the error rather than hand back the same cursor
      // forever. A call that made progress returns `next` with the failure in `mismatches`.
      if (out.attempts === 0) throw failed.err;
      const id = (page[failed.idx] as LogKey).attemptId;
      if (out.mismatches.length < MAX_MISMATCHES) {
        out.mismatches.push(
          `${id}: copy failed: ${failed.err instanceof Error ? failed.err.message : String(failed.err)}`,
        );
      }
      out.next = after;
      break;
    }
  }
  return out;
}

type AttemptCounts = {
  copied: number;
  skipped: number;
  chunks: number;
  bytes: number;
  verified: number;
  mismatch?: string;
};

function addCounts(out: LogMigrationResult, c: AttemptCounts): void {
  out.copied += c.copied;
  out.skipped += c.skipped;
  out.chunks += c.chunks;
  out.bytes += c.bytes;
  out.verified += c.verified;
  if (c.mismatch && out.mismatches.length < MAX_MISMATCHES) out.mismatches.push(c.mismatch);
}

/** Copies one attempt and returns what it did. Counts are sums, so the order does not matter. */
async function copyAttempt(
  db: Db,
  src: LogStore,
  store: LogStore,
  key: LogKey,
): Promise<AttemptCounts> {
  const c: AttemptCounts = { copied: 0, skipped: 0, chunks: 0, bytes: 0, verified: 0 };
  const want = await src.stat(key);
  // An attempt the source does not hold (another adapter walks every attempt) has nothing to copy.
  if (want.chunks === 0) {
    c.skipped = 1;
    return c;
  }
  const have = await store.stat(key);
  if (have.chunks === want.chunks && have.size === want.size) {
    if (await attemptIsOver(db, key)) await store.finish(key);
    c.skipped = 1;
    c.verified = 1;
    return c;
  }
  // A partly copied attempt skips the offsets the store already has: the table keeps a second
  // write at an offset as a second row, so copying them again would count them twice.
  const present = new Set<number>();
  if (have.chunks > 0) for (const ch of await store.read(key)) present.add(ch.offset);
  let from = 0;
  // The database is read a page at a time; another adapter's log is read once and cut here.
  const all = src.kind === "sqlite" ? undefined : await src.read(key);
  for (;;) {
    const chunks = all
      ? all.filter((x) => x.offset >= from).slice(0, PAGE_CHUNKS)
      : await readLogChunkPage(db, key, from, PAGE_CHUNKS);
    if (chunks.length === 0) break;
    for (const ch of chunks) {
      if (present.has(ch.offset)) continue;
      await store.append(key, ch.offset, ch.bytes);
      c.chunks += 1;
      c.bytes += ch.bytes.length;
    }
    from = (chunks.at(-1)?.offset ?? from) + 1;
    // Bound memory: a long log goes in batches.
    await store.flush();
  }
  await store.flush();
  // An ended attempt is complete in the new adapter: let it compact or upload.
  if (await attemptIsOver(db, key)) await store.finish(key);
  c.copied = 1;
  const got = await store.stat(key);
  if (got.chunks === want.chunks && got.size === want.size) c.verified = 1;
  else {
    c.mismatch = `${key.attemptId}: db ${want.chunks} chunks ${want.size} bytes, store ${got.chunks} chunks ${got.size} bytes`;
  }
  return c;
}
