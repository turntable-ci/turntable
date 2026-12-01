// The public shape of the record: what /status renders and /status.json exports.
import {
  COMPONENTS,
  DAYS,
  dayKey,
  p95Ms,
  type Component,
  type IncidentRecord,
  type StatusStore,
} from "./record";

export type ComponentState = "operational" | "degraded" | "outage" | "no_data";

export interface StatusDay {
  date: string;
  /** Percent of successful probes per component; null with no probes that day. */
  availability: Partial<Record<Component, number | null>>;
  /** Percent over all components' probes; null with none. */
  overall: number | null;
  p95QueueMs: number | null;
  jobsStarted: number;
}

export interface StatusExport {
  schema: "turntable.status.v1";
  generatedAt: string;
  current: Record<Component, ComponentState>;
  days: StatusDay[];
  incidents: IncidentRecord[];
}

const pct = (ok: number, total: number): number | null =>
  total === 0 ? null : Math.round((ok / total) * 10_000) / 100;

export function stateOf(ok: number, total: number): ComponentState {
  if (total === 0) return "no_data";
  const r = ok / total;
  return r >= 0.99 ? "operational" : r >= 0.5 ? "degraded" : "outage";
}

/** The last 90 days, oldest first, including today. */
export function buildStatus(store: StatusStore, now: number = Date.now()): StatusExport {
  const recent = store.window(now - 15 * 60_000, now + 1);
  const current = {} as Record<Component, ComponentState>;
  for (const c of COMPONENTS) {
    const r = recent.c[c];
    current[c] = r ? stateOf(r[0], r[1]) : "no_data";
  }
  const days: StatusDay[] = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const date = dayKey(now - i * 86_400_000);
    const t = store.day(date);
    const availability: StatusDay["availability"] = {};
    let ok = 0;
    let total = 0;
    for (const c of COMPONENTS) {
      const r = t?.c[c];
      availability[c] = r ? pct(r[0], r[1]) : null;
      if (r) {
        ok += r[0];
        total += r[1];
      }
    }
    days.push({
      date,
      availability,
      overall: pct(ok, total),
      p95QueueMs: t ? p95Ms(t.q) : null,
      jobsStarted: t?.started ?? 0,
    });
  }
  return {
    schema: "turntable.status.v1",
    generatedAt: new Date(now).toISOString(),
    current,
    days,
    incidents: store.incidents(),
  };
}
