import { z } from "zod";
import { resultCacheReport } from "../../db/repos";
import { evictionTotals } from "../../result-cache/sweep";
import { effectiveResultCache, effectiveResultCacheLimits } from "../setting-guard";
import { iso } from "../common";
import { defineOp } from "../define";
import { OpError } from "../errors";

const DAY_MS = 86_400_000;
const MAX_WINDOW_MS = 90 * DAY_MS;

export const resultCacheReportOp = defineOp({
  name: "result_cache_report",
  summary:
    "What the job result cache would have reused in shadow mode, and what it would have saved.",
  description:
    "Counts the project's shadow result cache records created in the window (default the last 7 " +
    "days, at most 90): `jobs` seen, how many were `eligible`, `would_hits` (an earlier successful " +
    "result of an allowed trust class had the same key, applying `result_cache_uplift`), " +
    "`uplift_hits` (of those, the ones allowed only by the uplift), `false_hits` (a would-hit whose " +
    "real conclusion was `failure`: reuse must never be turned on while this is above zero), " +
    "`cancelled_hits` and `infra_error_hits` (would-hits that ended cancelled or in an infrastructure " +
    "error: reported apart, they say nothing about the key), `pending_hits` (would-hits not " +
    "finished yet, started under a day ago), `stale_pending` (rows of any kind with no conclusion " +
    "after more than a day: a finish that was lost), `misses` by reason (opt_out, rerun, " +
    "dispatch_force, environment, release, secrets, token_write, no_image_digest, no_tree, " +
    "key_error, no_entry, expired, class, scope, too_old) and `saved_minutes`, the run time of the would-hit jobs that " +
    "really succeeded. `by_identity` splits would-hits and false hits by `digest` (registered image " +
    "digest) and `name` (snapshot name only, a weaker identity that reuse will not accept). Nothing is reused in shadow mode: every job still runs. `policy` is the project's effective mode, " +
    "keep days and size limits (a job narrows its own reuse with `TURNTABLE_RESULT_CACHE`: `off`, `run` or a duration), and `eviction` the entries and bytes the eviction pass freed since this server started, by reason (`expired`, `max_used`, `min_free`). Read-only.",
  input: z.object({
    from: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("Window start; default 7 days before `to`."),
    to: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("Window end (exclusive); default now."),
  }),
  output: z.object({
    from: z.string(),
    to: z.string(),
    jobs: z.int(),
    eligible: z.int(),
    would_hits: z.int(),
    uplift_hits: z.int(),
    false_hits: z.int(),
    cancelled_hits: z.int(),
    infra_error_hits: z.int(),
    pending_hits: z.int(),
    stale_pending: z.int(),
    misses: z.record(z.string(), z.int()),
    saved_minutes: z.number(),
    policy: z.object({
      mode: z.string(),
      ttl_days: z.int(),
      max_mib: z.int(),
      min_free_mib: z.int(),
      job_env: z.string(),
    }),
    eviction: z.object({
      since_boot: z.boolean(),
      passes: z.int(),
      entries: z.int(),
      bytes: z.number(),
      by_reason: z.record(z.string(), z.object({ entries: z.int(), bytes: z.number() })),
      last_pass: z.object({ at: z.string(), entries: z.int(), bytes: z.number() }).nullable(),
    }),
    by_identity: z.object({
      digest: z.object({ would_hits: z.int(), false_hits: z.int() }),
      name: z.object({ would_hits: z.int(), false_hits: z.int() }),
    }),
  }),
  effect: "read",
  untrustedOutput: false,
  auth: { type: "token", minRole: "reader" },
  scope: "project",
  http: { method: "GET", path: "/insights/result-cache" },
  async handler(ctx, input) {
    const now = ctx.now();
    const to = input.to === undefined ? now : Date.parse(input.to);
    const from = input.from === undefined ? to - 7 * DAY_MS : Date.parse(input.from);
    if (from >= to) throw new OpError("invalid_input", "`from` must be before `to`.");
    if (to - from > MAX_WINDOW_MS)
      throw new OpError("invalid_input", "The window is at most 90 days.");
    const r = await resultCacheReport(ctx.db, ctx.scope, from, to, now);
    const projectId = ctx.scope.projectId!;
    const rc = await effectiveResultCache(undefined, ctx.db, ctx.scope.orgId, projectId);
    const lim = await effectiveResultCacheLimits(undefined, ctx.db, ctx.scope.orgId, projectId);
    const ev = evictionTotals(projectId);
    return {
      policy: {
        mode: rc.mode,
        ttl_days: rc.ttlDays,
        max_mib: lim.maxMib,
        min_free_mib: lim.minFreeMib,
        job_env: "off | run | <n>m | <n>h | <n>d",
      },
      eviction: {
        since_boot: true,
        passes: ev.passes,
        entries: ev.entries,
        bytes: ev.bytes,
        by_reason: ev.by_reason,
        last_pass: ev.last_pass
          ? { at: iso(ev.last_pass.at)!, entries: ev.last_pass.entries, bytes: ev.last_pass.bytes }
          : null,
      },
      from: iso(from)!,
      to: iso(to)!,
      jobs: r.jobs,
      eligible: r.eligible,
      would_hits: r.wouldHits,
      uplift_hits: r.upliftHits,
      false_hits: r.falseHits,
      cancelled_hits: r.cancelledHits,
      infra_error_hits: r.infraErrorHits,
      pending_hits: r.pendingHits,
      stale_pending: r.stalePending,
      misses: r.misses,
      saved_minutes: Math.round((r.savedMs / 60_000) * 100) / 100,
      by_identity: {
        digest: {
          would_hits: r.byIdentity.digest.wouldHits,
          false_hits: r.byIdentity.digest.falseHits,
        },
        name: { would_hits: r.byIdentity.name.wouldHits, false_hits: r.byIdentity.name.falseHits },
      },
    };
  },
});
