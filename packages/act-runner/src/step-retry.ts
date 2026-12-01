// Opt-in step retry (#741): a `run:` step that fails with a known transient signature is run once
// more, at most once, and the retry is recorded on the step.
//
// act runs a whole job in one process, so a step cannot be re-run from outside it. Instead the
// workflow file is edited as it is uploaded (text insertions only, the rest of the file is kept
// byte for byte): each `run:` step that uses the default shell, bash
// or sh gets a `shell:` template that starts `tt-retry` in front of the interpreter. `tt-retry`
// lives in the step shim directory (first on PATH, host mode only), runs the interpreter on the
// step's script, keeps the tail of its output, and runs it again once when the step failed and
// that tail holds a signature below. It prints one marker line each time, which the runner counts
// per step (job-exec.ts) and stores as `retries`.
//
// Never retried: a job with an `environment:`, a step with `TT_NO_RETRY` set in its env, a step that passed, a step whose failure shows no signature (a test assertion, a
// policy refusal, a lint error), a step killed by a timeout or a cancel, a `uses:` step, and a step
// with another `shell:` (python, pwsh, a custom template). The list is a whitelist, so a refusal
// by the egress policy or the secrets proxy (which is not one of these) is never run again.
import { isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";

/** The marker `tt-retry` prints, one line per retry. The runner counts these per step. */
export const RETRY_MARKER = "[turntable] step retry:";

/**
 * Transient failures worth one more run, in the forms real tools print: npm and node network
 * errors, a curl transfer error, a registry pull timeout or a 503 or 504. An extended regex per
 * entry, anchored to the start of a line and matched case-insensitively against the last lines of
 * the step's output. curl 28 (a timeout) and git's own failures are left out: git exits 128, which
 * the wrapper never retries, and a 502 is how the proxy answers a policy refusal. A bare
 * "ECONNRESET" or "status 503" is not enough: a test that asserts on such text is not a flaky
 * network. Name-resolution, refused-connection and 401 or 403 failures are left out on purpose:
 * under \`egress: none\` or a policy refusal they are what a blocked job shows.
 */
export const TRANSIENT_SIGNATURES: readonly string[] = [
  "^npm (ERR!|error) .*(ECONNRESET|ETIMEDOUT|socket hang up)",
  "^(npm ERR! )?(Error|FetchError): (read |connect |write )?(ECONNRESET|ETIMEDOUT)",
  "^(npm (ERR!|error) (network )?)?request to https?://[^ ]+ failed, reason: .*(ECONNRESET|ETIMEDOUT|socket hang up)",
  "^curl: \\((35|52|55)\\)",
  "^curl: \\(56\\) (Recv failure|OpenSSL|Failure when receiving)",
  "^(curl: \\(22\\) |error: )The requested URL returned error: 50[34]",
  "^(error pulling image|received unexpected HTTP status|Error response from daemon).*(: 50[34] (Service Unavailable|Gateway Time-?out)|TLS handshake timeout)",
  "net/http: TLS handshake timeout$",
];

/**
 * How many lines at the very end of the step's output are searched for a signature: the final
 * error report, not the whole log. Each signature is also anchored to the start of a line.
 */
export const RETRY_TAIL_LINES = 8;

/** Where `tt-retry` is installed: beside the step shims. */
export const retryPath = (shimDir: string): string => `${shimDir}/tt-retry`;

/**
 * The wrapper. Args: the interpreter and its arguments, the step's script file last. POSIX sh.
 * Output is passed through live (tee), the exit code is read from a file so the pipe does not hide
 * it, and the second run's exit code is the step's.
 */
export const STEP_RETRY_SCRIPT = `#!/bin/sh
# Turntable step retry: see packages/act-runner/src/step-retry.ts.
# A step that opted out (TT_NO_RETRY set and not empty) runs plainly.
[ -z "\${TT_NO_RETRY:-}" ] || exec "$@"
out=$(mktemp 2>/dev/null) || exec "$@"
fifo="$out.fifo"
wpid=$$
stopped=
child=
watch=
cleanup() { rm -f "$out" "$fifo"; }
trap cleanup EXIT
# act's step timeout and cancel SIGKILL this wrapper, which cannot be trapped. A watcher then sends
# TERM to the step (the shim, which takes its interpreter's group down) and removes the output.
# A TERM, INT or HUP sent to the wrapper is passed on the same way and the step is never retried.
trap 'stopped=1; [ -z "$child" ] || kill -TERM "$child" 2>/dev/null' TERM INT HUP
run() {
  rm -f "$fifo"
  mkfifo "$fifo" || return 125
  : > "$out"
  tee "$out" < "$fifo" &
  tee=$!
  "$@" > "$fifo" 2>&1 &
  child=$!
  ( while kill -0 "$wpid" 2>/dev/null; do sleep 1; done
    kill -TERM "$child" 2>/dev/null; sleep 1; rm -f "$out" "$fifo" ) < /dev/null > /dev/null 2>&1 &
  watch=$!
  wait "$child"; code=$?
  while kill -0 "$child" 2>/dev/null; do wait "$child"; code=$?; done
  wait "$tee"
  kill "$watch" 2>/dev/null
  child=
  return "$code"
}
run "$@" && exit 0
code=$?
[ -z "$stopped" ] || exit "$code"
[ "$code" -lt 126 ] || exit "$code"
if tail -n ${RETRY_TAIL_LINES} "$out" | grep -Eiq '${TRANSIENT_SIGNATURES.join("|")}'; then
  printf '%s %s\\n' '${RETRY_MARKER}' 'the step failed with a transient error, running it once more'
  run "$@"
  exit $?
fi
exit "$code"
`;

/** Installs the wrapper. Args: shim dir, script text. */
export const INSTALL_RETRY_SH = `set -eu
mkdir -p "$1"
printf '%s\\n' "$2" > "$1/tt-retry"
chmod 0755 "$1/tt-retry"
`;

/**
 * What act runs for each shell, with no wrapper. A step with no `shell:` anywhere gets act's own
 * `bash -e {0}`, with no pipefail (act adds pipefail only when `shell: bash` is named), so the
 * step must pass or fail the same way with or without a retry. The proxy answers its policy
 * refusals as 502, so 502 is not a signature; only 503 and 504 are.
 */
export const SHELLS: Record<string, string> = {
  bash: "bash --noprofile --norc -e -o pipefail {0}",
  sh: "sh -e {0}",
};
export const DEFAULT_SHELL = "bash -e {0}";

const str = (n: unknown): string | undefined =>
  isScalar(n) && typeof n.value === "string" ? n.value : undefined;

function defaultShell(doc: Document, path: (string | number)[]): string | undefined {
  const n = doc.getIn([...path, "defaults", "run", "shell"], true);
  return n === undefined ? undefined : (str(n) ?? "?");
}

/**
 * The workflow text with a retrying `shell:` on every step that can have one. The YAML is parsed
 * only to find positions: the edits are inserted into the original text, so every other byte
 * (comments, quoting, `on`, `yes`, `0123`, `1e3`, line width) stays as written. Text it cannot
 * parse, or a workflow with no such step, comes back unchanged: a retry is never a reason to fail
 * a job. A step written in flow style (`- { run: x }`) is left alone.
 */
export function wrapStepsForRetry(
  text: string,
  shimDir: string,
): { text: string; wrapped: number } {
  let doc: Document;
  try {
    doc = parseDocument(text);
  } catch {
    return { text, wrapped: 0 };
  }
  if (doc.errors.length > 0) return { text, wrapped: 0 };
  const jobs = doc.get("jobs", true);
  if (!isMap(jobs)) return { text, wrapped: 0 };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // [start, end, replacement]: an insertion has start === end.
  const edits: [number, number, string][] = [];
  const workflowShell = defaultShell(doc, []);
  for (const jobPair of jobs.items) {
    const jobId = str(jobPair.key);
    if (jobId === undefined || !isMap(jobPair.value)) continue;
    // A deployment (a job with an `environment:`) is never retried: its steps have side effects.
    if (jobPair.value.has("environment")) continue;
    const steps = jobPair.value.get("steps", true);
    if (!isSeq(steps)) continue;
    const jobShell = defaultShell(doc, ["jobs", jobId]) ?? workflowShell;
    for (const step of steps.items) {
      if (!isMap(step) || step.flow || typeof str(step.get("run", true)) !== "string") continue;
      const own = step.get("shell", true);
      const shell = own === undefined ? jobShell : (str(own) ?? "?");
      const template = shell === undefined ? DEFAULT_SHELL : SHELLS[shell];
      if (template === undefined) continue;
      const value = JSON.stringify(`${retryPath(shimDir)} ${template}`);
      if (own !== undefined) {
        const r = isScalar(own) ? own.range : null;
        if (!r) continue;
        edits.push([r[0], r[1], value]);
        continue;
      }
      const first = step.items[0]?.key;
      if (!isScalar(first) || !first.range || first.anchor || first.tag) continue;
      const r = first.range;
      const lineStart = text.lastIndexOf("\n", r[0] - 1) + 1;
      const indent = " ".repeat(r[0] - lineStart);
      edits.push([r[0], r[0], `shell: ${value}${eol}${indent}`]);
    }
  }
  if (edits.length === 0) return { text, wrapped: 0 };
  let out = text;
  for (const [start, end, rep] of edits.sort((x, y) => y[0] - x[0])) {
    out = out.slice(0, start) + rep + out.slice(end);
  }
  return { text: out, wrapped: edits.length };
}
