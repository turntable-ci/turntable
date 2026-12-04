// `log_store_migrate` (#717, #1012): copies job logs between any two log adapters, verifies the
// counts, and can be run again. In batches with progress: call it again with `after` set to the
// returned `next` until `next` is null.
import { z } from "zod";
import { DbLogStore } from "../../logstore/db-store";
import { migrateDaysFromEnv } from "../../logstore/config";
import { DEFAULT_CONCURRENCY, migrateLogs } from "../../logstore/migrate";
import { externalLogStore, openAdapter } from "../../logstore/registry";
import { LOG_STORE_KINDS, type LogStore, type LogStoreKind } from "../../logstore/types";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const logStoreMigrateOp = defineOp({
  name: "log_store_migrate",
  summary: "Copy job logs from one log adapter to another (instance administrator only).",
  description:
    "Copies the logs of attempts created in the last `days` days (default `TURNTABLE_LOG_MIGRATE_DAYS`, 14) " +
    "from the `from` adapter (default `sqlite`, the `log_chunks` table) to the `to` adapter (default the configured " +
    "`log_store`), then compares chunk count and size per attempt. Each adapter is opened from its own settings, " +
    "so to move disk to s3 set `log_store=s3` with the bucket settings, keep `log_dir`, and call it with `from=disk`. " +
    "It works in batches of `limit` attempts (default 100): call it again with `after` set to the returned `next` " +
    "until `next` is null. Attempts are copied `concurrency` at a time (default 8, most 32); `next` is the highest id " +
    "before which every attempt finished, so a failed attempt is retried by the next call. It is idempotent: an attempt already copied is skipped, and a second run changes nothing. " +
    "The source is never deleted; after moving off `sqlite`, reclaim the database space (see the Storage adapters page). " +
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
      .max(1000)
      .optional()
      .describe("Most attempts looked at in this call. Default 100."),
    concurrency: z
      .int()
      .min(1)
      .max(32)
      .optional()
      .describe("Attempts copied at once within the call. Default 8, most 32."),
    after: z
      .string()
      .max(64)
      .optional()
      .describe("Continue after this attempt id (the `next` of the last call)."),
    from: z
      .enum(LOG_STORE_KINDS)
      .optional()
      .describe("The adapter to copy from, opened from its own settings. Default `sqlite`."),
    to: z
      .enum(LOG_STORE_KINDS)
      .optional()
      .describe("The adapter to copy to. Default: the configured `log_store`."),
  }),
  output: z.object({
    next: z
      .string()
      .nullable()
      .describe("Pass as `after` to continue; null when the batch reached the end."),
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
    const open = async (kind: LogStoreKind): Promise<LogStore> => {
      const store = await openAdapter(kind).catch((err: unknown) => {
        throw new OpError(
          "unavailable",
          `cannot open the ${kind} log adapter: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return store ?? new DbLogStore(ctx.db);
    };
    const fromKind = i.from ?? "sqlite";
    const toKind = i.to ?? externalLogStore()?.kind ?? "sqlite";
    if (fromKind === toKind) {
      throw new OpError(
        "invalid_input",
        `from and to are both ${fromKind}: set log_store to the adapter to copy to, or pass \`to\``,
      );
    }
    return migrateLogs(ctx.db, await open(toKind), {
      from: await open(fromKind),
      days: i.days ?? migrateDaysFromEnv(),
      now: ctx.now(),
      limit: i.limit ?? 100,
      after: i.after ?? "",
      concurrency: i.concurrency ?? DEFAULT_CONCURRENCY,
    });
  },
});
