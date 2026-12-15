// Ingest pause (#1023). `instance_db_copy` fails when a copied table is written during the copy, and
// drain stops attempts but not ingest. While paused: the GitHub webhook endpoint answers 503 and
// writes nothing, the poller skips its polls, and the audit checkpointer and anchor export wait.
// Unlike the drain, the state is persisted (one instance-scope settings row), so a restart, and the
// first boot on Postgres after a copy, comes up still paused until the operator resumes.
import type { Db } from "../db";
import { getStoredSetting, putStoredSetting, type SettingTarget } from "../db/repos/settings";

export const INGEST_PAUSE_KEY = "ingest_pause";
/** The last pause window ({since, until}), kept after a resume so a redelivery can be continued. */
export const INGEST_LAST_PAUSE_KEY = "ingest_last_pause";
const TARGET: SettingTarget = { kind: "instance", id: "", orgId: null };
/** How long a read of the stored flag is believed: another process's change shows up within this. */
export const INGEST_PAUSE_TTL_MS = 2_000;

export type IngestPauseSnapshot = { paused: boolean; since: number | null; reason: string | null };

const OFF: IngestPauseSnapshot = { paused: false, since: null, reason: null };

function parseStored(v: unknown): IngestPauseSnapshot {
  if (!v || typeof v !== "object") return OFF;
  const o = v as { since?: unknown; reason?: unknown };
  return {
    paused: true,
    since: typeof o.since === "number" ? o.since : 0,
    reason: typeof o.reason === "string" ? o.reason : "",
  };
}

/**
 * Reads the stored flag through a short cache. A failed read fails closed for writers only in the
 * sense that it keeps the last known value: a database that cannot be read cannot be written either.
 */
export class IngestPause {
  #snap: IngestPauseSnapshot = OFF;
  #at = 0;
  readonly #listeners = new Set<() => void>();

  /** Called after a resume in this process (the poller catches up at once). */
  onResume(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async snapshot(db: Db, now: number = Date.now()): Promise<IngestPauseSnapshot> {
    if (now - this.#at < INGEST_PAUSE_TTL_MS && this.#at !== 0) return this.#snap;
    try {
      const row = await getStoredSetting(db, TARGET, INGEST_PAUSE_KEY);
      this.#snap = row ? parseStored(row.value) : OFF;
      this.#at = now;
    } catch {
      // keep the last value
    }
    return this.#snap;
  }

  async paused(db: Db): Promise<boolean> {
    return (await this.snapshot(db)).paused;
  }

  /**
   * Whether a last-used stamp may be written now (#1026). A fresh read, never the cached flag: a
   * stamp that lands in the window before the cache expires would fail a copy. A failed read answers
   * false (skip), since a stamp is best effort and an unreadable database cannot take it anyway.
   */
  async mayTouch(db: Db): Promise<boolean> {
    try {
      const row = await getStoredSetting(db, TARGET, INGEST_PAUSE_KEY);
      return !(row && parseStored(row.value).paused);
    } catch {
      return false;
    }
  }

  /** The start of the most recent pause that ended (null when none): a redelivery window anchor. */
  async lastPauseSince(db: Db): Promise<number | null> {
    const row = await getStoredSetting(db, TARGET, INGEST_LAST_PAUSE_KEY);
    const v = row?.value as { since?: unknown } | undefined;
    return v && typeof v.since === "number" ? v.since : null;
  }

  /** Pausing twice keeps the first time and reason. */
  async pause(db: Db, reason: string, by: string, now: number): Promise<IngestPauseSnapshot> {
    const cur = await this.snapshot(db, 0);
    if (cur.paused) return cur;
    await putStoredSetting(db, TARGET, INGEST_PAUSE_KEY, { since: now, reason }, by, now);
    this.#snap = { paused: true, since: now, reason };
    this.#at = Date.now();
    return this.#snap;
  }

  /** Returns the snapshot that was in force (for the redelivery window), then clears it. */
  async resume(db: Db, by: string, now: number): Promise<IngestPauseSnapshot> {
    const was = await this.snapshot(db, 0);
    if (!was.paused) return was;
    await putStoredSetting(
      db,
      TARGET,
      INGEST_LAST_PAUSE_KEY,
      { since: was.since ?? 0, until: now },
      by,
      now,
    );
    await putStoredSetting(db, TARGET, INGEST_PAUSE_KEY, undefined, by, now);
    this.#snap = OFF;
    this.#at = Date.now();
    for (const fn of this.#listeners) {
      try {
        fn();
      } catch {
        // a listener's failure never undoes a resume
      }
    }
    return was;
  }

  /** Forgets the cache (tests, and a fresh boot in one process). */
  reset(): void {
    this.#snap = OFF;
    this.#at = 0;
    this.#listeners.clear();
  }
}

/** The process's own state: the webhook handler, poller, checkpointer, exporter and ops share it. */
export const processIngest = new IngestPause();
