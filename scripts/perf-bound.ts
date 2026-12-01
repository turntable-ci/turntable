// Wall-clock bounds for tests. A timing assertion fails on a slow CI runner for no code reason, so
// the merge-queue suites never assert one: `within` is a no-op unless TT_PERF=1, which the nightly
// perf run sets. Bounds a test protects must also be asserted deterministically (row counts, call
// counts, bytes read, a fake clock) beside the `within` call. scripts/no-wallclock-asserts.test.ts
// fails on a raw wall-clock `toBeLessThan` in packages/*/tests.
import { expect } from "bun:test";

/** True in the nightly perf run (`TT_PERF=1`). */
export const PERF: boolean = process.env.TT_PERF === "1";

/** Assert `elapsedMs` is under `limitMs`, only in the nightly perf run. */
export function within(elapsedMs: number, limitMs: number): void {
  if (PERF) expect(elapsedMs).toBeLessThan(limitMs);
}
