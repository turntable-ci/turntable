// `instance_ingest_pause` / `instance_ingest_resume` / `instance_ingest_status` (#1023): quiet the
// writers that drain does not, so `instance_db_copy` can finish. Instance administrator only, REST
// only. The state is persisted (see ingest/pause.ts).
import { z } from "zod";
import { type RedeliverFailure, redeliverSince } from "../../github/redeliver";
import { processIngest } from "../../ingest/pause";
import { defineOp } from "../define";
import { principalId } from "../principal";

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/**
 * Writers to copied tables that a pause does NOT stop, from reading the code. The copy re-reads the
 * source at its end, so any of these that fires during the copy fails it (the target is emptied and
 * the copy is retried). Each is idle on a quiet instance; the list is what to check when a copy fails.
 */
export const STILL_ACTIVE_WRITERS: readonly string[] = [
  "any REST or MCP request that writes (each op writes its audit row), including tenant traffic (reads no longer stamp api_tokens, instance_tokens, vault secrets or sessions while paused)",
  "web login and sign-out (new session rows and revocations; last-used and refresh stamps are skipped while paused)",
  "OAuth and MCP grant issue and refresh, approval and invite rows (written by a user action, idle on a quiet instance)",
  "scheduler claim passes and attempt leases (idle once drained with no running attempts)",
  "boot and periodic reconcile of attempts and sandboxes",
  "outbound webhook and notification delivery rows (webhooks/service, notification rules)",
  "result cache, user token and artifact sweepers (hourly or every few minutes, delete expired rows)",
  "retention purge of webhook_deliveries (runs only after a delivery is stored, so not while paused)",
  "status samples and incident polling",
];

const view = z.object({
  paused: z.boolean(),
  since: z.string().nullable().describe("When the pause began (ISO 8601), or null."),
  reason: z.string().nullable(),
  deferred: z.array(z.string()).describe("What a pause stops: the writers this op controls."),
  still_active: z
    .array(z.string())
    .describe("Writers to copied tables a pause does not stop (found by audit)."),
});

const DEFERRED = [
  "GitHub webhook endpoint (signature verified, then 503 with Retry-After, nothing stored)",
  "poller (no polls, no run creation)",
  "audit checkpointer and aggregate flush",
  "audit anchor export (and its scheduled retries)",
  "audit export to the jsonl and webhook sinks (TURNTABLE_AUDIT_EXPORT_DIR, TURNTABLE_AUDIT_WEBHOOK_URL)",
  "unfinished webhook deliveries at boot (processed after the resume)",
];

async function viewOf(ctx: { db: Parameters<typeof processIngest.snapshot>[0] }) {
  const s = await processIngest.snapshot(ctx.db, 0);
  return {
    paused: s.paused,
    since: iso(s.since),
    reason: s.reason,
    deferred: DEFERRED,
    still_active: [...STILL_ACTIVE_WRITERS],
  };
}

export const instanceIngestPauseOp = defineOp({
  name: "instance_ingest_pause",
  summary: "Pause webhook and poll ingest, the audit checkpointer and the anchor export.",
  description:
    "Quiets the writers drain does not stop, so `instance_db_copy` can finish. While paused the " +
    "GitHub webhook endpoint verifies the signature and then answers 503 with `Retry-After`, and " +
    "stores nothing (no delivery row, no audit row); the poller skips its polls; the audit " +
    "checkpointer and the anchor export wait. The pause is persisted, so a restart (and the first " +
    "boot on Postgres after a copy) is still paused until `instance_ingest_resume`. The result " +
    "lists `still_active` writers the pause does not stop. Pausing twice keeps the first time. " +
    "Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({
    reason: z
      .string()
      .min(1)
      .max(200)
      .default("db copy")
      .describe("Why, for the status and audit."),
  }),
  output: view,
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/ingest/pause" },
  mcp: false,
  auditDetail: (o) => ({ paused: o.paused, since: o.since }),
  async handler(ctx, i) {
    await processIngest.pause(ctx.db, i.reason, principalId(ctx.principal), ctx.now());
    return viewOf(ctx);
  },
});

export const instanceIngestResumeOp = defineOp({
  name: "instance_ingest_resume",
  summary: "Resume ingest and ask GitHub to redeliver the webhooks that failed while paused.",
  description:
    "Ends the pause. The poller catches up at once. Then, when a GitHub App is configured, " +
    "lists the App's deliveries since the pause (`GET /app/hook/deliveries`) and re-sends those " +
    "whose every attempt was non-2xx (`POST /app/hook/deliveries/{id}/attempts`), at most 200 per " +
    "call and spaced out; `redelivery.truncated` says more remain: call again, and it continues for the last pause " +
    "window (kept after the resume, or pass `since`), oldest first. The window opens 5 minutes " +
    "before the pause start to allow for clock skew against GitHub. A redelivery " +
    "reuses its delivery id, so it is ingested once. Redelivery failures are reported, never " +
    "undo the resume. Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({
    since: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("Redeliver from this time (ISO 8601) instead of the last pause start."),
  }),
  output: view.extend({
    was_paused: z.boolean(),
    redelivery: z.object({
      failed_found: z.int(),
      redelivered: z.int(),
      errors: z.int(),
      skipped: z.int().describe("Deliveries GitHub says cannot be redelivered."),
      failures: z
        .array(
          z.object({
            delivery: z.string(),
            status: z.int(),
            message: z.string(),
            outcome: z.enum(["error", "skipped"]),
          }),
        )
        .describe("Why attempts failed or were skipped, per delivery id (first 20)."),
      truncated: z.boolean(),
      skipped_reason: z.string().nullable(),
    }),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/ingest/resume" },
  mcp: false,
  outsideTransaction: true,
  auditDetail: (o) => ({
    was_paused: o.was_paused,
    redelivered: o.redelivery.redelivered,
    failed_found: o.redelivery.failed_found,
    errors: o.redelivery.errors,
    skipped: o.redelivery.skipped,
  }),
  async handler(ctx, i) {
    const was = await processIngest.resume(ctx.db, principalId(ctx.principal), ctx.now());
    const empty = {
      failed_found: 0,
      redelivered: 0,
      errors: 0,
      skipped: 0,
      failures: [] as RedeliverFailure[],
      truncated: false,
      skipped_reason: null as string | null,
    };
    let redelivery = empty;
    // The window stays anchored at the last pause start, so a second call continues a truncated run.
    const since = i.since
      ? Date.parse(i.since)
      : was.paused
        ? (was.since ?? 0)
        : await processIngest.lastPauseSince(ctx.db);
    if (since === null) redelivery = { ...empty, skipped_reason: "no pause window recorded" };
    else if (!ctx.appAuth) redelivery = { ...empty, skipped_reason: "no GitHub App configured" };
    else {
      redelivery = await redeliverSince(ctx.appAuth, since, {
        fetch: ctx.appAuth.fetcher,
      });
    }
    return { ...(await viewOf(ctx)), was_paused: was.paused, redelivery };
  },
});

export const instanceIngestPauseStatusOp = defineOp({
  name: "instance_ingest_pause_status",
  summary: "Whether ingest is paused, and which writers a pause does not stop.",
  description:
    "Returns `paused`, `since`, `reason`, `deferred` (what a pause stops) and `still_active` " +
    "(writers to copied tables it does not). Only the instance administrator can call it. " +
    "Read-only. Not an MCP tool.",
  input: z.object({}),
  output: view,
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "GET", path: "/instance/ingest/pause" },
  mcp: false,
  async handler(ctx) {
    return viewOf(ctx);
  },
});
