import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActParser } from "../src/events";
import { RETRY_MARKER, STEP_RETRY_SCRIPT, wrapStepsForRetry } from "../src/step-retry";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Runs the wrapper on a script that fails `failures` times (printing `text`), then passes. */
function runWrapper(text: string, failures: number, fail = 1) {
  const dir = mkdtempSync(join(tmpdir(), "tt-retry-"));
  dirs.push(dir);
  const wrapper = join(dir, "tt-retry");
  writeFileSync(wrapper, STEP_RETRY_SCRIPT, { mode: 0o755 });
  const count = join(dir, "count");
  writeFileSync(count, "0");
  const script = join(dir, "step.sh");
  writeFileSync(
    script,
    `n=$(cat ${count}); echo $((n+1)) > ${count}\nif [ "$n" -lt ${failures} ]; then printf '%b\\n' '${text}'; exit ${fail}; fi\necho ok\n`,
  );
  const p = Bun.spawnSync(["sh", wrapper, "sh", script]);
  return {
    code: p.exitCode,
    out: p.stdout.toString(),
    runs: Number(readFileSync(count, "utf8")),
  };
}

describe("tt-retry wrapper", () => {
  test("a step that passes runs once and prints no marker", () => {
    const r = runWrapper("x", 0);
    expect(r).toMatchObject({ code: 0, runs: 1 });
    expect(r.out).not.toContain(RETRY_MARKER);
  });

  test("a transient failure is run once more and the marker is printed", () => {
    const r = runWrapper("npm ERR! code ECONNRESET", 1);
    expect(r).toMatchObject({ code: 0, runs: 2 });
    expect(r.out.split(RETRY_MARKER).length - 1).toBe(1);
  });

  test("a registry 503 is transient", () => {
    expect(runWrapper("error: The requested URL returned error: 503", 1).runs).toBe(2);
  });

  test("at most once: a second transient failure fails the step", () => {
    const r = runWrapper("read ECONNRESET", 5, 3);
    expect(r).toMatchObject({ code: 3, runs: 2 });
  });

  test("a test assertion is never retried", () => {
    const r = runWrapper("expected 1 to equal 2", 1);
    expect(r).toMatchObject({ code: 1, runs: 1 });
    expect(r.out).not.toContain(RETRY_MARKER);
  });

  test("a 403 policy refusal is never retried", () => {
    expect(runWrapper("HTTP 403 Forbidden: blocked by policy", 1).runs).toBe(1);
  });

  test("a signature far above the end of a long output is not seen", () => {
    const filler = Array.from({ length: 60 }, () => "line").join("\\n");
    expect(runWrapper(`ECONNRESET\\n${filler}`, 1).runs).toBe(1);
  });
});

describe("wrapStepsForRetry", () => {
  const wf = `name: ci
on: push
defaults:
  run:
    shell: sh
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo default
      - run: echo bash
        shell: bash
      - run: print(1)
        shell: python
  b:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: pwsh
    steps:
      - run: echo pwsh
`;

  test("wraps run steps with a known shell and leaves the rest", () => {
    const { text, wrapped } = wrapStepsForRetry(wf);
    expect(wrapped).toBe(2);
    expect(text).toContain("shell: tt-retry sh -e {0}");
    expect(text).toContain("shell: tt-retry bash --noprofile --norc -e -o pipefail {0}");
    expect(text).toContain("shell: python");
    expect(text).toContain("uses: actions/checkout@v4");
    expect(text).not.toContain("tt-retry pwsh");
  });

  test("a step with no shell anywhere gets the default bash template", () => {
    const { text } = wrapStepsForRetry("on: push\njobs:\n  a:\n    steps:\n      - run: x\n");
    expect(text).toContain("shell: tt-retry bash -e {0}");
  });

  test("unparseable text and workflows with no run step come back unchanged", () => {
    expect(wrapStepsForRetry("a: [")).toEqual({ text: "a: [", wrapped: 0 });
    const none = "on: push\njobs:\n  a:\n    steps:\n      - uses: x/y@v1\n";
    expect(wrapStepsForRetry(none)).toEqual({ text: none, wrapped: 0 });
  });
});

describe("marker lines in act's stream", () => {
  test("a marker is an output event for its step", () => {
    const p = createActParser();
    const line = JSON.stringify({
      jobID: "j",
      stepID: ["2"],
      raw_output: true,
      msg: `${RETRY_MARKER} the step failed with a transient error, running it once more\n`,
    });
    const [, ev] = p.push(`${line}\n`);
    expect(ev).toMatchObject({ type: "output", stepKey: "2" });
  });
});
