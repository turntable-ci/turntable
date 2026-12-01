// Workflow-command annotations (`::error::`, `::warning::`, `::notice::`) found in a job's stored
// log. Pure text work plus one bounded read; the log is untrusted, so callers redact the output.
import { redactString } from "@turntable/redact";
import { logSize, readLogRange } from "../db/repos";
import type { OpContext } from "./define";
import { cleanLog } from "./failure-digest";
import { completeLength, leadingPartial } from "./utf8";

export type AnnotationLevel = "error" | "warning" | "notice";

export type LogAnnotation = {
  level: AnnotationLevel;
  message: string;
  file: string | null;
  line: number | null;
  end_line: number | null;
  title: string | null;
};

/** At most this many annotations are kept per job (GitHub takes 50 per check-run request). */
export const MAX_ANNOTATIONS = 50;
/** The tail of the log that is scanned. */
const SCAN_BYTES = 1024 * 1024;
const MESSAGE_CHARS = 1000;

const LINE = /^::(error|warning|notice)(?: ([^\n]*?))?::(.*)$/;

/** GitHub's escapes in a command's data and properties. */
function unescape(s: string, prop: boolean): string {
  let out = s.replaceAll("%0D", "\r").replaceAll("%0A", "\n");
  if (prop) out = out.replaceAll("%3A", ":").replaceAll("%2C", ",");
  return out.replaceAll("%25", "%");
}

function parseProps(raw: string | undefined): Map<string, string> {
  const props = new Map<string, string>();
  for (const part of (raw ?? "").split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0)
      props.set(part.slice(0, eq).trim().toLowerCase(), unescape(part.slice(eq + 1), true));
  }
  return props;
}

const toLine = (v: string | undefined): number | null => {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isInteger(n) && n > 0 && n < 10_000_000 ? n : null;
};

/** A repo-relative path, or null for anything absolute, parent-escaping or odd. */
function safePath(file: string | undefined): string | null {
  if (!file) return null;
  const f = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (f.startsWith("/") || /^[A-Za-z]:/.test(f) || f.split("/").includes("..")) return null;
  if (f.length > 300 || /[\0-\x1f]/.test(f)) return null;
  // A decoded property can hold what the write-time redaction missed in its escaped form (a
  // credential URL with %3A). A repo-relative path has no scheme or userinfo.
  if (f.includes("://") || f.includes("@") || redactString(f) !== f) return null;
  return f;
}

/** Annotations in `text`, in log order, redacted. Errors are not reordered here. */
export function parseAnnotations(text: string): LogAnnotation[] {
  const out: LogAnnotation[] = [];
  for (const l of cleanLog(text).split("\n")) {
    if (!l.includes("::")) continue;
    const m = LINE.exec(l);
    if (!m) continue;
    const props = parseProps(m[2]);
    const message = redactString(unescape(m[3] ?? "", false)).slice(0, MESSAGE_CHARS);
    const title = props.get("title");
    const line = toLine(props.get("line"));
    out.push({
      level: m[1] as AnnotationLevel,
      message,
      file: safePath(props.get("file")),
      line,
      end_line: toLine(props.get("endline")) ?? line,
      title: title ? redactString(title).slice(0, 200) : null,
    });
    if (out.length >= 10 * MAX_ANNOTATIONS) break;
  }
  return out;
}

const RANK: Record<AnnotationLevel, number> = { error: 0, warning: 1, notice: 2 };

/** Errors first, then warnings, then notices; log order within a level; capped. */
export function rankAnnotations(list: LogAnnotation[]): LogAnnotation[] {
  return list
    .map((a, i) => ({ a, i }))
    .toSorted((x, y) => RANK[x.a.level] - RANK[y.a.level] || x.i - y.i)
    .slice(0, MAX_ANNOTATIONS)
    .map((x) => x.a);
}

/** The annotations of one attempt's stored log (its last megabyte), errors first. */
export async function attemptAnnotations(
  ctx: Pick<OpContext, "db" | "scope">,
  attemptId: string,
): Promise<LogAnnotation[]> {
  const total = await logSize(ctx.db, ctx.scope, attemptId);
  if (total === 0) return [];
  const from = Math.max(0, total - SCAN_BYTES);
  const buf = await readLogRange(ctx.db, ctx.scope, attemptId, from, total);
  let begin = from > 0 ? leadingPartial(buf) : 0;
  if (from > 0) {
    const nl = buf.indexOf(0x0a, begin);
    if (nl >= 0) begin = nl + 1;
  }
  const slice = buf.subarray(begin, completeLength(buf));
  return rankAnnotations(parseAnnotations(slice.toString("utf8")));
}

/** The GitHub check-run annotation for one log annotation. A command without a file lands on line 1 of `.github`. */
export function toCheckAnnotation(a: LogAnnotation): {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "failure" | "warning" | "notice";
  message: string;
  title?: string;
} {
  const line = a.file ? (a.line ?? 1) : 1;
  return {
    path: a.file ?? ".github",
    start_line: line,
    end_line: a.file ? Math.max(line, a.end_line ?? line) : 1,
    annotation_level: a.level === "error" ? "failure" : a.level,
    message: a.message || "(no message)",
    ...(a.title ? { title: a.title } : {}),
  };
}
