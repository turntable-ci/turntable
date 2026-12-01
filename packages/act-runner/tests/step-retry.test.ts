import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActParser } from "../src/events";
import { STEP_SHIM } from "../src/step-env";
import {
  DEFAULT_SHELL,
  RETRY_MARKER,
  STEP_RETRY_SCRIPT,
  wrapStepsForRetry,
} from "../src/step-retry";

const SHIMS = "/tt/shims";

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
    const r = runWrapper("npm ERR! code ECONNRESET", 5, 3);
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

  test("test assertions that mention a status or an error name are never retried", () => {
    for (const t of [
      "AssertionError: expected status 503 to equal 200",
      "Tests: 1 failed (handles ECONNRESET from the mock)",
      "maps upstream failure to 502 Bad Gateway",
    ]) {
      expect(runWrapper(t, 1).runs).toBe(1);
    }
  });

  test("curl and npm transport errors are transient", () => {
    expect(runWrapper("curl: (56) Recv failure: Connection reset by peer", 1).runs).toBe(2);
    expect(runWrapper("npm ERR! code ECONNRESET", 1).runs).toBe(2);
  });

  test("proxy refusals and name-resolution failures are never retried", () => {
    for (const t of [
      "curl: (56) CONNECT tunnel failed, response 403",
      "curl: (56) Received HTTP code 502 from proxy after CONNECT",
      "npm error network request to https://registry.example/x failed, reason: getaddrinfo ENOTFOUND registry.example",
      "Error response from daemon: Get https://registry.example/v2/: dial tcp: lookup registry.example: i/o timeout",
    ]) {
      expect(runWrapper(t, 1).runs).toBe(1);
    }
  });

  test("CONNECT refusals, 429 quotas, proxy 502s and ENOTFOUND are never retried", () => {
    for (const t of [
      "curl: (56) CONNECT tunnel failed, response 403",
      "curl: (56) CONNECT tunnel failed, response 429",
      "curl: (56) CONNECT tunnel failed, response 502",
      "curl: (56) Received HTTP code 403 from proxy after CONNECT",
      "fatal: unable to access 'https://x/y.git/': CONNECT tunnel failed, response 502",
      "curl: (22) The requested URL returned error: 429",
      "curl: (22) The requested URL returned error: 502",
      "Error response from daemon: received unexpected HTTP status: 502 Bad Gateway",
      "Error response from daemon: unexpected status from HEAD request to https://ghcr.io/v2/org/app/manifests/1.504.0: 502 Bad Gateway",
      "Error response from daemon: unexpected status from HEAD request to https://ghcr.io/v2/org/app/manifests/sha256:ab503cd: 502 Bad Gateway",
      "Error response from daemon: unexpected status from HEAD request to https://ghcr.io/v2/org/app/manifests/v503: 403 Forbidden",
      "Error response from daemon: manifest for ghcr.io/org/app:2.503 not found: manifest unknown",
      "npm error code ENOTFOUND\nnpm error getaddrinfo ENOTFOUND registry.example",
    ]) {
      const r = runWrapper(t, 1);
      expect(r.runs).toBe(1);
      expect(r.out).not.toContain(RETRY_MARKER);
    }
  });

  test("registry 503 and 504 statuses are still transient", () => {
    expect(
      runWrapper(
        "Error response from daemon: received unexpected HTTP status: 503 Service Unavailable",
        1,
      ).runs,
    ).toBe(2);
    expect(
      runWrapper(
        "Error response from daemon: unexpected status from HEAD request to https://ghcr.io/v2/a/manifests/v1: 504 Gateway Timeout",
        1,
      ).runs,
    ).toBe(2);
  });

  test("TT_NO_RETRY opts the step out", () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-retry-"));
    dirs.push(dir);
    const wrapper = join(dir, "tt-retry");
    writeFileSync(wrapper, STEP_RETRY_SCRIPT, { mode: 0o755 });
    const count = join(dir, "count");
    writeFileSync(count, "");
    const script = join(dir, "step.sh");
    writeFileSync(script, `echo x >> ${count}; echo 'npm ERR! code ECONNRESET'; exit 1\n`);
    const p = Bun.spawnSync(["sh", wrapper, "sh", script], {
      env: { ...process.env, TT_NO_RETRY: "1" },
    });
    expect(p.exitCode).toBe(1);
    expect(readFileSync(count, "utf8").split("\n").filter(Boolean).length).toBe(1);
  });

  test("a SIGKILL of the wrapper still takes the step down (the shim's kill guard)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-retry-"));
    dirs.push(dir);
    const shims = join(dir, "shims");
    Bun.spawnSync(["mkdir", "-p", shims]);
    writeFileSync(join(shims, "step-shim"), STEP_SHIM, { mode: 0o755 });
    Bun.spawnSync(["ln", "-s", "step-shim", join(shims, "sh")]);
    writeFileSync(join(shims, "tt-retry"), STEP_RETRY_SCRIPT, { mode: 0o755 });
    const marker = join(dir, "marker");
    const script = join(dir, "step.sh");
    writeFileSync(script, `sleep 4; echo survived > ${marker}\n`);
    const p = Bun.spawn([join(shims, "tt-retry"), "sh", script], {
      env: { ...process.env, PATH: `${shims}:${process.env.PATH}`, TURNTABLE_STEP_GRACE: "1" },
      stdout: "ignore",
      stderr: "ignore",
    });
    await Bun.sleep(1200);
    p.kill("SIGKILL");
    await Bun.sleep(5500);
    expect(existsSync(marker)).toBe(false);
  }, 15000);

  test("a signature far above the end of a long output is not seen", () => {
    const filler = Array.from({ length: 60 }, () => "line").join("\\n");
    expect(runWrapper(`npm ERR! code ECONNRESET\\n${filler}`, 1).runs).toBe(1);
  });

  test("a signature must start its line: quoted or indented mentions are not seen", () => {
    expect(runWrapper("  assert(out).toContain('curl: (56) Recv failure')", 1).runs).toBe(1);
  });

  test("curl 28 and git failures are not retried", () => {
    for (const t of [
      "curl: (28) Operation timed out after 30000 milliseconds",
      "fatal: unable to access 'https://x/y.git/': Connection timed out",
      "error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503",
    ]) {
      expect(runWrapper(t, 1, 128).runs).toBe(1);
    }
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
    const { text, wrapped } = wrapStepsForRetry(wf, SHIMS);
    expect(wrapped).toBe(2);
    expect(text).toContain(`shell: "${SHIMS}/tt-retry sh -e {0}"`);
    expect(text).toContain(`shell: "${SHIMS}/tt-retry bash --noprofile --norc -e -o pipefail {0}"`);
    expect(text).toContain("shell: python");
    expect(text).toContain("uses: actions/checkout@v4");
    expect(text).not.toContain("tt-retry pwsh");
  });

  test("a step with no shell anywhere gets act's own bash -e template, no pipefail", () => {
    const { text } = wrapStepsForRetry(
      "on: push\njobs:\n  a:\n    steps:\n      - run: x\n",
      SHIMS,
    );
    expect(DEFAULT_SHELL).toBe("bash -e {0}");
    expect(text).toContain(`shell: "${SHIMS}/tt-retry ${DEFAULT_SHELL}"`);
  });

  test("a job with an environment is never wrapped", () => {
    const wf2 =
      "on: push\njobs:\n  deploy:\n    environment: prod\n    steps:\n      - run: kubectl apply -f x\n  build:\n    steps:\n      - run: make\n";
    const r = wrapStepsForRetry(wf2, SHIMS);
    expect(r.wrapped).toBe(1);
    expect(r.text.match(/tt-retry/g)?.length).toBe(1);
  });

  test("everything but the wrapped steps is byte-identical (no re-serialising)", () => {
    const src = [
      "# keep me",
      "name:   ci",
      "on: push",
      "jobs:",
      "  a:",
      "    runs-on:   ubuntu-latest",
      "    env: { A: yes, B: 0123, C: 1e3, D: on, E: 'q' }   # trailing",
      "    steps:",
      "      - name: one",
      "        run: echo   one",
      "        with: { x: yes }",
      "      - { run: echo flow }",
      "      - run: |",
      "          echo a",
      "          echo b",
      "        shell: 'bash'",
      "        env:",
      "          V: 0123",
      "          W: 1e3",
      "          X: yes",
      "          Y: on",
      "",
      "",
    ].join("\n");
    const { text, wrapped } = wrapStepsForRetry(src, SHIMS);
    expect(wrapped).toBe(2);
    const lines = text.split("\n");
    const orig = src.split("\n");
    // Removing the three changed spots restores the original exactly.
    const restored = text
      .replace(`shell: "${SHIMS}/tt-retry ${DEFAULT_SHELL}"\n        `, "")
      .replace(`"${SHIMS}/tt-retry bash --noprofile --norc -e -o pipefail {0}"`, "'bash'");
    expect(restored).toBe(src);
    expect(lines.length).toBe(orig.length + 1);
    for (const keep of ["yes", "0123", "1e3", "on", "# trailing", "echo   one"]) {
      expect(text).toContain(keep);
    }
  });

  test("long lines are not re-folded", () => {
    const long = `echo ${"word ".repeat(40).trim()}`;
    const r = wrapStepsForRetry(`on: push\njobs:\n  a:\n    steps:\n      - run: ${long}\n`, SHIMS);
    expect(r.text).toContain(long);
  });

  test("unparseable text and workflows with no run step come back unchanged", () => {
    expect(wrapStepsForRetry("a: [", SHIMS)).toEqual({ text: "a: [", wrapped: 0 });
    const none = "on: push\njobs:\n  a:\n    steps:\n      - uses: x/y@v1\n";
    expect(wrapStepsForRetry(none, SHIMS)).toEqual({ text: none, wrapped: 0 });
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
