// Opt-in step retry (#741): a `run:` step that fails with a known transient signature is run once
// more, at most once, and the retry is recorded on the step.
//
// act runs a whole job in one process, so a step cannot be re-run from outside it. Instead the
// workflow file is rewritten as it is uploaded: each `run:` step that uses the default shell, bash
// or sh gets a `shell:` template that starts `tt-retry` in front of the interpreter. `tt-retry`
// lives in the step shim directory (first on PATH, host mode only), runs the interpreter on the
// step's script, keeps the tail of its output, and runs it again once when the step failed and
// that tail holds a signature below. It prints one marker line each time, which the runner counts
// per step (job-exec.ts) and stores as `retries`.
//
// Never retried: a step that passed, a step whose failure shows no signature (a test assertion, a
// policy refusal, a lint error), a step killed by a timeout or a cancel, a `uses:` step, and a step
// with another `shell:` (python, pwsh, a custom template). The list is a whitelist, so a refusal
// by the egress policy or the secrets proxy (which is not one of these) is never run again.
import { isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";

/** The marker `tt-retry` prints, one line per retry. The runner counts these per step. */
export const RETRY_MARKER = "[turntable] step retry:";

/**
 * Transient failures worth one more run: a connection reset or timeout, a TLS handshake timeout,
 * and a 502, 503 or 504 from a registry or gateway. An extended regex, matched case-insensitively
 * against the last lines of the step's output. Name-resolution and 403 or 401 failures are left
 * out on purpose: under `egress: none` or a policy refusal they are what a blocked job shows.
 */
export const TRANSIENT_SIGNATURES: readonly string[] = [
  "ECONNRESET",
  "ETIMEDOUT",
  "socket hang up",
  "connection reset by peer",
  "TLS handshake timeout",
  "(status|error|HTTP)[ :]+(code )?50[234]([^0-9]|$)",
  "50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)",
  "Service Temporarily Unavailable",
];

/** How many lines at the end of the step's output are searched for a signature. */
export const RETRY_TAIL_LINES = 40;

/** Where `tt-retry` is installed: beside the step shims. */
export const retryPath = (shimDir: string): string => `${shimDir}/tt-retry`;

/**
 * The wrapper. Args: the interpreter and its arguments, the step's script file last. POSIX sh.
 * Output is passed through live (tee), the exit code is read from a file so the pipe does not hide
 * it, and the second run's exit code is the step's.
 */
export const STEP_RETRY_SCRIPT = `#!/bin/sh
# Turntable step retry: see packages/act-runner/src/step-retry.ts.
out=$(mktemp 2>/dev/null) && rc=$(mktemp 2>/dev/null) || exec "$@"
trap 'rm -f "$out" "$rc"' EXIT
run() {
  : > "$rc"
  { "$@"; echo $? > "$rc"; } 2>&1 | tee "$out"
  code=
  read code < "$rc" || :
  # No code: the step's shell was killed (a step timeout or a cancel). Never retried.
  [ -n "$code" ] || return 1
  ran=1
  return "$code"
}
run "$@" && exit 0
code=$?
[ "$ran" = 1 ] || exit "$code"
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

const DEFAULT_SHELL = "bash -e {0}";
const SHELLS: Record<string, string> = {
  bash: "bash --noprofile --norc -e -o pipefail {0}",
  sh: "sh -e {0}",
};

const str = (n: unknown): string | undefined =>
  isScalar(n) && typeof n.value === "string" ? n.value : undefined;

function defaultShell(doc: Document, path: (string | number)[]): string | undefined {
  const n = doc.getIn([...path, "defaults", "run", "shell"], true);
  return n === undefined ? undefined : (str(n) ?? "?");
}

/**
 * The workflow text with a retrying `shell:` on every step that can have one. Text it cannot parse,
 * or a workflow with no such step, comes back unchanged: a retry is never a reason to fail a job.
 */
export function wrapStepsForRetry(text: string): { text: string; wrapped: number } {
  let doc: Document;
  try {
    doc = parseDocument(text);
  } catch {
    return { text, wrapped: 0 };
  }
  if (doc.errors.length > 0) return { text, wrapped: 0 };
  const jobs = doc.get("jobs", true);
  if (!isMap(jobs)) return { text, wrapped: 0 };
  let wrapped = 0;
  const workflowShell = defaultShell(doc, []);
  for (const jobPair of jobs.items) {
    const jobId = str(jobPair.key);
    if (jobId === undefined || !isMap(jobPair.value)) continue;
    const steps = jobPair.value.get("steps", true);
    if (!isSeq(steps)) continue;
    const jobShell = defaultShell(doc, ["jobs", jobId]) ?? workflowShell;
    for (const step of steps.items) {
      if (!isMap(step) || typeof str(step.get("run", true)) !== "string") continue;
      const own = step.get("shell", true);
      const shell = own === undefined ? jobShell : (str(own) ?? "?");
      const template = shell === undefined ? DEFAULT_SHELL : SHELLS[shell];
      if (template === undefined) continue;
      step.set("shell", `tt-retry ${template}`);
      wrapped++;
    }
  }
  return wrapped === 0 ? { text, wrapped } : { text: String(doc), wrapped };
}
