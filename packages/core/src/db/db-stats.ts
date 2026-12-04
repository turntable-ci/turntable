// Starts the stats worker (#1011). Same embedding rule as backup.ts: from source the worker is
// the file beside this one; in the compiled binary it is an entrypoint inside the executable.
import type { DbStatsReply } from "./db-stats-worker";
import type { DbStats, DbStatsRequest } from "./db-stats-collect";

export type { DbObjectStat, DbStats } from "./db-stats-collect";

function workerEntry(): string | URL {
  return import.meta.url.includes("/$bunfs/") || import.meta.url.includes("B:/~BUN")
    ? "./packages/core/src/db/db-stats-worker.ts"
    : new URL("./db-stats-worker.ts", import.meta.url);
}

const WORKER_TIMEOUT_MS = 120_000;
const inFlight = new Map<string, Promise<DbStats>>();

/**
 * Collects the stats on a worker thread; the main thread only waits for the reply. Identical
 * concurrent requests share one scan (each scan pins the WAL), and a scan that runs past the
 * timeout is terminated.
 */
export function dbStatsInWorker(req: DbStatsRequest): Promise<DbStats> {
  const key = JSON.stringify(req);
  const running = inFlight.get(key);
  if (running) return running;
  const p = runWorker(req).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

function runWorker(req: DbStatsRequest): Promise<DbStats> {
  return new Promise<DbStats>((resolve, reject) => {
    const worker = new Worker(workerEntry());
    const timer = setTimeout(
      () => done(new Error(`the stats scan took longer than ${WORKER_TIMEOUT_MS / 1000}s`)),
      WORKER_TIMEOUT_MS,
    );
    const done = (err?: Error, stats?: DbStats): void => {
      clearTimeout(timer);
      void worker.terminate();
      if (err) reject(err);
      else resolve(stats!);
    };
    worker.onmessage = (event: MessageEvent<DbStatsReply>) =>
      event.data.ok ? done(undefined, event.data.stats) : done(new Error(event.data.message));
    worker.onerror = (event) => done(new Error(event.message || "the stats worker crashed"));
    worker.postMessage(req);
  });
}
