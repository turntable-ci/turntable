// Starts the vacuum worker (#1018). Same embedding rule as db-stats.ts.
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { VacuumRequest, VacuumResult } from "./db-vacuum-collect";
import type { VacuumReply } from "./db-vacuum-worker";

export type { VacuumResult } from "./db-vacuum-collect";

/** Free space required on the database's volume, as a multiple of the database's size. */
export const VACUUM_SPACE_FACTOR = 1.1;
/** A vacuum that runs longer than this is terminated (SQLite rolls it back). */
const WORKER_TIMEOUT_MS = 6 * 3_600_000;

function workerEntry(): string | URL {
  return import.meta.url.includes("/$bunfs/") || import.meta.url.includes("B:/~BUN")
    ? "./packages/core/src/db/db-vacuum-worker.ts"
    : new URL("./db-vacuum-worker.ts", import.meta.url);
}

const realProbe = (dir: string): number => {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
};
let freeProbe: (dir: string) => number = realProbe;
/** TEST ONLY: replaces the free-space probe; undefined restores the real one. */
export function setFreeSpaceProbe(f: ((dir: string) => number) | undefined): void {
  freeProbe = f ?? realProbe;
}

/** Free bytes on the volume that holds the database file. */
export function freeBytesFor(dbPath: string): number {
  return freeProbe(dirname(dbPath));
}

export function vacuumInWorker(req: VacuumRequest): Promise<VacuumResult> {
  return new Promise<VacuumResult>((resolve, reject) => {
    const worker = new Worker(workerEntry());
    const timer = setTimeout(
      () => done(new Error(`the vacuum took longer than ${WORKER_TIMEOUT_MS / 3_600_000} hours`)),
      WORKER_TIMEOUT_MS,
    );
    const done = (err?: Error, result?: VacuumResult): void => {
      clearTimeout(timer);
      void worker.terminate();
      if (err) reject(err);
      else resolve(result!);
    };
    worker.onmessage = (event: MessageEvent<VacuumReply>) =>
      event.data.ok ? done(undefined, event.data.result) : done(new Error(event.data.message));
    worker.onerror = (event) => done(new Error(event.message || "the vacuum worker crashed"));
    worker.postMessage(req);
  });
}
