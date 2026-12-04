// Frees `log_chunks` after a move to another adapter (#1018). A row is deleted only when the
// adapter is proven to hold the same log: same chunk count and size, checked once to decide and
// again right before the delete, for an attempt that is over. When the adapter holds MORE than the
// database (the cutover, where new chunks went to the adapter) the attempt is reported `diverged`
// and left alone, as is every attempt whose copy is missing or differs. Nothing here deletes
// from the adapter.
import type { Db } from "../db";
import { deleteChunksBelow, listLoggedAttempts } from "../db/repos/log-migrate";
import { DbLogStore } from "./db-store";
import { attemptIsOver } from "./log-sweeper";
import type { LogKey, LogStore } from "./types";

export type LogReclaimResult = {
  /** Attempts looked at in this call. */
  examined: number;
  /** Attempts whose rows were deleted. */
  reclaimed: number;
  /** Rows deleted. */
  chunks: number;
  /** Bytes in the deleted rows. */
  bytes: number;
  /** Attempts skipped because they are not over. */
  running: number;
  /** Attempt ids the adapter does not hold (capped). */
  missing: string[];
  /** Attempt ids whose copy has fewer chunks or bytes than the database (capped). */
  differs: string[];
  /** Attempt ids the adapter holds more of than the database (capped). */
  diverged: string[];
  /** Pass as `after` to continue; null when the walk reached the end. */
  next: string | null;
};

const ATTEMPT_PAGE = 100;
const MAX_IDS = 50;

type Verdict = "equal" | "gone" | "missing" | "differs" | "diverged";

function compare(
  db: { chunks: number; size: number },
  target: { chunks: number; size: number },
): Verdict {
  if (target.chunks === db.chunks && target.size === db.size) return "equal";
  if (target.chunks === 0) return "missing";
  if (target.chunks >= db.chunks && target.size >= db.size) return "diverged";
  return "differs";
}

export async function reclaimLogs(
  db: Db,
  target: LogStore,
  o: { limit: number; after?: string | undefined },
): Promise<LogReclaimResult> {
  if (target.kind === "sqlite") throw new Error("the target adapter is the database itself");
  const local = new DbLogStore(db);
  const out: LogReclaimResult = {
    examined: 0,
    reclaimed: 0,
    chunks: 0,
    bytes: 0,
    running: 0,
    missing: [],
    differs: [],
    diverged: [],
    next: null,
  };
  let after = o.after ?? "";
  const note = (list: string[], id: string): void => {
    if (list.length < MAX_IDS) list.push(id);
  };
  for (;;) {
    const room = o.limit - out.examined;
    if (room <= 0) {
      out.next = after;
      return out;
    }
    const page = await listLoggedAttempts(db, 0, after, Math.min(ATTEMPT_PAGE, room), true);
    if (page.length === 0) return out;
    for (const key of page) {
      out.examined += 1;
      after = key.attemptId;
      await reclaimOne(key);
    }
  }

  async function reclaimOne(key: LogKey): Promise<void> {
    const id = key.attemptId;
    if (!(await attemptIsOver(db, key))) {
      out.running += 1;
      return;
    }
    // First look: decide.
    const first = await verdict();
    if (first.verdict === "gone") return;
    if (first.verdict !== "equal") return record(first.verdict, id);
    // Second look, right before the delete: the database, then the adapter, then the attempt.
    const second = await verdict();
    if (second.verdict === "gone") return;
    if (second.verdict !== "equal") return record(second.verdict, id);
    if (!(await attemptIsOver(db, key))) {
      out.running += 1;
      return;
    }
    const removed = await deleteChunksBelow(db, key, second.dbSize);
    out.reclaimed += 1;
    out.chunks += removed;
    out.bytes += second.dbSize;

    async function verdict(): Promise<{ verdict: Verdict; dbSize: number }> {
      const mine = await local.stat(key);
      if (mine.chunks === 0) return { verdict: "gone", dbSize: 0 };
      const theirs = await target.durableStat(key);
      return { verdict: compare(mine, theirs), dbSize: mine.size };
    }
  }

  function record(v: Verdict, id: string): void {
    if (v === "missing") note(out.missing, id);
    else if (v === "differs") note(out.differs, id);
    else if (v === "diverged") note(out.diverged, id);
  }
}
