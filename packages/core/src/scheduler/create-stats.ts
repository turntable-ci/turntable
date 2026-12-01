// Sandbox create outcomes per provider (#814), kept in this process like the egress state: a
// restart starts empty. Doctor reads the recent timeout rate. Nothing here carries provider text.

const WINDOW_MS = 60 * 60_000;

type Sample = { at: number; timedOut: boolean };

/**
 * True when a create failure's reason is a timeout of the create itself (#829): the POST /sandbox
 * request timing out, or the sandbox not starting in time. A capacity check (GET /sandbox, usage)
 * that timed out is not one, and nor is a 4xx body that merely mentions a timeout.
 */
export function isCreateTimeout(reason: string | undefined): boolean {
  const r = reason ?? "";
  return (
    /^Daytona request timed out \(POST \/sandbox\)/i.test(r) ||
    /^Daytona request failed: POST \/sandbox \((TimeoutError|AbortError)\)/.test(r) ||
    /^Daytona sandbox did not start within /.test(r)
  );
}

/** True for Daytona's "failed to resolve container IP ... Is the Sandbox started?" (#814). */
export function isSandboxLostMessage(reason: string | undefined): boolean {
  return /failed to resolve container ip|is the sandbox started/i.test(reason ?? "");
}

export class CreateStats {
  readonly #samples = new Map<string, Sample[]>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  record(provider: string, timedOut: boolean): void {
    const at = this.#now();
    const list = (this.#samples.get(provider) ?? []).filter((x) => at - x.at < WINDOW_MS);
    list.push({ at, timedOut });
    this.#samples.set(provider, list);
  }

  /** Creates and timeouts in the last hour, per provider. */
  snapshot(): { provider: string; creates: number; timeouts: number }[] {
    const at = this.#now();
    const out: { provider: string; creates: number; timeouts: number }[] = [];
    for (const [provider, list] of this.#samples) {
      const recent = list.filter((x) => at - x.at < WINDOW_MS);
      if (recent.length === 0) continue;
      out.push({
        provider,
        creates: recent.length,
        timeouts: recent.filter((x) => x.timedOut).length,
      });
    }
    return out;
  }
}

export const processCreateStats = new CreateStats();

/** A create is slow when it took this many times the median of recent creates (#829). */
export const SLOW_CREATE_FACTOR = 3;
const SLOW_CREATE_MIN_SAMPLES = 5;
const SLOW_CREATE_MIN_MS = 30_000;

/**
 * Whether `createMs` is a slow create against `recentMs` (the durations of recent creates, own
 * included or not). Needs a few samples and a floor, so a fast provider's jitter is never flagged.
 */
export function slowCreate(
  createMs: number,
  recentMs: readonly number[],
): { medianMs: number; factor: number } | null {
  if (recentMs.length < SLOW_CREATE_MIN_SAMPLES) return null;
  const sorted = recentMs.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  const medianMs = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  if (medianMs <= 0 || createMs < SLOW_CREATE_MIN_MS) return null;
  const factor = createMs / medianMs;
  return factor >= SLOW_CREATE_FACTOR
    ? { medianMs: Math.round(medianMs), factor: Math.round(factor * 10) / 10 }
    : null;
}
