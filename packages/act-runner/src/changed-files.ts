// The changed-file list every job gets (`$TURNTABLE_CHANGED_FILES`), so a monorepo classify step
// needs no fetch depth and no history. Ingest computes it once per run from the forge compare
// (the same base GitHub would use); the job only receives the stored result.

/** Most paths one job is handed. A larger diff is cut here and marked as truncated. */
export const MAX_CHANGED_FILES = 2000;

/** Most bytes of path text one job is handed (the list is stored once per job attempt). */
export const MAX_CHANGED_FILES_BYTES = 256 * 1024;

export type ChangedFilesStatus = "ok" | "truncated" | "unknown";

/** What a run's plan stores about its changed files. */
export interface ChangedFiles {
  /** `ok`: complete. `truncated`: `files` is a part of the `total` paths (a cap was hit or a path was left out). `unknown`: no usable base. */
  status: ChangedFilesStatus;
  files: string[];
  /** Number of changed paths before the cap; 0 when unknown. */
  total: number;
}

/** First line of the marker a truncated list ends with. */
export const TRUNCATED_MARKER = "# turntable: list truncated";

const UNKNOWN: ChangedFiles = { status: "unknown", files: [], total: 0 };

/**
 * Builds the stored value from the forge's file list. `undefined` (no base, a force push, a diff
 * too big for the forge to list) is `unknown`, never an empty list. A path with a control
 * character (a newline, an escape, a NUL) cannot be told apart in a line-based file and could
 * pose as a workflow command in a log, so it is left out and the list is `truncated`: a list
 * that lacks a path is never `ok`. The same goes for the count and byte caps.
 */
export function buildChangedFiles(files: readonly string[] | undefined): ChangedFiles {
  if (files === undefined) return UNKNOWN;
  const uniq = [...new Set(files)].filter((f) => f !== "");
  const kept: string[] = [];
  let bytes = 0;
  for (const f of uniq) {
    if (/[\x00-\x1f\x7f]/.test(f)) continue;
    const n = Buffer.byteLength(f) + 1;
    if (kept.length >= MAX_CHANGED_FILES || bytes + n > MAX_CHANGED_FILES_BYTES) break;
    kept.push(f);
    bytes += n;
  }
  return {
    status: kept.length === uniq.length ? "ok" : "truncated",
    files: kept,
    total: uniq.length,
  };
}

/** Reads the stored value back; anything malformed is `unknown`. */
export function parseChangedFiles(v: unknown): ChangedFiles {
  if (typeof v !== "object" || v === null) return UNKNOWN;
  const o = v as { status?: unknown; files?: unknown; total?: unknown };
  if (o.status === "unknown" || !Array.isArray(o.files)) return UNKNOWN;
  if (o.status !== "ok" && o.status !== "truncated") return UNKNOWN;
  const files = o.files
    .filter((f): f is string => typeof f === "string")
    .slice(0, MAX_CHANGED_FILES);
  return {
    status: o.status,
    files,
    total: typeof o.total === "number" ? o.total : files.length,
  };
}

/** The file's text: one path per line; a truncated list ends with the marker line. Empty when unknown. */
export function changedFilesText(c: ChangedFiles): string {
  if (c.status === "unknown") return "";
  const body = c.files.map((f) => `${f}\n`).join("");
  return c.status === "truncated"
    ? `${body}${TRUNCATED_MARKER} (${c.files.length} of ${c.total})\n`
    : body;
}
