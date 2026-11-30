// The sandbox reaper (#863). Leaving sandboxes running costs money on the provider account, so the
// scheduler tick lists the provider's own fleet-labelled sandboxes and deletes the ones nothing
// will ever use again. It adds no deleter of its own: every delete goes through the provider's
// `reap`, which gets the sandbox, refuses one without the fleet label, re-checks the reason on the
// fresh read and then runs the same destroy the sweep uses. Anything unreadable fails closed: the
// tick does nothing and tries again next time.
import { type JobAttempt, listAttemptsByIds, listAttemptsBySandboxIds } from "../db/repos";
import type { Db } from "../db";
import { appendEvent } from "../db/repos/events";
import type { FleetSandbox, Provider, ReapGuard } from "@turntable/provider-sdk";
import { ATTEMPT_LABEL, INSTANCE_LABEL, PROVIDER_LABEL } from "./sandbox-labels";
import type { ProviderResolver } from "./types";

export type ReapReason =
  | "error_state"
  | "stuck_transitional"
  | "attempt_finished"
  | "attempt_unknown"
  | "attempt_not_running"
  | "over_age"
  | "archived";

export type ReaperMode = "off" | "dry-run" | "on";

export { ATTEMPT_LABEL, INSTANCE_LABEL, PROVIDER_LABEL };

/** A sandbox in one of these states for longer than this is stuck. */
export const TRANSITIONAL_MAX_MS = 30 * 60_000;
const TRANSITIONAL = new Set([
  "creating",
  "starting",
  "stopping",
  "destroying",
  "restoring",
  "archiving",
  "pending_build",
  "pulling_snapshot",
  "building_snapshot",
]);
/** A finished attempt keeps its sandbox this long to destroy it itself (late sandboxes, #828). */
export const FINISHED_GRACE_MS = 5 * 60_000;
/** A sandbox no attempt claims is left this long: the attempt may not have recorded it yet (#828). */
export const UNKNOWN_GRACE_MS = 15 * 60_000;
/** A running attempt whose lease lapsed this long ago is on no controller (reconcile would have re-attached it). */
export const LEASE_LAPSE_MS = 15 * 60_000;
/** Slack past the ttl (job cap plus grace) before a sandbox counts as over age. */
export const AGE_SLACK_MS = 5 * 60_000;
export const ALERT_EVERY_MS = 3_600_000;
export const DEFAULT_MAX_DELETES = 25;

export type ReapDecision = { reason: ReapReason; guard: ReapGuard };

/**
 * Why a sandbox should go, or undefined to leave it. Pure. `attempt` is the attempt that owns it
 * (by label, else by recorded sandbox id); a running attempt with a live lease is never reaped for
 * its owner or its age, so an adopted (re-attached, #788) exec is safe while it runs. A hung
 * attempt that keeps its lease therefore keeps its sandbox past cap plus grace: the provider's own
 * auto-stop (the ttl) is the backstop for that case, not the reaper.
 *
 * `ours` is whether the sandbox carries this instance's id. Only then do the owner-based reasons
 * and the age reasons apply. One with our fleet label but no instance label (made before the
 * instance label existed) gets the error, archived and stuck-transitional reasons, and goes for
 * age only past twice its cap. A sandbox with another instance's id is never reaped: the caller
 * filters it out, and this returns nothing for it too.
 */
export function decide(
  sb: FleetSandbox,
  attempt: JobAttempt | undefined,
  now: number,
  ours: boolean | "legacy" = true,
): ReapDecision | undefined {
  if (ours === false) return undefined;
  if (sb.state === "error" || sb.state === "build_failed") {
    return { reason: "error_state", guard: { states: ["error", "build_failed"] } };
  }
  if (sb.state === "archived") return { reason: "archived", guard: { states: ["archived"] } };
  if (TRANSITIONAL.has(sb.state) && now - sb.stateSince > TRANSITIONAL_MAX_MS) {
    return {
      reason: "stuck_transitional",
      guard: { states: [sb.state], stateSinceBefore: now - TRANSITIONAL_MAX_MS },
    };
  }
  const created = sb.createdAt;
  if (created <= 0) return undefined; // age unknown: fail closed
  const age = now - created;
  if (ours === "legacy") {
    // No owner to trust: only a sandbox far past its own cap (twice it) goes.
    const ttl = attempt?.sandboxTtlSeconds;
    if (!ttl) return undefined;
    const cap = 2 * (ttl * 1000 + AGE_SLACK_MS);
    if (age <= cap) return undefined;
    return { reason: "over_age", guard: { createdBefore: now - cap } };
  }
  const liveRunning =
    attempt?.state === "running" &&
    attempt.leaseExpiresAt !== null &&
    attempt.leaseExpiresAt >= now - LEASE_LAPSE_MS;
  if (liveRunning) return undefined;
  if (!attempt) {
    if (age <= UNKNOWN_GRACE_MS) return undefined;
    return {
      reason: "attempt_unknown",
      guard: { createdBefore: now - UNKNOWN_GRACE_MS },
    };
  }
  const settled = ["success", "failure", "infra_error", "cancelled", "skipped"];
  if (settled.includes(attempt.state)) {
    if (attempt.finishedAt !== null && now - attempt.finishedAt < FINISHED_GRACE_MS) {
      return undefined;
    }
    if (age <= FINISHED_GRACE_MS) return undefined;
    return { reason: "attempt_finished", guard: { createdBefore: now - FINISHED_GRACE_MS } };
  }
  // queued, awaiting approval, or running with a lapsed lease: no controller is running it.
  if (age <= UNKNOWN_GRACE_MS) return undefined;
  const cap = (attempt.sandboxTtlSeconds ?? 0) * 1000 + AGE_SLACK_MS;
  if (attempt.sandboxTtlSeconds && age > cap) {
    return { reason: "over_age", guard: { createdBefore: now - cap } };
  }
  return { reason: "attempt_not_running", guard: { createdBefore: now - UNKNOWN_GRACE_MS } };
}

export type ReaperAlert = {
  deleted: number;
  byReason: Partial<Record<ReapReason, number>>;
  sinceMs: number;
  /** Deletions of sandboxes whose attempt (and so org) is known, by org id. */
  byOrg: Record<string, Partial<Record<ReapReason, number>>>;
};

export type ReapTickReport = {
  mode: ReaperMode;
  listed: number;
  /** Deleted (mode on) or that would be deleted (dry-run), by id and reason. */
  actions: { sandboxId: string; reason: ReapReason }[];
  skipped: number;
  failed: number;
  alerted: boolean;
};

export interface SandboxReaper {
  tick(): Promise<ReapTickReport>;
}

/**
 * `tick` is cheap to call often: it does nothing until `intervalMs` has passed since the last
 * run, so provider API use stays bounded however often the scheduler loops. At most `maxDeletes`
 * sandboxes are deleted per run. One alert per hour carries the counts by reason.
 */
export function createSandboxReaper(o: {
  db: Db;
  providers: ProviderResolver;
  /** The rows to reap: each is listed through its own provider, so within its own fleet. */
  providerNames: readonly string[] | (() => Promise<readonly string[]>);
  mode: ReaperMode;
  /** This instance's persisted id. Sandboxes labelled with another id are never touched. */
  instanceId: string;
  now?: () => number;
  intervalMs?: number;
  maxDeletes?: number;
  log?: (message: string) => void;
  /** Called with the hourly alert, besides the log line (event feed, notification). */
  onAlert?: (alert: ReaperAlert) => void;
}): SandboxReaper {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const intervalMs = o.intervalMs ?? 5 * 60_000;
  const maxDeletes = o.maxDeletes ?? DEFAULT_MAX_DELETES;
  let lastRun = -Infinity;
  let lastAlert = -Infinity;
  let pending: Partial<Record<ReapReason, number>> = {};
  let pendingTotal = 0;
  let pendingSince = 0;
  let pendingByOrg: Record<string, Partial<Record<ReapReason, number>>> = {};
  const empty = (): ReapTickReport => ({
    mode: o.mode,
    listed: 0,
    actions: [],
    skipped: 0,
    failed: 0,
    alerted: false,
  });

  async function reapProvider(
    p: Provider,
    row: string,
    report: ReapTickReport,
    budget: { left: number },
  ): Promise<void> {
    if (!p.listFleet || !p.reap) return;
    const t = now();
    const fleet = await p.listFleet();
    report.listed += fleet.length;
    const labelled = fleet.filter((sb) => sb.labels[ATTEMPT_LABEL] !== undefined);
    const byId = new Map<string, JobAttempt>(
      (
        await listAttemptsByIds(o.db, [...new Set(labelled.map((s) => s.labels[ATTEMPT_LABEL]!))])
      ).map((a) => [a.id, a] as const),
    );
    const unlabelled = fleet.filter((sb) => !byId.has(sb.labels[ATTEMPT_LABEL] ?? ""));
    const bySandbox = new Map<string, JobAttempt>(
      (
        await listAttemptsBySandboxIds(
          o.db,
          unlabelled.map((s) => s.id),
        )
      )
        .filter((a) => a.sandboxId !== null)
        .map((a) => [a.sandboxId!, a] as const),
    );
    for (const sb of fleet) {
      const attempt = byId.get(sb.labels[ATTEMPT_LABEL] ?? "") ?? bySandbox.get(sb.id);
      // A sandbox made on another row is that row's to reap. One with no label predates rows and
      // is whatever this provider's own fleet listing says it is.
      const onRow = sb.labels[PROVIDER_LABEL];
      if (onRow !== undefined && onRow !== row) {
        report.skipped++;
        continue;
      }
      const owner = sb.labels[INSTANCE_LABEL];
      if (owner !== undefined && owner !== o.instanceId) {
        report.skipped++; // another instance's sandbox
        continue;
      }
      const d = decide(sb, attempt, t, owner === undefined ? "legacy" : true);
      if (!d) {
        report.skipped++;
        continue;
      }
      if (o.mode === "dry-run") {
        report.actions.push({ sandboxId: sb.id, reason: d.reason });
        log(`sandbox reaper (dry run): would delete ${sb.id} (${d.reason})`);
        continue;
      }
      if (budget.left <= 0) break;
      try {
        // reap gets the sandbox, checks the fleet label and the guard on the fresh read, deletes.
        const r = await p.reap(sb.id, d.guard);
        if (r === "changed") {
          report.skipped++;
          continue;
        }
        budget.left--;
        if (r === "gone") continue;
        report.actions.push({ sandboxId: sb.id, reason: d.reason });
        log(`sandbox reaper: deleted ${sb.id} (${d.reason})`);
        if (pendingTotal === 0) pendingSince = t;
        pending[d.reason] = (pending[d.reason] ?? 0) + 1;
        pendingTotal++;
        if (attempt) {
          const m = (pendingByOrg[attempt.orgId] ??= {});
          m[d.reason] = (m[d.reason] ?? 0) + 1;
        }
      } catch (err) {
        report.failed++;
        log(`sandbox reaper: could not delete ${sb.id} (${d.reason}): ${String(err)}`);
      }
    }
  }

  return {
    async tick() {
      const t = now();
      const report = empty();
      if (o.mode === "off" || t - lastRun < intervalMs) return report;
      lastRun = t;
      const budget = { left: maxDeletes };
      const names =
        typeof o.providerNames === "function" ? await o.providerNames() : o.providerNames;
      for (const name of names) {
        const p = o.providers(name);
        if (!p) continue;
        try {
          await reapProvider(p, name, report, budget);
        } catch (err) {
          // Fail closed: an unreadable fleet or database deletes nothing.
          log(`sandbox reaper: skipped ${name} this time: ${String(err)}`);
        }
      }
      if (pendingTotal > 0 && t - lastAlert >= ALERT_EVERY_MS) {
        const alert: ReaperAlert = {
          deleted: pendingTotal,
          byReason: pending,
          sinceMs: t - pendingSince,
          byOrg: pendingByOrg,
        };
        const counts = Object.entries(pending)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        log(`ALERT sandbox reaper deleted ${pendingTotal} sandbox(es) (${counts})`);
        try {
          o.onAlert?.(alert);
        } catch (err) {
          log(`sandbox reaper: alert hook failed: ${String(err)}`);
        }
        // The event feed: one org-level event per org whose sandboxes went (those with no known
        // attempt belong to no org and are only in the log).
        for (const [orgId, byReason] of Object.entries(alert.byOrg)) {
          try {
            await appendEvent(
              o.db,
              { orgId },
              {
                type: "infra.sandbox_reaped",
                payload: {
                  deleted: Object.values(byReason).reduce((a, b) => a + b, 0),
                  by_reason: byReason,
                  since_ms: alert.sinceMs,
                },
              },
            );
          } catch (err) {
            log(`sandbox reaper: could not record the event for ${orgId}: ${String(err)}`);
          }
        }
        lastAlert = t;
        pendingByOrg = {};
        pending = {};
        pendingTotal = 0;
        report.alerted = true;
      }
      return report;
    },
  };
}
