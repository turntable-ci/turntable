// The `disk` log store (#1012): one append-only file per attempt, `<dir>/<org>/<project>/<attempt>.log`,
// plus a sidecar index (`.idx`, 20 bytes a chunk: offset, position in the file, length) so `range`,
// `tail` and `grep` read only the chunks they need. Chunks go to the file in arrival order, so an
// out-of-order or replayed chunk costs nothing: the index sorts them and the first write at an
// offset wins. The data is written before its index record, so a crash leaves at worst unindexed
// bytes, never an index that points past the file.
//
// `finish` drops a `.fin` marker next to the log. Its mtime is the retention clock, and the sweeper
// only ever removes an attempt that has one (or has been idle for the whole retention), so a
// running attempt is never touched. The s3 adapter uses this store as its spool.
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rmdir,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { chunkMatcher } from "./db-store";
import {
  assembleRange,
  type LogChunk,
  type LogGrepQuery,
  type LogGrepResult,
  type LogKey,
  type LogStore,
} from "./types";

const REC = 20;
const GREP_BATCH = 200;
const MAX_CACHED = 512;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

type Ref = { offset: number; pos: number; len: number };
type Entry = {
  refs: Ref[];
  offsets: Set<number>;
  dataSize: number;
  size: number;
  dirReady: boolean;
  tail: Promise<unknown>;
};

/** One attempt's log on disk, as the sweeper and the spool recovery see it. */
export type DiskAttempt = {
  key: LogKey;
  bytes: number;
  /** When `finish` ran (the marker's mtime), or undefined while the attempt is open. */
  finishedAt: number | undefined;
  /** When the log file was last written. */
  modifiedAt: number;
};

export type DiskSweepResult = { removed: number; bytes: number };

function safe(...parts: string[]): void {
  for (const p of parts) if (!SAFE_ID.test(p)) throw new Error("log path: unsafe id");
}

const missing = (err: unknown): boolean => (err as { code?: string }).code === "ENOENT";

export class DiskLogStore implements LogStore {
  readonly kind = "disk";
  readonly dir: string;
  #cache = new Map<string, Promise<Entry>>();
  // Entries with an append in flight: kept out of eviction so one attempt never has two writers.
  #live = new Map<string, { p: Promise<Entry>; n: number }>();

  constructor(dir: string) {
    this.dir = dir;
  }

  #paths(k: LogKey): { dir: string; log: string; idx: string; fin: string } {
    safe(k.orgId, k.projectId, k.attemptId);
    const dir = join(this.dir, k.orgId, k.projectId);
    const base = join(dir, k.attemptId);
    return { dir, log: `${base}.log`, idx: `${base}.idx`, fin: `${base}.fin` };
  }

  async #load(k: LogKey): Promise<Entry> {
    const p = this.#paths(k);
    const e: Entry = {
      refs: [],
      offsets: new Set(),
      dataSize: 0,
      size: 0,
      dirReady: false,
      tail: Promise.resolve(),
    };
    try {
      e.dataSize = (await stat(p.log)).size;
    } catch (err) {
      if (!missing(err)) throw err;
    }
    let raw = Buffer.alloc(0);
    try {
      raw = await readFile(p.idx);
    } catch (err) {
      if (!missing(err)) throw err;
    }
    // A torn last record (a crash mid-write) is cut off, so the next record starts aligned.
    if (raw.length % REC !== 0) {
      raw = raw.subarray(0, raw.length - (raw.length % REC));
      await truncate(p.idx, raw.length);
    }
    for (let at = 0; at + REC <= raw.length; at += REC) {
      const offset = Number(raw.readBigUInt64LE(at));
      const pos = Number(raw.readBigUInt64LE(at + 8));
      const len = raw.readUInt32LE(at + 16);
      if (e.offsets.has(offset) || pos + len > e.dataSize) continue;
      e.offsets.add(offset);
      e.refs.push({ offset, pos, len });
      e.size = Math.max(e.size, offset + len);
    }
    e.refs.sort((a, b) => a.offset - b.offset);
    return e;
  }

  #entry(k: LogKey): Promise<Entry> {
    const id = `${k.orgId}/${k.projectId}/${k.attemptId}`;
    let p = this.#cache.get(id) ?? this.#live.get(id)?.p;
    if (p) {
      // Most recently used last.
      this.#cache.delete(id);
    } else {
      p = this.#load(k);
      p.catch(() => this.#cache.delete(id));
    }
    this.#cache.set(id, p);
    while (this.#cache.size > MAX_CACHED) {
      const oldest = this.#cache.keys().next().value as string;
      this.#cache.delete(oldest);
    }
    return p;
  }

  #forget(prefix: string): void {
    for (const id of [...this.#cache.keys()])
      if (id === prefix || id.startsWith(`${prefix}/`)) this.#cache.delete(id);
  }

  async #bytesOf(k: LogKey, refs: readonly Ref[]): Promise<LogChunk[]> {
    if (refs.length === 0) return [];
    const fh = await open(this.#paths(k).log, "r");
    try {
      const out: LogChunk[] = [];
      for (const r of refs) {
        const b = Buffer.alloc(r.len);
        if (r.len > 0) await fh.read(b, 0, r.len, r.pos);
        out.push({ offset: r.offset, bytes: b });
      }
      return out;
    } finally {
      await fh.close();
    }
  }

  async append(key: LogKey, offset: number, bytes: Uint8Array): Promise<void> {
    const id = `${key.orgId}/${key.projectId}/${key.attemptId}`;
    const ep = this.#entry(key);
    const live = this.#live.get(id) ?? { p: ep, n: 0 };
    live.n += 1;
    this.#live.set(id, live);
    try {
      await this.#append(key, offset, bytes, await ep);
    } finally {
      live.n -= 1;
      if (live.n === 0 && this.#live.get(id) === live) this.#live.delete(id);
    }
  }

  async #append(key: LogKey, offset: number, bytes: Uint8Array, e: Entry): Promise<void> {
    const run = async (): Promise<void> => {
      if (e.offsets.has(offset)) return;
      const p = this.#paths(key);
      if (!e.dirReady) {
        await mkdir(p.dir, { recursive: true });
        e.dirReady = true;
      }
      const pos = e.dataSize;
      if (bytes.length > 0) await appendFile(p.log, bytes);
      const rec = Buffer.alloc(REC);
      rec.writeBigUInt64LE(BigInt(offset), 0);
      rec.writeBigUInt64LE(BigInt(pos), 8);
      rec.writeUInt32LE(bytes.length, 16);
      await appendFile(p.idx, rec);
      e.dataSize += bytes.length;
      e.offsets.add(offset);
      const ref = { offset, pos, len: bytes.length };
      // Mostly in order: walk back from the end.
      let i = e.refs.length;
      while (i > 0 && (e.refs[i - 1] as Ref).offset > offset) i--;
      e.refs.splice(i, 0, ref);
      e.size = Math.max(e.size, offset + bytes.length);
    };
    // One writer per attempt at a time, so the file position and the index stay in step.
    const next = e.tail.then(run, run);
    e.tail = next.catch(() => {});
    await next;
  }

  async read(key: LogKey, fromOffset = 0): Promise<LogChunk[]> {
    const e = await this.#entry(key);
    return this.#bytesOf(
      key,
      e.refs.filter((r) => r.offset >= fromOffset),
    );
  }

  async range(key: LogKey, from: number, to: number): Promise<Buffer> {
    if (to <= from) return Buffer.alloc(0);
    const e = await this.#entry(key);
    const refs = e.refs.filter((r) => r.offset < to && r.offset + r.len > from);
    return assembleRange(await this.#bytesOf(key, refs), from, to);
  }

  async tail(key: LogKey, maxBytes: number): Promise<{ start: number; bytes: Buffer }> {
    const { size } = await this.stat(key);
    const start = Math.max(0, size - maxBytes);
    return { start, bytes: await this.range(key, start, size) };
  }

  /** The volume is the durable store. */
  durableStat(key: LogKey): Promise<{ chunks: number; size: number }> {
    return this.stat(key);
  }

  async stat(key: LogKey): Promise<{ chunks: number; size: number }> {
    const e = await this.#entry(key);
    return { chunks: e.refs.length, size: e.size };
  }

  async grep(key: LogKey, q: LogGrepQuery): Promise<LogGrepResult> {
    const match = chunkMatcher(q);
    const e = await this.#entry(key);
    const refs = e.refs.filter((r) => r.offset >= q.from);
    const hits: number[] = [];
    for (let i = 0; i < refs.length; i += GREP_BATCH) {
      for (const c of await this.#bytesOf(key, refs.slice(i, i + GREP_BATCH))) {
        if (!match(c.bytes.toString("utf8"))) continue;
        hits.push(c.offset);
        if (hits.length >= q.limit) return { hits, next: c.offset + 1 };
      }
    }
    return { hits, next: null };
  }

  async deleteAttempt(key: LogKey): Promise<void> {
    const p = this.#paths(key);
    this.#forget(`${key.orgId}/${key.projectId}/${key.attemptId}`);
    for (const f of [p.log, p.idx, p.fin]) await rm(f, { force: true });
  }

  async deleteProject(orgId: string, projectId: string): Promise<void> {
    safe(orgId, projectId);
    this.#forget(`${orgId}/${projectId}`);
    await rm(join(this.dir, orgId, projectId), { recursive: true, force: true });
  }

  async orgBytes(orgId: string): Promise<number> {
    safe(orgId);
    let n = 0;
    for (const a of await this.scan(orgId)) n += a.bytes;
    return n;
  }

  /** Marks the attempt over. The marker's mtime starts the retention clock. */
  async finish(key: LogKey): Promise<void> {
    const p = this.#paths(key);
    let logMtime: number;
    try {
      logMtime = (await stat(p.log)).mtimeMs;
    } catch (err) {
      if (missing(err)) return;
      throw err;
    }
    try {
      const f = await stat(p.fin);
      // A chunk that arrived after the marker restarts the clock.
      if (logMtime > f.mtimeMs) await utimes(p.fin, new Date(), new Date());
    } catch (err) {
      if (!missing(err)) throw err;
      await writeFile(p.fin, "");
    }
  }

  async flush(): Promise<void> {}

  /** Bytes and attempts on disk. */
  async usage(): Promise<{ bytes: number; attempts: number }> {
    const all = await this.scan();
    return { bytes: all.reduce((n, a) => n + a.bytes, 0), attempts: all.length };
  }

  /** Whether `finish` has run for the attempt and its log is still here. */
  async isFinished(key: LogKey): Promise<boolean> {
    return stat(this.#paths(key).fin).then(
      () => true,
      () => false,
    );
  }

  /** Every attempt's log on disk (of one org when given), with its size and marker time. */
  async scan(orgId?: string): Promise<DiskAttempt[]> {
    const out: DiskAttempt[] = [];
    const orgs = orgId ? [orgId] : await this.#names(this.dir);
    for (const org of orgs) {
      if (!SAFE_ID.test(org)) continue;
      for (const project of await this.#names(join(this.dir, org))) {
        if (!SAFE_ID.test(project)) continue;
        const dir = join(this.dir, org, project);
        for (const f of await this.#names(dir)) {
          if (!f.endsWith(".log")) continue;
          const attemptId = f.slice(0, -4);
          if (!SAFE_ID.test(attemptId)) continue;
          try {
            const st = await stat(join(dir, f));
            const fin = await stat(join(dir, `${attemptId}.fin`)).catch(() => undefined);
            out.push({
              key: { orgId: org, projectId: project, attemptId },
              bytes: st.size,
              finishedAt: fin?.mtimeMs,
              modifiedAt: st.mtimeMs,
            });
          } catch (err) {
            if (!missing(err)) throw err;
          }
        }
      }
    }
    return out;
  }

  async #names(dir: string): Promise<string[]> {
    try {
      return await readdir(dir);
    } catch (err) {
      if (missing(err)) return [];
      throw err;
    }
  }

  /**
   * Rotation. Removes finished attempts older than `retentionMs`, then, while the total is over
   * `maxBytes` (0 means no cap), the oldest finished ones. An attempt with no marker counts as
   * finished only once it has been idle for the whole retention (the server crashed before it
   * could say so); a running attempt is never removed.
   */
  async sweep(o: { now: number; retentionMs: number; maxBytes: number }): Promise<DiskSweepResult> {
    const all = await this.scan();
    const fin = (a: DiskAttempt): number | undefined =>
      a.finishedAt ?? (o.now - a.modifiedAt >= o.retentionMs ? a.modifiedAt : undefined);
    const result: DiskSweepResult = { removed: 0, bytes: 0 };
    const drop = async (a: DiskAttempt): Promise<void> => {
      await this.deleteAttempt(a.key);
      result.removed += 1;
      result.bytes += a.bytes;
    };
    const kept: { a: DiskAttempt; at: number | undefined }[] = [];
    for (const a of all) {
      const at = fin(a);
      if (at !== undefined && o.now - at > o.retentionMs) await drop(a);
      else kept.push({ a, at });
    }
    if (o.maxBytes > 0) {
      let total = kept.reduce((n, k) => n + k.a.bytes, 0);
      const old = kept
        .filter((k) => k.at !== undefined)
        .sort((x, y) => (x.at as number) - (y.at as number));
      for (const k of old) {
        if (total <= o.maxBytes) break;
        await drop(k.a);
        total -= k.a.bytes;
      }
    }
    if (result.removed > 0) await this.#pruneDirs();
    return result;
  }

  async #pruneDirs(): Promise<void> {
    for (const org of await this.#names(this.dir)) {
      for (const project of await this.#names(join(this.dir, org))) {
        await rmdir(join(this.dir, org, project)).catch(() => {});
      }
      await rmdir(join(this.dir, org)).catch(() => {});
    }
  }
}
