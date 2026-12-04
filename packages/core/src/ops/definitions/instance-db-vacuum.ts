// `instance_db_vacuum` (#1018): gives the free pages of the SQLite file back to the disk, on a
// worker thread, as a background job. The image is distroless and the host may have no shell, so
// the op is the only way to run it. Refused while attempts are running unless `force`.
import { z } from "zod";
import { runningAdminJob, startAdminJob } from "../../db/admin-jobs";
import { freeBytesFor, VACUUM_SPACE_FACTOR, vacuumInWorker } from "../../db/db-vacuum";
import { countRunning } from "../../db/repos";
import { BUSY_TIMEOUT_MS } from "../../db/sqlite-wal";
import { statSync } from "node:fs";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const VACUUM_JOB = "db_vacuum";

export const instanceDbVacuumOp = defineOp({
  name: "instance_db_vacuum",
  summary:
    "Start a vacuum of the SQLite file as a background job; returns a job id (instance administrator only).",
  description:
    "Returns the space freed by deleted rows (for example after `log_store_reclaim`) to the disk. It starts a job " +
    "on a worker thread and returns its `job_id` at once; read the outcome with `instance_db_job_status`. With " +
    "`auto_vacuum = INCREMENTAL` it runs `PRAGMA incremental_vacuum` in slices, holding the write lock for one slice " +
    "at a time. Otherwise it runs `VACUUM`, which writes a full copy of the database and holds an exclusive lock for " +
    "its whole run, so writers wait (up to the busy timeout) and the instance is effectively paused. Refused while " +
    "attempts are running unless `force` is true, and refused unless the free space on the database's volume is at " +
    "least the database size times 1.1. One vacuum at a time. The result reports the database and WAL bytes before " +
    "and after. Take a `db_backup` first. On Postgres it refuses: use `VACUUM FULL` or `pg_repack` on the host. " +
    "Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({
    force: z
      .boolean()
      .optional()
      .describe("Run even while attempts are running. Default false: it is refused."),
  }),
  output: z.object({
    job_id: z.string(),
    state: z.enum(["running", "done", "failed"]),
    db_bytes: z.int(),
    free_bytes: z.int(),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/db-vacuum" },
  mcp: false,
  outsideTransaction: true,
  auditDetail: (o) => ({ job_id: o.job_id }),
  async handler(ctx, i) {
    const cfg = ctx.backup;
    if (cfg?.dialect === "pg") {
      throw new OpError(
        "invalid_input",
        "instance_db_vacuum only supports SQLite: on Postgres run VACUUM FULL or pg_repack on the host",
      );
    }
    if (!cfg) throw new OpError("unavailable", "this server was not set up to read the database");
    const running = await countRunning(ctx.db);
    if (running > 0 && !i.force) {
      throw new OpError(
        "conflict",
        `${running} attempt(s) are running and a vacuum can pause writers: wait for them, or pass force`,
      );
    }
    if (runningAdminJob(VACUUM_JOB)) {
      throw new OpError(
        "conflict",
        "a vacuum is already running: read it with instance_db_job_status",
      );
    }
    const dbBytes = statSync(cfg.dbPath).size;
    const free = freeBytesFor(cfg.dbPath);
    if (free < dbBytes * VACUUM_SPACE_FACTOR) {
      throw new OpError(
        "conflict",
        `not enough free disk: ${free} bytes free on the database volume, need at least ${Math.ceil(dbBytes * VACUUM_SPACE_FACTOR)} (the database is ${dbBytes} bytes)`,
      );
    }
    const job = startAdminJob(
      VACUUM_JOB,
      async (setPhase) => {
        setPhase("vacuuming");
        const r = await vacuumInWorker({ dbPath: cfg.dbPath, busyTimeoutMs: BUSY_TIMEOUT_MS });
        return {
          mode: r.mode,
          db_bytes_before: r.dbBytesBefore,
          db_bytes_after: r.dbBytesAfter,
          wal_bytes_before: r.walBytesBefore,
          wal_bytes_after: r.walBytesAfter,
          freelist_pages_before: r.freelistPagesBefore,
          freelist_pages_after: r.freelistPagesAfter,
          bytes_freed: Math.max(0, r.dbBytesBefore - r.dbBytesAfter),
          ms: r.ms,
        };
      },
      ctx.now,
    );
    return { job_id: job.id, state: job.state, db_bytes: dbBytes, free_bytes: free };
  },
});
