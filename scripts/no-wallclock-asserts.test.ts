// A wall-clock `toBeLessThan(<ms>)` fails on a slow CI runner for no code reason. Timing bounds go
// through `within` (scripts/perf-bound.ts), which only asserts in the nightly TT_PERF=1 run; the
// bound a test protects is asserted deterministically beside it. This guard fails on a raw one.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

/** An `expect(<timing>).toBeLessThan(...)` line: a clock read or a conventionally named duration. */
export const WALLCLOCK =
  /expect\((?=[^;]*(?:performance\.now\(\)|Date\.now\(\)\s*-|\b(?:took|ms|lag|maxLag|maxGap|worst|waited|elapsed|maxMs|[\w.]*\.ms)\b))[^;]*\)\s*\.toBeLessThan(?:OrEqual)?\(/;

function testFiles(): string[] {
  const out: string[] = [];
  for (const p of readdirSync(join(root, "packages"))) {
    const dir = join(root, "packages", p, "tests");
    if (!existsSync(dir)) continue;
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === "node_modules") continue;
        if (e.isDirectory()) walk(join(d, e.name));
        else if (e.name.endsWith(".ts")) out.push(join(d, e.name));
      }
    };
    walk(dir);
  }
  return out;
}

describe("no wall-clock assertions in the merge-queue suites", () => {
  test("the pattern matches timing asserts and not size asserts", () => {
    expect(WALLCLOCK.test("expect(Date.now() - t0).toBeLessThan(1000);")).toBe(true);
    expect(WALLCLOCK.test("expect(performance.now() - t).toBeLessThan(50);")).toBe(true);
    expect(WALLCLOCK.test("expect(ms).toBeLessThan(200);")).toBe(true);
    expect(WALLCLOCK.test("expect(text.length).toBeLessThan(2000);")).toBe(false);
    expect(WALLCLOCK.test("expect(returned).toBeLessThan(2 * 64 * 1024);")).toBe(false);
  });

  test("no packages/*/tests file asserts a duration with toBeLessThan", () => {
    const bad: string[] = [];
    for (const f of testFiles()) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (WALLCLOCK.test(line))
            bad.push(`${f.slice(root.length + 1)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(bad).toEqual([]);
  });
});
