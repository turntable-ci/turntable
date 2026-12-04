// `instance_db_stats` (#1011, #1018): what fills the SQLite file. The image is distroless, so there
// is no sqlite3 to ask. A background job: this op starts the scan and returns a job id at once
// (a 10 GB database takes longer than a proxy waits); `instance_db_job_status` returns the result.
// Instance administrator only, REST only, audited as a read in the system chain.
import { z } from "zod";
import { systemOrgId } from "../../audit/failures";
import { appendAudit } from "../../db";
import { startAdminJob } from "../../db/admin-jobs";
import { dbStatsInWorker } from "../../db/db-stats";
import { BUSY_TIMEOUT_MS } from "../../db/sqlite-wal";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const instanceDbStatsOp = defineOp({
  name: "instance_db_stats",
  summary: "Start a scan of table and index sizes of the SQLite database; returns a job id.",
  description:
    "Starts a background job and returns its `job_id` at once; read the result with `instance_db_job_status`. " +
    "The result reports the database file size, the WAL size, the page size, the page count and the freelist " +
    "pages, then every table and index with its bytes and row count, largest first, for finding " +
    "what fills the volume. Bytes come from the `dbstat` virtual table when this build has it " +
    "(`source: dbstat`, exact); otherwise from the summed length of each table's columns " +
    "(`source: length`, an estimate, and an index has null bytes). An index's rows are its " +
    "table's. Counting rows scans each table, so on a large database it takes a while; it runs " +
    "on a worker thread with a read-only connection, so the server keeps serving, but its read " +
    "snapshot holds back WAL checkpoints while it runs. Names and numbers only, no row content. " +
    "On Postgres it refuses. Only the instance administrator can call it. Read-only. Not an MCP tool.",
  input: z.object({
    limit: z
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("How many tables and indexes to list, largest first (default 100)."),
  }),
  output: z.object({
    job_id: z.string(),
    state: z.enum(["running", "done", "failed"]),
  }),
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/db-stats" },
  mcp: false,
  async handler(ctx, i) {
    const cfg = ctx.backup;
    if (cfg?.dialect === "pg") {
      throw new OpError("invalid_input", "instance_db_stats only supports SQLite");
    }
    if (!cfg) throw new OpError("unavailable", "this server was not set up to read the database");
    const limit = i.limit ?? 100;
    const job = startAdminJob(
      "db_stats",
      async (setPhase) => {
        setPhase("scanning");
        let s;
        try {
          s = await dbStatsInWorker({ dbPath: cfg.dbPath, busyTimeoutMs: BUSY_TIMEOUT_MS });
        } catch (err) {
          throw new Error(`reading the database stats failed: ${(err as Error).message}`);
        }
        return {
          source: s.source,
          db_bytes: s.dbBytes,
          wal_bytes: s.walBytes,
          page_size: s.pageSize,
          page_count: s.pageCount,
          freelist_pages: s.freelistPages,
          freelist_bytes: s.freelistPages * s.pageSize,
          objects_total: s.objects.length,
          objects: s.objects.slice(0, limit),
        };
      },
      ctx.now,
    );
    await appendAudit(
      ctx.db,
      { orgId: await systemOrgId(ctx.db) },
      {
        principalKind: "instance",
        principalId: ctx.principal.id,
        op: "instance_db_stats",
        effect: "read",
        outcome: "ok",
        input: { limit, job_id: job.id },
      },
    );
    return { job_id: job.id, state: job.state };
  },
});
