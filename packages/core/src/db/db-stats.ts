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

/** Collects the stats on a worker thread; the main thread only waits for the reply. */
export function dbStatsInWorker(req: DbStatsRequest): Promise<DbStats> {
  return new Promise<DbStats>((resolve, reject) => {
    const worker = new Worker(workerEntry());
    const done = (err?: Error, stats?: DbStats): void => {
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
