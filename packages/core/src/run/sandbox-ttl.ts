// A sandbox that reaches its TTL is reaped by the provider, and the job then fails with whatever
// the provider says about a missing sandbox (#1060: a raw "failed to resolve container IP"). This
// is the one place that names that outcome and the warning that comes before it. Pure.

/** The log warns this long before the sandbox's TTL ends. */
export const TTL_WARN_BEFORE_MS = 2 * 60_000;

/**
 * Clock slack when deciding that a failure was the TTL reap: the provider's clock starts before
 * ours (it creates the sandbox, then we record the time), so the reap can land a little early.
 */
export const TTL_REAP_SLACK_MS = 30_000;

/** The line appended to the job log two minutes before the TTL. */
export function ttlWarningLine(ttlSeconds: number): string {
  return `[turntable] this sandbox stops in 2 minutes (TTL ${ttlSeconds} s)\n`;
}

/** Milliseconds from sandbox creation until the warning, or undefined when the TTL is too short to warn. */
export function ttlWarningDelayMs(ttlSeconds: number): number | undefined {
  const ms = ttlSeconds * 1000 - TTL_WARN_BEFORE_MS;
  return ms > 0 ? ms : undefined;
}

/** True when a sandbox created at `createdAt` was at (or within the slack of) its TTL at `now`. */
export function reachedTtl(ttlSeconds: number, createdAt: number, now: number): boolean {
  return now - createdAt >= ttlSeconds * 1000 - TTL_REAP_SLACK_MS;
}

/** The attempt's reason when the sandbox was reaped at its TTL. Starts with `sandbox_ttl:`. */
export function ttlReason(ttlSeconds: number, createdAt: number, now: number): string {
  const age = Math.max(ttlSeconds, Math.round((now - createdAt) / 1000));
  return `sandbox_ttl: the sandbox reached its ${ttlSeconds} s limit after ${age} s; split the job into shorter jobs, or use a size class with a longer TTL`;
}

/** Arms the 2 minute warning; returns the timer to clear, or undefined when the TTL is too short. */
export function armTtlWarning(
  ttlSeconds: number,
  push: (line: string) => void,
  timer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
): ReturnType<typeof setTimeout> | undefined {
  const delay = ttlWarningDelayMs(ttlSeconds);
  if (delay === undefined) return undefined;
  const t = timer(() => push(ttlWarningLine(ttlSeconds)), delay);
  t.unref?.();
  return t;
}

/**
 * An `infra_error` that landed at or past the sandbox's TTL is the reap: its reason and kind, or
 * undefined for any other outcome (or when the TTL was not reached).
 */
export function ttlReapOutcome(
  state: string,
  ttl: { ttlSeconds: number; createdAt: number } | undefined,
  now: number,
): { reason: string; infraKind: "sandbox_ttl" } | undefined {
  if (state !== "infra_error" || !ttl || !reachedTtl(ttl.ttlSeconds, ttl.createdAt, now))
    return undefined;
  return { reason: ttlReason(ttl.ttlSeconds, ttl.createdAt, now), infraKind: "sandbox_ttl" };
}
