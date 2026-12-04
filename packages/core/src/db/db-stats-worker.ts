// `instance_db_stats` (#1011) on a worker thread: counting rows of a multi-GB table is a long
// synchronous bun:sqlite call, so it must not run on the server's event loop. The worker opens
// its own read-only connection. Keep this file self-contained apart from `db-stats-collect.ts`
// (bun:sqlite only): the compiled binary embeds it as its own entrypoint (scripts/build.ts).
import { collectDbStats, type DbStats, type DbStatsRequest } from "./db-stats-collect";

export type DbStatsReply = { ok: true; stats: DbStats } | { ok: false; message: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<DbStatsRequest>) => {
  let reply: DbStatsReply;
  try {
    reply = { ok: true, stats: collectDbStats(event.data) };
  } catch (err) {
    reply = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  postMessage(reply);
};
