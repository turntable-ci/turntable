// `instance_db_vacuum` (#1018) on a worker thread: VACUUM is one long synchronous bun:sqlite call,
// so it must not run on the server's event loop. The worker opens its own connection. Keep this
// file self-contained apart from `db-vacuum-collect.ts` (bun:sqlite only): the compiled binary
// embeds it as its own entrypoint (scripts/build.ts).
import { runVacuum, type VacuumRequest, type VacuumResult } from "./db-vacuum-collect";

export type VacuumReply = { ok: true; result: VacuumResult } | { ok: false; message: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<VacuumRequest>) => {
  let reply: VacuumReply;
  try {
    reply = { ok: true, result: runVacuum(event.data) };
  } catch (err) {
    reply = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  postMessage(reply);
};
