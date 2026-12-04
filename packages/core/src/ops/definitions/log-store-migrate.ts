// `log_store_migrate` (#717): copies recent job logs from the main database into the configured
// log store (ClickHouse), verifies the counts, and can be run again.
import { z } from "zod";
import { bucketBackend, externalLogStore } from "../../logstore/registry";
import { countCompactable, sweepFinished } from "../../logstore/bucket-store";
import { migrateDaysFromEnv } from "../../logstore/config";
import { migrateLogs } from "../../logstore/migrate";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const logStoreMigrateOp = defineOp({
  name: "log_store_migrate",
  summary: "Copy recent job logs into the external log store (instance administrator only).",
  description:
    "Copies the logs of attempts created in the last `days` days (default `TURNTABLE_LOG_MIGRATE_DAYS`, 14) " +
    "from the main database into the configured log store (`TURNTABLE_LOG_STORE=clickhouse`), then compares " +
    "chunk count and size per attempt. It is idempotent: an attempt already copied is skipped, and a second " +
    "run changes nothing. Rows in the database are not deleted. It refuses when no external store is configured. " +
    "With `TURNTABLE_LOG_STORE=bucket` it instead moves the logs of finished attempts into the bucket in batches " +
    "of `limit` attempts (default 100): each log is written, verified and recorded, then its rows are deleted. " +
    "Call it again with `after` set to the returned `next` until `remaining` is 0; it is safe to repeat. " +
    "Afterwards, reclaim the database space (see the log store page). " +
    "Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({
    days: z
      .int()
      .min(1)
      .max(3650)
      .optional()
      .describe("How far back to copy, in days. Default: the TURNTABLE_LOG_MIGRATE_DAYS setting."),
    limit: z
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("Bucket store: most attempts moved in this call. Default 100."),
    after: z
      .string()
      .max(64)
      .optional()
      .describe("Bucket store: continue after this attempt id (the `next` of the last call)."),
  }),
  output: z.object({
    remaining: z
      .int()
      .optional()
      .describe("Bucket store: finished attempts that still have rows in the database."),
    next: z
      .string()
      .nullable()
      .optional()
      .describe("Bucket store: pass as `after` to continue, null when the batch reached the end."),
    attempts: z.int(),
    copied: z.int(),
    skipped: z.int(),
    chunks: z.int(),
    bytes: z.int(),
    verified: z.int(),
    mismatches: z.array(z.string()),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/log-store-migrate" },
  mcp: false,
  // Copying takes minutes and talks to the store: it must not sit inside the write transaction.
  outsideTransaction: true,
  auditDetail: (o) => ({ attempts: o.attempts, copied: o.copied, mismatches: o.mismatches.length }),
  async handler(ctx, i) {
    const bucket = bucketBackend();
    if (bucket) {
      const r = await sweepFinished(ctx.db, bucket, {
        now: ctx.now(),
        graceMs: 60_000,
        limit: i.limit ?? 100,
        afterId: i.after ?? "",
      });
      return {
        attempts: r.scanned,
        copied: r.moved,
        skipped: 0,
        chunks: 0,
        bytes: r.bytes,
        verified: r.moved,
        mismatches: r.errors,
        remaining: await countCompactable(ctx.db, ctx.now() - 60_000),
        next: r.more ? r.lastId : null,
      };
    }
    const store = externalLogStore();
    if (!store) {
      throw new OpError(
        "unavailable",
        "no external log store is configured (set TURNTABLE_LOG_STORE=clickhouse or bucket)",
      );
    }
    return migrateLogs(ctx.db, store, { days: i.days ?? migrateDaysFromEnv(), now: ctx.now() });
  },
});
