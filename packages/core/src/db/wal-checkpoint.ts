// WAL upkeep (#1009). SQLite's own auto-checkpoint is PASSIVE: it cannot reset the log while any
// reader holds an older snapshot, and the file never shrinks by itself. On a busy instance the
// WAL grew about 1.5 GB an hour until the volume was full. This runs a checkpoint on a timer,
// escalates to TRUNCATE when the file is over a threshold, and logs what it finds.
import { statSync } from "node:fs";
import { sql } from "drizzle-orm";
import { DIALECT } from "./dialect";
import type { Db } from "./index";
import { BUSY_TIMEOUT_MS } from "./sqlite-wal";

export const MiB = 1024 * 1024;
/** Wait for readers this long on a TRUNCATE. The call is synchronous, so it stalls the event loop. */
export const TRUNCATE_BUSY_MS = 2_000;
/** Rounds over the threshold in a row before a starvation warning. */
export const STARVED_ROUNDS = 3;
/** How often a healthy round is logged. */
const LOG_EVERY_ROUNDS = 30;

export type WalConfig = { intervalSeconds: number; truncateMb: number; journalLimitMb: number };

export type WalRound = {
  busy: boolean;
  logFrames: number;
  checkpointedFrames: number;
  walBytes: number;
  truncated: boolean;
  error?: string;
};

export function walBytes(path: string): number {
  try {
    return statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
}

type CheckpointRow = { busy: number; log: number; checkpointed: number };

function checkpoint(db: Db, mode: "PASSIVE" | "TRUNCATE"): CheckpointRow {
  const rows = db.orm.all(sql.raw(`PRAGMA wal_checkpoint(${mode})`)) as unknown;
  const r = (Array.isArray(rows) ? rows[0] : undefined) as
    Record<string, number> | number[] | undefined;
  if (!r) return { busy: 0, log: 0, checkpointed: 0 };
  if (Array.isArray(r)) return { busy: r[0] ?? 0, log: r[1] ?? 0, checkpointed: r[2] ?? 0 };
  return { busy: r.busy ?? 0, log: r.log ?? 0, checkpointed: r.checkpointed ?? 0 };
}

/** Sets `journal_size_limit` (bytes the WAL file is truncated back to after a reset). */
export function setJournalSizeLimit(db: Db, mb: number): void {
  db.orm.run(sql.raw(`PRAGMA journal_size_limit = ${Math.trunc(mb) * MiB}`));
}

/**
 * One round: PASSIVE, then TRUNCATE when the WAL is over the threshold. Never throws. It holds the
 * write gate (`db.exclusive`, no BEGIN), so it waits for an open transaction instead of running
 * inside it, and no repo call starts while it works (#1011).
 */
export async function walRound(db: Db, path: string, cfg: WalConfig): Promise<WalRound> {
  const out: WalRound = {
    busy: false,
    logFrames: 0,
    checkpointedFrames: 0,
    walBytes: 0,
    truncated: false,
  };
  try {
    await db.exclusive(() => roundLocked(db, path, cfg, out));
  } catch (e) {
    out.error = String((e as Error).message ?? e);
    out.walBytes = walBytes(path);
  }
  return out;
}

function roundLocked(db: Db, path: string, cfg: WalConfig, out: WalRound): void {
  try {
    let r = checkpoint(db, "PASSIVE");
    out.busy = r.busy === 1;
    out.logFrames = r.log;
    out.checkpointedFrames = r.checkpointed;
    out.walBytes = walBytes(path);
    if (out.walBytes > cfg.truncateMb * MiB) {
      db.orm.run(sql.raw(`PRAGMA busy_timeout = ${TRUNCATE_BUSY_MS}`));
      try {
        r = checkpoint(db, "TRUNCATE");
      } finally {
        db.orm.run(sql.raw(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`));
      }
      out.busy = r.busy === 1;
      out.logFrames = r.log;
      out.checkpointedFrames = r.checkpointed;
      out.walBytes = walBytes(path);
      out.truncated = r.busy === 0;
    }
  } catch (e) {
    out.error = String((e as Error).message ?? e);
    out.walBytes = walBytes(path);
  }
}

/** Starts the timer. Returns a stop function. A no-op on Postgres and for `:memory:`. */
export function startWalCheckpointer(
  db: Db,
  path: string,
  read: () => Promise<WalConfig>,
  log: (line: string) => void,
): () => void {
  if (DIALECT !== "sqlite" || path === ":memory:") return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = 0;
  let rounds = 0;
  const tick = async (): Promise<void> => {
    let cfg: WalConfig = { intervalSeconds: 60, truncateMb: 1024, journalLimitMb: 256 };
    try {
      cfg = await read();
    } catch (e) {
      log(`wal: reading settings failed, using defaults: ${String(e)}`);
    }
    if (!stopped && cfg.intervalSeconds > 0) {
      try {
        await db.exclusive(() => setJournalSizeLimit(db, cfg.journalLimitMb));
      } catch {}
      const r = await walRound(db, path, cfg);
      rounds++;
      const overNow = r.walBytes > cfg.truncateMb * MiB;
      // A failed round says nothing about readers, so it neither adds to nor resets the count.
      if (!r.error) over = overNow ? over + 1 : 0;
      const line = `wal: ${(r.walBytes / MiB).toFixed(1)} MiB, busy ${r.busy}, log ${r.logFrames}, checkpointed ${r.checkpointedFrames}${r.truncated ? ", truncated" : ""}${r.error ? `, error ${r.error}` : ""}`;
      if (over >= STARVED_ROUNDS) {
        log(
          `WARNING ${line}; over ${cfg.truncateMb} MiB for ${over} rounds, a long reader is blocking checkpoints`,
        );
      } else if (r.error || r.truncated || rounds % LOG_EVERY_ROUNDS === 1) {
        log(line);
      }
    }
    if (!stopped) {
      timer = setTimeout(() => void tick(), Math.max(10, cfg.intervalSeconds || 60) * 1000);
      timer.unref();
    }
  };
  timer = setTimeout(() => void tick(), 5_000);
  timer.unref();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
