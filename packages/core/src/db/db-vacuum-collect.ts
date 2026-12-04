// The vacuum of the SQLite file (#1018). Synchronous bun:sqlite: run it on a worker thread
// (db-vacuum-worker.ts). With `auto_vacuum = INCREMENTAL` it returns the free pages in slices, so
// the write lock is held for one slice at a time; otherwise it runs a full `VACUUM`, which writes a
// copy of the database and holds an exclusive lock until it is done. Keep this file self-contained
// (bun:sqlite only): the compiled binary embeds the worker as its own entrypoint.
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { dirname } from "node:path";

export type VacuumRequest = { dbPath: string; busyTimeoutMs: number };

export type VacuumResult = {
  mode: "vacuum" | "incremental";
  dbBytesBefore: number;
  dbBytesAfter: number;
  walBytesBefore: number;
  walBytesAfter: number;
  freelistPagesBefore: number;
  freelistPagesAfter: number;
  ms: number;
};

const SLICE_PAGES = 10_000;

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function runVacuum(req: VacuumRequest): VacuumResult {
  const started = Date.now();
  const db = new Database(req.dbPath, { strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${req.busyTimeoutMs}`);
    const pragma = (name: string): number =>
      Object.values(db.query<Record<string, number>, []>(`PRAGMA ${name}`).get() ?? {})[0] ?? 0;
    // Start from an empty WAL so "before" is the database file alone, then measure.
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = {
      db: fileBytes(req.dbPath),
      wal: fileBytes(`${req.dbPath}-wal`),
      free: pragma("freelist_count"),
    };
    const incremental = pragma("auto_vacuum") === 2;
    if (incremental) {
      for (let guard = 0; guard < 10_000_000 && pragma("freelist_count") > 0; guard++) {
        db.run(`PRAGMA incremental_vacuum(${SLICE_PAGES})`);
      }
    } else {
      // The temporary copy goes next to the database, on the volume the free-space check covers,
      // not in /tmp or /var/tmp (a smaller volume in a container).
      db.run(`PRAGMA temp_store_directory = '${dirname(req.dbPath).replaceAll("'", "''")}'`);
      db.run("VACUUM");
    }
    // The shrunk file only reaches the disk once the WAL is folded back in.
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    return {
      mode: incremental ? "incremental" : "vacuum",
      dbBytesBefore: before.db,
      dbBytesAfter: fileBytes(req.dbPath),
      walBytesBefore: before.wal,
      walBytesAfter: fileBytes(`${req.dbPath}-wal`),
      freelistPagesBefore: before.free,
      freelistPagesAfter: pragma("freelist_count"),
      ms: Date.now() - started,
    };
  } finally {
    db.close();
  }
}
