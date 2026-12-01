// The commands a job's `run` steps call (#830), for the workflow preview. A rough shell read: it
// finds the first word of each simple command, and keeps only names the tool probe asks about, so
// a variable, a path or a shell function never counts as a missing tool. Pure; it returns names
// from the fixed probe list and nothing else from the file.
import { PROBE_TOOLS } from "../run/tool-probe";

const KNOWN = new Set(PROBE_TOOLS);
/** Words that come before the command in a simple command. */
const PREFIX = new Set([
  "sudo",
  "time",
  "exec",
  "env",
  "command",
  "xargs",
  "nohup",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
]);
const MAX_RUN_BYTES = 64 * 1024;

/** The probe-list commands one `run` script calls. */
export function commandsInScript(script: string): Set<string> {
  const out = new Set<string>();
  const text = script
    .slice(0, MAX_RUN_BYTES)
    .replaceAll(/\$\{\{[\s\S]*?\}\}/g, "X")
    // `${var}` and `${var:-x}` are expansions, not command groups.
    .replaceAll(/\$\{[^}\n]*\}/g, "X");
  // Continuations join; separators, pipes, subshells and substitutions start a new command.
  const segments = text.replaceAll(/\\\n/g, " ").split(/&&|\|\||[;|&\n(){}`]|\$\(/);
  for (const seg of segments) {
    const words = seg.trim().split(/\s+/);
    let i = 0;
    while (i < words.length) {
      const w = words[i]!;
      if (PREFIX.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || (w.startsWith("-") && i > 0)) i++;
      else break;
    }
    // `command -v X` and `command -V X` look a tool up; they do not call it.
    if (i >= 2 && words[i - 2] === "command" && /^-[vV]$/.test(words[i - 1]!)) continue;
    const cmd = words[i]?.replaceAll(/^["']|["']$/g, "");
    if (cmd && KNOWN.has(cmd)) out.add(cmd);
  }
  return out;
}

/** The probe-list commands the `run` steps of one job (a parsed workflow entry) call. */
export function jobCommands(job: unknown): Set<string> {
  const out = new Set<string>();
  if (job === null || typeof job !== "object") return out;
  const steps = (job as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return out;
  for (const st of steps) {
    const run = (st as { run?: unknown } | null)?.run;
    if (typeof run === "string") for (const c of commandsInScript(run)) out.add(c);
  }
  return out;
}

/** The commands a job calls that a snapshot with `have` tools lacks, sorted. */
export function missingTools(job: unknown, have: readonly string[]): string[] {
  // A `container:` or `services:` job runs its steps in the job image, not on the snapshot.
  if (job && typeof job === "object") {
    const j = job as Record<string, unknown>;
    if (j.container != null || j.services != null) return [];
  }
  const got = new Set(have);
  return [...jobCommands(job)].filter((c) => !got.has(c)).toSorted();
}
