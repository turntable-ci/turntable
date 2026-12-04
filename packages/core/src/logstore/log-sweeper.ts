// The background sweep of the disk and s3 log adapters (#1012). It runs once at boot and then on a
// timer, and a failure is logged and retried on the next tick.
//   disk: marks attempts the database says are over (the server may have crashed before `finish`),
//         then applies `log_retention_days` and the `log_max_bytes` cap, finished attempts only.
//   s3:   uploads the spools a crash or an outage left (a boot sweeper completes interrupted
//         moves), then deletes objects older than `log_retention_days`.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db";
import { FINISHED_STATES } from "../db/job-state";
import * as s from "../db/schema";
import { DiskLogStore } from "./disk-store";
import { S3LogStore } from "./s3-store";
import type { LogKey, LogStore } from "./types";

const DAY_MS = 86_400_000;

export type LogSweeperOptions = {
  retentionDays: () => Promise<number>;
  maxBytes: () => Promise<number>;
  intervalMs?: number | undefined;
  now?: (() => number) | undefined;
  log?: ((message: string) => void) | undefined;
};

export type LogSweeper = { runOnce(): Promise<void>; stop(): void };

/** Whether the attempt is over (or gone), so its log can no longer grow. */
export async function attemptIsOver(db: Db, key: LogKey): Promise<boolean> {
  const [r] = await db.run((h) =>
    h.orm
      .select({ state: s.jobAttempts.state })
      .from(s.jobAttempts)
      .where(and(eq(s.jobAttempts.id, key.attemptId), eq(s.jobAttempts.orgId, key.orgId)))
      .limit(1),
  );
  return !r || (FINISHED_STATES as readonly string[]).includes(r.state);
}

/** Whether the adapter has anything to sweep (clickhouse and sqlite expire their own data). */
export function needsSweeper(store: LogStore): boolean {
  return store instanceof DiskLogStore || store instanceof S3LogStore;
}

export function startLogSweeper(db: Db, store: LogStore, o: LogSweeperOptions): LogSweeper {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  let token: string | undefined;
  let running: Promise<void> | undefined;
  const tick = async (): Promise<void> => {
    const days = await o.retentionDays();
    if (store instanceof DiskLogStore) {
      for (const a of await store.scan()) {
        if (a.finishedAt === undefined && (await attemptIsOver(db, a.key)))
          await store.finish(a.key);
      }
      const r = await store.sweep({
        now: now(),
        retentionMs: days * DAY_MS,
        maxBytes: await o.maxBytes(),
      });
      if (r.removed > 0) log(`removed ${r.removed} finished log(s), ${r.bytes} bytes (rotation)`);
    } else if (store instanceof S3LogStore) {
      const r = await store.recover((k) => attemptIsOver(db, k));
      if (r.uploaded > 0) log(`uploaded ${r.uploaded} finished log(s) to the bucket`);
      for (const e of r.errors.slice(0, 3)) log(`could not upload a log: ${e}`);
      const x = await store.expire({ cutoff: now() - days * DAY_MS, pages: 5, token });
      token = x.next;
      if (x.deleted > 0) log(`deleted ${x.deleted} log object(s) past ${days} days`);
    }
  };
  const runOnce = (): Promise<void> => {
    running ??= tick()
      .catch((err) => log(`log sweep failed: ${err instanceof Error ? err.message : err}`))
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
