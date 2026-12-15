// The result cache's eviction pass (#1004): reads the limits, plans with `planEviction`, deletes, and
// keeps totals since boot for `result_cache_report`.
import { statfsSync } from "node:fs";
import type { Db } from "../db";
import { deleteJobResults, listJobResultSizes } from "../db/repos";
import { effectiveResultCacheLimits } from "../ops/setting-guard";
import type { SettingsRuntime } from "../settings/resolve";
import { type EvictReason, planEviction } from "./evict";

export type EvictionTotals = {
  passes: number;
  entries: number;
  bytes: number;
  by_reason: Record<EvictReason, { entries: number; bytes: number }>;
  last_pass: { at: number; entries: number; bytes: number } | null;
};

const zero = (): EvictionTotals => ({
  passes: 0,
  entries: 0,
  bytes: 0,
  by_reason: {
    expired: { entries: 0, bytes: 0 },
    max_used: { entries: 0, bytes: 0 },
    min_free: { entries: 0, bytes: 0 },
  },
  last_pass: null,
});

// Per project, kept in this process since boot. The report says so.
const totals = new Map<string, EvictionTotals>();
const ALL = "*";

function add(key: string, at: number, r: { reason: EvictReason; bytes: number }[]): void {
  const t = totals.get(key) ?? zero();
  const bytes = r.reduce((n, x) => n + x.bytes, 0);
  t.passes += 1;
  t.entries += r.length;
  t.bytes += bytes;
  for (const x of r) {
    t.by_reason[x.reason].entries += 1;
    t.by_reason[x.reason].bytes += x.bytes;
  }
  t.last_pass = { at, entries: r.length, bytes };
  totals.set(key, t);
}

/** Eviction totals for one project since this process started. */
export function evictionTotals(projectId: string): EvictionTotals {
  return structuredClone(totals.get(projectId) ?? zero());
}

export function resetEvictionTotals(): void {
  totals.clear();
}

/** Free bytes on the disk holding `dir`, or undefined when it cannot be read. */
export function diskFreeBytes(dir: string): number | undefined {
  try {
    const f = statfsSync(dir);
    return Number(f.bavail) * Number(f.bsize);
  } catch {
    return undefined;
  }
}

/** Runs one pass over every project's results. Returns what it freed. */
export async function runResultEviction(
  db: Db,
  o: {
    rt: SettingsRuntime | undefined;
    now: number;
    freeBytes?: (() => number | undefined) | undefined;
  },
): Promise<{ entries: number; bytes: number }> {
  const entries = await listJobResultSizes(db);
  if (entries.length === 0) return { entries: 0, bytes: 0 };
  const orgOf = new Map(entries.map((e) => [e.projectId, e.orgId]));
  const limits = new Map<string, number>();
  let minFree = 0;
  for (const [projectId, orgId] of orgOf) {
    const l = await effectiveResultCacheLimits(o.rt, db, orgId, projectId);
    limits.set(projectId, l.maxMib * 1_048_576);
    minFree = l.minFreeMib * 1_048_576;
  }
  const plan = planEviction(entries, {
    now: o.now,
    maxBytes: (p) => limits.get(p) ?? 0,
    minFreeBytes: minFree,
    freeBytes: minFree > 0 ? o.freeBytes?.() : undefined,
  });
  if (plan.evict.length === 0) return { entries: 0, bytes: 0 };
  await deleteJobResults(
    db,
    plan.evict.map((e) => e.id),
  );
  const proj = new Map(entries.map((e) => [e.id, e.projectId]));
  const per = new Map<string, { reason: EvictReason; bytes: number }[]>();
  for (const e of plan.evict) {
    const k = proj.get(e.id) ?? ALL;
    per.set(k, [...(per.get(k) ?? []), { reason: e.reason, bytes: e.bytes }]);
  }
  for (const [k, r] of per) add(k, o.now, r);
  return {
    entries: plan.evict.length,
    bytes: plan.evict.reduce((n, e) => n + e.bytes, 0),
  };
}
