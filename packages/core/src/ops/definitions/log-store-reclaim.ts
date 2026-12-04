// `log_store_reclaim` (#1018): deletes `log_chunks` rows of attempts whose log is proven present and
// equal in the configured adapter. In batches with a cursor, like `log_store_migrate`.
import { z } from "zod";
import { reclaimLogs } from "../../logstore/reclaim";
import { externalLogStore } from "../../logstore/registry";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const logStoreReclaimOp = defineOp({
  name: "log_store_reclaim",
  summary:
    "Delete log_chunks rows already copied to the configured log adapter (instance administrator only).",
  description:
    "After `log_store_migrate`, deletes the `log_chunks` rows of each attempt whose log the configured `log_store` " +
    "adapter holds with the same chunk count and size. The check runs twice, the second time right before the " +
    "delete, and only for an attempt that is over: a running attempt is never touched. An attempt whose copy is " +
    "missing or differs keeps its rows (`missing`, `differs`). An attempt the adapter holds MORE of than the " +
    "database (new chunks went to the adapter after the switch) is `diverged`: its rows are left, and so is the " +
    "adapter's copy. Nothing is deleted from the adapter. It works in batches of `limit` attempts (default 100): " +
    "call it again with `after` set to the returned `next` until `next` is null. The deleted rows free pages inside " +
    "the SQLite file; `instance_db_vacuum` gives the space back to the disk. Refused when `log_store` is `sqlite`, " +
    "because the rows are then the only copy. Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({
    limit: z
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Most attempts looked at in this call. Default 100."),
    after: z
      .string()
      .max(64)
      .optional()
      .describe("Continue after this attempt id (the `next` of the last call)."),
  }),
  output: z.object({
    next: z
      .string()
      .nullable()
      .describe("Pass as `after` to continue; null when the walk reached the end."),
    examined: z.int(),
    reclaimed: z.int(),
    chunks: z.int(),
    bytes: z.int(),
    running: z.int(),
    missing: z.array(z.string()),
    differs: z.array(z.string()),
    diverged: z.array(z.string()),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/log-store-reclaim" },
  mcp: false,
  // It talks to the adapter for every attempt: it must not sit inside the write transaction.
  outsideTransaction: true,
  auditDetail: (o) => ({
    examined: o.examined,
    reclaimed: o.reclaimed,
    chunks: o.chunks,
    running: o.running,
    missing: o.missing.length,
    differs: o.differs.length,
    diverged: o.diverged.length,
  }),
  async handler(ctx, i) {
    const target = externalLogStore();
    if (!target || target.kind === "sqlite") {
      throw new OpError(
        "invalid_input",
        "no log adapter is configured (log_store is sqlite): the rows in log_chunks are the only copy",
      );
    }
    return reclaimLogs(ctx.db, target, { limit: i.limit ?? 100, after: i.after ?? "" });
  },
});
