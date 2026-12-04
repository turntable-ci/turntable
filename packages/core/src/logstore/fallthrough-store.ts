// Reads that fall through to `log_chunks` (#1012). An instance that moved off the sqlite store
// still has older attempts in the database until `log_store_migrate` copies them. Writes go to the
// configured adapter; a read that finds nothing there asks the database store for the same
// attempt. A read that fails is never retried on the fallback: an unreachable adapter is an
// error, not an empty log.
import type { LogStore, LogChunk, LogGrepQuery, LogGrepResult, LogKey } from "./types";

export class FallthroughLogStore implements LogStore {
  readonly #primary: LogStore;
  readonly #legacy: LogStore;

  constructor(primary: LogStore, legacy: LogStore) {
    this.#primary = primary;
    this.#legacy = legacy;
  }

  get kind(): LogStore["kind"] {
    return this.#primary.kind;
  }

  append(key: LogKey, offset: number, bytes: Uint8Array): Promise<void> {
    return this.#primary.append(key, offset, bytes);
  }

  async read(key: LogKey, fromOffset = 0): Promise<LogChunk[]> {
    const r = await this.#primary.read(key, fromOffset);
    return r.length > 0 ? r : this.#legacy.read(key, fromOffset);
  }

  async range(key: LogKey, from: number, to: number): Promise<Buffer> {
    const r = await this.#primary.range(key, from, to);
    return r.length > 0 || to <= from ? r : this.#legacy.range(key, from, to);
  }

  async tail(key: LogKey, maxBytes: number): Promise<{ start: number; bytes: Buffer }> {
    const r = await this.#primary.tail(key, maxBytes);
    return r.bytes.length > 0 ? r : this.#legacy.tail(key, maxBytes);
  }

  /** The configured adapter only: a copy in the legacy database is not a copy. */
  durableStat(key: LogKey): Promise<{ chunks: number; size: number }> {
    return this.#primary.durableStat(key);
  }

  async stat(key: LogKey): Promise<{ chunks: number; size: number }> {
    const r = await this.#primary.stat(key);
    return r.chunks > 0 ? r : this.#legacy.stat(key);
  }

  async grep(key: LogKey, q: LogGrepQuery): Promise<LogGrepResult> {
    const r = await this.#primary.grep(key, q);
    if (r.hits.length > 0 || r.next !== null) return r;
    // Nothing found and the scan finished: the attempt may simply live in the database.
    return (await this.#primary.stat(key)).chunks > 0 ? r : this.#legacy.grep(key, q);
  }

  async deleteAttempt(key: LogKey): Promise<void> {
    await this.#primary.deleteAttempt(key);
    await this.#legacy.deleteAttempt(key);
  }

  async deleteProject(orgId: string, projectId: string): Promise<void> {
    await this.#primary.deleteProject(orgId, projectId);
    await this.#legacy.deleteProject(orgId, projectId);
  }

  async orgBytes(orgId: string): Promise<number> {
    return (await this.#primary.orgBytes(orgId)) + (await this.#legacy.orgBytes(orgId));
  }

  finish(key: LogKey): Promise<void> {
    return this.#primary.finish(key);
  }

  flush(): Promise<void> {
    return this.#primary.flush();
  }
}
