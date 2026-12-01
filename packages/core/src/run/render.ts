import type { ActEvent } from "@turntable/act-runner";

/** First line of a step name, shortened. Unnamed `run:` steps are named after their script. */
export function stepLabel(name: string, stage: string): string {
  const first = (name.split("\n")[0] ?? "").trim();
  const short = first.length > 80 ? `${first.slice(0, 77)}...` : first;
  return stage === "Pre" || stage === "Post" ? `${short} (${stage.toLowerCase()})` : short;
}

/**
 * Turns act events into the readable log that is shown and stored. The stored log is this text,
 * not act's JSON, so stored offsets address what the user sees.
 */
export function renderEvent(e: ActEvent): string {
  switch (e.type) {
    case "step-start":
      return `▶ ${stepLabel(e.name, e.stage)}\n`;
    case "step-end": {
      const mark = e.result === "success" ? "✓" : e.result === "skipped" ? "-" : "✗";
      const dur = e.durationMs === undefined ? "" : ` (${Math.round(e.durationMs)} ms)`;
      return `${mark} ${stepLabel(e.name, e.stage)}${e.result === "success" ? "" : ` ${e.result}`}${dur}\n`;
    }
    case "output":
      return e.text.endsWith("\n") ? e.text : `${e.text}\n`;
    case "command":
      return renderCommand(e);
    case "error":
      return `error: ${e.message}\n`;
    case "text":
      return `${e.text}\n`;
    case "job-end":
      return `job ${e.result}\n`;
    default:
      return "";
  }
}

/** Workflow commands that read as log text on GitHub: folding groups and annotations. */
const LOG_COMMANDS = new Set(["group", "endgroup", "error", "warning", "notice"]);

/**
 * A `::group::`, `::endgroup::`, `::error::`, `::warning::` or `::notice::` line is kept in the log
 * as the step printed it, taken from act's masked `msg` (act's leading whitespace and emoji are
 * dropped, the text from the first `::` stays). act's `raw` and `arg` fields are never used: act
 * masks only `msg`, so those carry `::add-mask::` values in the clear. Other commands (set-output,
 * add-mask, ...) are plumbing and stay out.
 */
function renderCommand(e: Extract<ActEvent, { type: "command" }>): string {
  if (!LOG_COMMANDS.has(e.command)) return "";
  const at = e.msg?.indexOf("::") ?? -1;
  if (e.msg === undefined || at < 0) return "";
  const text = e.msg.slice(at).trimEnd();
  return text.startsWith(`::${e.command}`) ? `${text}\n` : "";
}
