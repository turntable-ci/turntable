// Claim-to-act-start latency (#832): the time from a job's claim to the moment act starts, which is
// what a warm pool shortens. Kept in this process like the create stats; a restart starts empty.
// The p50 and p95 are read per source (`warm` for a pooled sandbox, `cold` for a fresh create), so
// before and after are two readings of the same instance.

const WINDOW_MS = 60 * 60_000;
export type LatencySource = "warm" | "cold";

export function percentile(sorted: readonly number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export class ClaimLatency {
  readonly #s = new Map<LatencySource, { at: number; ms: number }[]>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  record(source: LatencySource, ms: number): void {
    const at = this.#now();
    const list = (this.#s.get(source) ?? []).filter((x) => at - x.at < WINDOW_MS);
    list.push({ at, ms });
    this.#s.set(source, list);
  }

  snapshot(): { source: LatencySource; n: number; p50: number; p95: number }[] {
    const at = this.#now();
    const out: { source: LatencySource; n: number; p50: number; p95: number }[] = [];
    for (const [source, list] of this.#s) {
      const v = list
        .filter((x) => at - x.at < WINDOW_MS)
        .map((x) => x.ms)
        .sort((a, b) => a - b);
      if (v.length === 0) continue;
      out.push({
        source,
        n: v.length,
        p50: percentile(v, 50) as number,
        p95: percentile(v, 95) as number,
      });
    }
    return out;
  }
}

export const processClaimLatency = new ClaimLatency();
