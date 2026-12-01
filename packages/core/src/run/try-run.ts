// Patch try runs (#737): a run of a workflow on a base commit plus an uncommitted diff, started
// by a caller for fast feedback. It is always `untrusted_pr` (no secrets, untrusted egress),
// posts nothing to the forge, and is listed only for the principal that started it.
//
// The marker lives in the run's `plan` JSON, which is written once at creation by the op and
// never from forge input: the plan STARTS with `{"tryPatch":` so a SQL prefix match finds try
// runs without a schema change.

/** The largest patch accepted, in bytes. It is stored with the run and sent to the sandbox. */
export const MAX_TRY_PATCH_BYTES = 256 * 1024;
/** The most files one patch may touch. */
export const MAX_TRY_PATCH_FILES = 200;
/** Try runs one principal may start per hour (a refusal says when it resets). */
export const MAX_TRIES_PER_HOUR = 30;
/** Prefix of the stored plan of every try run. */
export const TRY_PLAN_PREFIX = '{"tryPatch":';

/** The patch of a try run from its stored plan, or undefined for any other run. */
export function tryPatchOf(plan: string | null | undefined): string | undefined {
  if (!plan || !plan.startsWith(TRY_PLAN_PREFIX)) return undefined;
  try {
    const p = (JSON.parse(plan) as { tryPatch?: unknown }).tryPatch;
    return typeof p === "string" ? p : undefined;
  } catch {
    return undefined;
  }
}

export const isTryRun = (plan: string | null | undefined): boolean =>
  tryPatchOf(plan) !== undefined;

/** The job-env field for a try run's patch, or nothing for any other run. */
export function patchOf(
  plan: string | null | undefined,
): { patch: string } | Record<string, never> {
  const patch = tryPatchOf(plan);
  return patch === undefined ? {} : { patch };
}

const HEADER = /^(?:---|\+\+\+) (.+)$/;
const GIT_HEADER = /^diff --git a\/(.+) b\/(.+)$/;

/** A path a patch may name: relative, inside the tree, not `.git`, not a workflow. */
function pathProblem(raw: string): string | undefined {
  // A header may carry a tab and a timestamp after the name.
  const p = raw.split("\t")[0]?.trim() ?? "";
  if (p === "/dev/null" || p === "") return undefined;
  const path = p.replace(/^[ab]\//, "");
  if (path.startsWith("/") || path.includes("\\") || /(^|\/)\.\.(\/|$)/.test(path)) {
    return `path ${path} leaves the repository`;
  }
  if (/(^|\/)\.git(\/|$)/i.test(path)) return `path ${path} is inside .git`;
  if (/^\.github\/workflows\//i.test(path) || /^\.github\/actions\//i.test(path)) {
    return `path ${path} changes a workflow or action; a try run uses them as at the base commit`;
  }
  return undefined;
}

/**
 * Checks a patch before it is stored: text, a unified diff, under the size and file caps, no
 * binary content, and no path outside the tree, inside `.git`, or under `.github/workflows`
 * or `.github/actions` (the workflow a try run executes is the one at the base commit). Returns
 * the reason, or undefined when the patch is acceptable. Whether it applies is only known in the
 * sandbox, where `git apply` refuses what is left.
 */
export function patchProblem(patch: string): string | undefined {
  if (patch.trim() === "") return "the patch is empty";
  const bytes = new TextEncoder().encode(patch).length;
  if (bytes > MAX_TRY_PATCH_BYTES) {
    return `the patch is ${bytes} bytes; the limit is ${MAX_TRY_PATCH_BYTES}`;
  }
  if (patch.includes("\0")) return "the patch contains a NUL byte (binary content is not accepted)";
  const files = new Set<string>();
  let sawHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) {
      return "binary changes are not accepted";
    }
    if (/^(?:rename|copy) (?:from|to) /.test(line)) {
      const bad = pathProblem(line.replace(/^(?:rename|copy) (?:from|to) /, ""));
      if (bad) return bad;
    }
    if (/^(?:old|new) mode 120000/.test(line) || line.startsWith("new file mode 120000")) {
      return "symbolic links are not accepted";
    }
    const g = GIT_HEADER.exec(line);
    if (g) {
      files.add(g[2] ?? "");
      for (const p of [g[1] ?? "", g[2] ?? ""]) {
        const bad = pathProblem(p);
        if (bad) return bad;
      }
      continue;
    }
    const h = HEADER.exec(line);
    if (h) {
      const bad = pathProblem(h[1] ?? "");
      if (bad) return bad;
      files.add((h[1] ?? "").split("\t")[0] ?? "");
    }
    if (line.startsWith("@@ ")) sawHunk = true;
  }
  if (files.size > MAX_TRY_PATCH_FILES) {
    return `the patch touches ${files.size} files; the limit is ${MAX_TRY_PATCH_FILES}`;
  }
  if (
    !sawHunk &&
    !/^(?:rename from|new mode|old mode|deleted file mode|new file mode)/m.test(patch)
  ) {
    return "not a unified diff (no hunks)";
  }
  return undefined;
}
