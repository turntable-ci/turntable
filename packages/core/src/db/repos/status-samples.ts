// Instance-wide aggregates for the public status record (#725). Not tenant data: no scope, and
// nothing returned names an org, a project, a run or a job. Timestamps and durations only.
import { and, eq, gte, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import { parseWaited } from "./waiting";

/**
 * The reasons that are Turntable's own: the attempt waited because the instance had no room or had
 * not looked at it yet. Every other reason (`needs`, a project or org cap, a quota, an approval)
 * is the tenant's own doing and does not count against Turntable.
 */
export const INSTANCE_WAIT_REASONS = ["claimable", "instance_cap", "yield", "drain"] as const;
const OURS = new Set<string>(INSTANCE_WAIT_REASONS);

/** The queued time Turntable itself is responsible for. Without a breakdown: the whole wait. */
export function instanceWaitMs(
  waitedMs: string | null,
  createdAt: number,
  startedAt: number,
): number {
  if (waitedMs === null) return Math.max(0, startedAt - createdAt);
  let ms = 0;
  for (const [reason, v] of Object.entries(parseWaited(waitedMs)))
    if (OURS.has(reason) && Number.isFinite(v)) ms += v;
  return ms;
}

/** Attempts that started in `[from, to)`, with the queued time the instance is responsible for. */
export function startedWaits(
  db: Db,
  from: number,
  to: number,
): Promise<{ startedAt: number; waitMs: number }[]> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({
        created: s.jobAttempts.createdAt,
        started: s.jobAttempts.startedAt,
        waited: s.jobAttempts.waitedMs,
      })
      .from(s.jobAttempts)
      .where(
        and(
          isNotNull(s.jobAttempts.startedAt),
          gte(s.jobAttempts.startedAt, from),
          lt(s.jobAttempts.startedAt, to),
        ),
      );
    return rows.map((r) => ({
      startedAt: r.started!,
      waitMs: instanceWaitMs(r.waited, r.created, r.started!),
    }));
  });
}

/**
 * When the oldest queued attempt that only the instance is holding began waiting, or undefined.
 * An attempt held by `needs`, a cap, a quota or an approval is not counted.
 */
export function oldestInstanceHeld(db: Db): Promise<number | undefined> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ since: s.jobAttempts.waitingSince, created: s.jobAttempts.createdAt })
      .from(s.jobAttempts)
      .where(
        and(
          eq(s.jobAttempts.state, "queued"),
          isNull(s.jobAttempts.leaseOwner),
          or(
            isNull(s.jobAttempts.waitingReason),
            inArray(s.jobAttempts.waitingReason, [...INSTANCE_WAIT_REASONS]),
          ),
        ),
      )
      .orderBy(s.jobAttempts.createdAt)
      .limit(200);
    let oldest: number | undefined;
    for (const r of rows) {
      const t = r.since ?? r.created;
      if (oldest === undefined || t < oldest) oldest = t;
    }
    return oldest;
  });
}
