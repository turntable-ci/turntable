// The eviction policy of the job result cache (#1004). Pure: given the stored entries and the
// limits, which ones go. Expired entries go first, then the least recently used until the project's
// share fits (`max used space`), then the oldest overall until the disk has its minimum free space.
// The result table records no reads (reuse is not on yet), so the age of an entry stands for its use.

export type EvictEntry = {
  id: string;
  projectId: string;
  bytes: number;
  createdAt: number;
  expiresAt: number;
};

export type EvictReason = "expired" | "max_used" | "min_free";

export type EvictLimits = {
  now: number;
  /** Bytes a project's results may hold, or 0 for no limit. */
  maxBytes: (projectId: string) => number;
  /** Bytes that must stay free on the disk, or 0 for no limit. */
  minFreeBytes: number;
  /** Free bytes on the disk now, or undefined when it cannot be read (the free-space rule is skipped). */
  freeBytes: number | undefined;
};

export type EvictPlan = { evict: { id: string; bytes: number; reason: EvictReason }[] };

export function planEviction(entries: readonly EvictEntry[], l: EvictLimits): EvictPlan {
  const out: EvictPlan["evict"] = [];
  const gone = new Set<string>();
  const take = (e: EvictEntry, reason: EvictReason): void => {
    gone.add(e.id);
    out.push({ id: e.id, bytes: e.bytes, reason });
  };
  for (const e of entries) if (e.expiresAt <= l.now) take(e, "expired");
  const live = (): EvictEntry[] => entries.filter((e) => !gone.has(e.id));
  const oldestFirst = (a: EvictEntry, b: EvictEntry): number =>
    a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);

  const byProject = new Map<string, EvictEntry[]>();
  for (const e of live()) byProject.set(e.projectId, [...(byProject.get(e.projectId) ?? []), e]);
  for (const [projectId, rows] of byProject) {
    const max = l.maxBytes(projectId);
    if (max <= 0) continue;
    let used = rows.reduce((n, e) => n + e.bytes, 0);
    for (const e of rows.toSorted(oldestFirst)) {
      if (used <= max) break;
      take(e, "max_used");
      used -= e.bytes;
    }
  }
  if (l.minFreeBytes > 0 && l.freeBytes !== undefined && l.freeBytes < l.minFreeBytes) {
    let need = l.minFreeBytes - l.freeBytes;
    for (const e of live().toSorted(oldestFirst)) {
      if (need <= 0) break;
      take(e, "min_free");
      need -= e.bytes;
    }
  }
  return { evict: out };
}
