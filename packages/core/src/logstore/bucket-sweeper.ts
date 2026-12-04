// The background sweep of the bucket log store (#1012): it moves finished attempts' logs to the
// bucket (and so completes any move a crash interrupted), then deletes objects past the retention.
// It runs once at boot and then on a timer. A failure is logged and retried on the next tick.
import type { Db } from "../db";
import { expireObjects, sweepFinished, type BucketBackend } from "./bucket-store";

const DAY_MS = 86_400_000;

export type BucketSweeperOptions = {
  /** The current `log_retention_days`. */
  retentionDays: () => Promise<number>;
  intervalMs?: number | undefined;
  /** How long after an attempt finishes its log is left for late chunks. Default 60 s. */
  graceMs?: number | undefined;
  /** Attempts moved per page, and pages per tick. Defaults 25 and 8. */
  pageSize?: number | undefined;
  pages?: number | undefined;
  now?: (() => number) | undefined;
  log?: ((message: string) => void) | undefined;
};

export type BucketSweeper = { runOnce(): Promise<void>; stop(): void };

export function startBucketSweeper(
  db: Db,
  be: BucketBackend,
  o: BucketSweeperOptions,
): BucketSweeper {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  let running: Promise<void> | undefined;
  const tick = async (): Promise<void> => {
    let after = "";
    for (let page = 0; page < (o.pages ?? 8); page++) {
      const r = await sweepFinished(db, be, {
        now: now(),
        graceMs: o.graceMs ?? 60_000,
        limit: o.pageSize ?? 25,
        afterId: after,
      });
      if (r.moved > 0) log(`moved ${r.moved} finished log(s) to the bucket`);
      for (const e of r.errors.slice(0, 3)) log(`could not move a log: ${e}`);
      after = r.lastId;
      if (!r.more) break;
    }
    const days = await o.retentionDays();
    const gone = await expireObjects(db, be, { cutoff: now() - days * DAY_MS, limit: 200 });
    if (gone > 0) log(`deleted ${gone} log object(s) past ${days} days`);
  };
  const runOnce = (): Promise<void> => {
    running ??= tick()
      .catch((err) => log(`log bucket sweep failed: ${err instanceof Error ? err.message : err}`))
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const timer = setInterval(() => void runOnce(), o.intervalMs ?? 60_000);
  timer.unref();
  void runOnce();
  return { runOnce, stop: () => clearInterval(timer) };
}
