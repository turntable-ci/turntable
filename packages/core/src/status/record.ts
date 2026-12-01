// The availability record behind the public status page (#725): per-component probe tallies, queue
// time histograms and GitHub incident windows. Aggregate counts only: nothing here names a tenant,
// a repository, a run or a token, because the page that renders it is unauthenticated.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const COMPONENTS = ["api", "ingest", "scheduling", "check_posting", "log_reads"] as const;
export type Component = (typeof COMPONENTS)[number];

/** Upper bounds (ms) of the queue time histogram buckets; one more bucket holds the overflow. */
export const QUEUE_BOUNDS_MS = [
  100, 250, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000,
  3_600_000,
] as const;

export const BUCKET_MS = 10 * 60_000;
export const FINE_RETENTION_MS = 7 * 86_400_000;
export const DAYS = 90;
const DAY_MS = 86_400_000;

/** `[ok, total]`. */
export type Ratio = [number, number];

export interface Tally {
  c: Partial<Record<Component, Ratio>>;
  /** Queue time histogram: counts per QUEUE_BOUNDS_MS bucket, plus overflow. */
  q: number[];
  /** Jobs that started. */
  started: number;
  /** Check run writes: [succeeded, attempted]. */
  checks: Ratio;
}

export const emptyTally = (): Tally => ({
  c: {},
  q: new Array(QUEUE_BOUNDS_MS.length + 1).fill(0) as number[],
  started: 0,
  checks: [0, 0],
});

function addTally(into: Tally, from: Tally): void {
  for (const k of COMPONENTS) {
    const f = from.c[k];
    if (!f) continue;
    const t = (into.c[k] ??= [0, 0]);
    t[0] += f[0];
    t[1] += f[1];
  }
  from.q.forEach((n, i) => (into.q[i] = (into.q[i] ?? 0) + n));
  into.started += from.started;
  into.checks[0] += from.checks[0];
  into.checks[1] += from.checks[1];
}

/** The p95 as the upper bound of the bucket that holds it; null with no samples. */
export function p95Ms(q: readonly number[]): number | null {
  const total = q.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const want = Math.ceil(total * 0.95);
  let seen = 0;
  for (let i = 0; i < q.length; i++) {
    seen += q[i] as number;
    if (seen >= want) return QUEUE_BOUNDS_MS[i] ?? QUEUE_BOUNDS_MS[QUEUE_BOUNDS_MS.length - 1]!;
  }
  return null;
}

export interface IncidentRecord {
  /** The provider's incident id. */
  id: string;
  name: string;
  impact: string;
  startedAt: number;
  /** Null while the incident is open. */
  resolvedAt: number | null;
  /** What Turntable did inside the window. Frozen once the incident is resolved. */
  behaviour: IncidentBehaviour | null;
}

export interface IncidentBehaviour {
  windowStart: number;
  windowEnd: number;
  jobsStarted: number;
  /** Check run writes that succeeded and attempted. */
  checksPosted: number;
  checksAttempted: number;
  probes: Partial<Record<Component, { ok: number; total: number }>>;
  p95QueueMs: number | null;
  /** Did runs keep starting? */
  runsKeptStarting: boolean;
  /** Did checks keep posting? Null when none were attempted in the window. */
  checksKeptPosting: boolean | null;
}

interface Persisted {
  v: 1;
  fine: Record<string, Tally>;
  days: Record<string, Tally>;
  incidents: IncidentRecord[];
  /** The last time a sample was taken, to count the minutes the server was down. */
  last?: number;
}

export const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface StatusStoreOptions {
  /** JSON file for the record. Without one the record lives in memory only. */
  file?: string;
  now?: () => number;
}

export class StatusStore {
  #fine = new Map<number, Tally>();
  #days = new Map<string, Tally>();
  #incidents = new Map<string, IncidentRecord>();
  #file: string | undefined;
  #now: () => number;
  #dirty = false;
  #last: number | undefined;

  constructor(o: StatusStoreOptions = {}) {
    this.#file = o.file;
    this.#now = o.now ?? Date.now;
    if (this.#file) this.#load(this.#file);
  }

  #load(file: string): void {
    let p: Persisted;
    try {
      p = JSON.parse(readFileSync(file, "utf8")) as Persisted;
    } catch {
      return; // first run, or an unreadable file: start empty, never fail the server
    }
    if (p.v !== 1) return;
    for (const [k, t] of Object.entries(p.fine ?? {})) this.#fine.set(Number(k), t);
    for (const [k, t] of Object.entries(p.days ?? {})) this.#days.set(k, t);
    for (const i of p.incidents ?? []) this.#incidents.set(i.id, i);
    if (typeof p.last === "number") this.#last = p.last;
  }

  /** The last sample time the record knows of (persisted), if any. */
  lastSampleAt(): number | undefined {
    return this.#last;
  }

  /**
   * Counts every sample minute between the last recorded one and `now` as a failed API probe: the
   * record is taken by the process it measures, so a minute with no sample means the server was
   * down. Capped at the 90 days the page shows. Call once at start, before the first sample.
   */
  markDowntime(now: number, everyMs: number): number {
    const last = this.#last;
    if (last === undefined) return 0;
    let n = 0;
    for (
      let t = last + everyMs;
      t <= now - everyMs / 2 && n < (DAYS * DAY_MS) / everyMs;
      t += everyMs
    ) {
      this.observe("api", false, t);
      n++;
    }
    return n;
  }

  /**
   * Forgets the last sample time. Called at boot when the page is off: the time the page was off
   * is not downtime, so re-enabling it must not count the gap as missed samples.
   */
  clearLast(): void {
    if (this.#last === undefined) return;
    this.#last = undefined;
    this.#dirty = true;
  }

  /** Notes that a sample was taken at `at`. */
  sampled(at: number): void {
    this.#last = at;
    this.#dirty = true;
  }

  #tallies(at: number): [Tally, Tally] {
    const b = Math.floor(at / BUCKET_MS) * BUCKET_MS;
    let f = this.#fine.get(b);
    if (!f) this.#fine.set(b, (f = emptyTally()));
    const dk = dayKey(at);
    let d = this.#days.get(dk);
    if (!d) this.#days.set(dk, (d = emptyTally()));
    return [f, d];
  }

  /** One probe or one real call of a component. */
  observe(component: Component, ok: boolean, at: number = this.#now()): void {
    for (const t of this.#tallies(at)) {
      const r = (t.c[component] ??= [0, 0]);
      if (ok) r[0]++;
      r[1]++;
    }
    this.#dirty = true;
  }

  /** A job started after waiting `waitMs` in the queue. */
  jobStarted(waitMs: number, at: number = this.#now()): void {
    let i = QUEUE_BOUNDS_MS.findIndex((b) => waitMs <= b);
    if (i < 0) i = QUEUE_BOUNDS_MS.length;
    for (const t of this.#tallies(at)) {
      t.q[i] = (t.q[i] ?? 0) + 1;
      t.started++;
    }
    this.#dirty = true;
  }

  /** A check run write to GitHub. */
  checkPosted(ok: boolean, at: number = this.#now()): void {
    for (const t of this.#tallies(at)) {
      if (ok) t.checks[0]++;
      t.checks[1]++;
    }
    this.#dirty = true;
  }

  /** The tally of `[from, to)` from the fine buckets (10 minute resolution). */
  window(from: number, to: number): Tally {
    const out = emptyTally();
    for (const [b, t] of this.#fine) if (b + BUCKET_MS > from && b < to) addTally(out, t);
    return out;
  }

  day(key: string): Tally | undefined {
    return this.#days.get(key);
  }

  incidents(): IncidentRecord[] {
    return [...this.#incidents.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Records or updates a provider incident. A resolved incident that already has its behaviour is
   * frozen: later polls cannot rewrite it.
   */
  upsertIncident(i: Omit<IncidentRecord, "behaviour">): IncidentRecord {
    const prev = this.#incidents.get(i.id);
    if (prev?.resolvedAt !== null && prev?.behaviour) return prev;
    const end = i.resolvedAt ?? this.#now();
    // A window the record does not cover has no behaviour to show: never a made-up "did not start".
    // Fine buckets cover seven days, so an older incident keeps what it had, or nothing.
    let behaviour = this.#covers(i.startedAt, end) ? this.behaviourDuring(i.startedAt, end) : null;
    if (!behaviour && prev?.behaviour) behaviour = prev.behaviour;
    const rec: IncidentRecord = { ...i, behaviour };
    this.#incidents.set(i.id, rec);
    this.#dirty = true;
    return rec;
  }

  /** True when the fine buckets reach back to `start` and hold a probe inside the window. */
  #covers(start: number, end: number): boolean {
    let first = Infinity;
    for (const b of this.#fine.keys()) if (b < first) first = b;
    if (!(start >= first) || start < this.#now() - FINE_RETENTION_MS) return false;
    const w = this.window(start, end);
    // The api probe runs once a minute while the page is on (and missed minutes count as down), so
    // a window with far fewer probes than minutes spans time the page was off: no behaviour.
    const minutes = Math.max(1, (end - start) / 60_000);
    return (w.c.api?.[1] ?? 0) >= Math.ceil(minutes / 2);
  }

  behaviourDuring(start: number, end: number): IncidentBehaviour {
    const t = this.window(start, end);
    const probes: IncidentBehaviour["probes"] = {};
    for (const k of COMPONENTS) {
      const r = t.c[k];
      if (r) probes[k] = { ok: r[0], total: r[1] };
    }
    return {
      windowStart: start,
      windowEnd: end,
      jobsStarted: t.started,
      checksPosted: t.checks[0],
      checksAttempted: t.checks[1],
      probes,
      p95QueueMs: p95Ms(t.q),
      runsKeptStarting: t.started > 0,
      checksKeptPosting: t.checks[1] === 0 ? null : t.checks[0] / t.checks[1] >= 0.9,
    };
  }

  prune(): void {
    const now = this.#now();
    for (const b of this.#fine.keys()) if (b < now - FINE_RETENTION_MS) this.#fine.delete(b);
    const cutoff = dayKey(now - (DAYS + 1) * DAY_MS);
    for (const k of this.#days.keys()) if (k < cutoff) this.#days.delete(k);
    for (const [id, i] of this.#incidents)
      if ((i.resolvedAt ?? i.startedAt) < now - DAYS * DAY_MS) this.#incidents.delete(id);
    this.#dirty = true;
  }

  /** Writes the record when it changed. Atomic: a crash leaves the old file or the new one. */
  flush(): void {
    if (!this.#file || !this.#dirty) return;
    const p: Persisted = {
      v: 1,
      fine: Object.fromEntries(this.#fine),
      days: Object.fromEntries(this.#days),
      incidents: [...this.#incidents.values()],
      ...(this.#last !== undefined ? { last: this.#last } : {}),
    };
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
    renameSync(tmp, this.#file);
    this.#dirty = false;
  }
}
