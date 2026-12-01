// Patch try runs (#737): a run of a workflow on a base commit plus an uncommitted diff, started
// by a caller for fast feedback. It is always `untrusted_pr` (no secrets, untrusted egress),
// posts nothing to the forge, and is listed only for the principal that started it.
//
// The marker is a typed `tryPatch` field in the run's `plan` JSON, written once at creation by the
// server and never from forge input. Authority (is this a try run, may it skip approval) is
// decided by parsing it (tryPlanOf). The plan also STARTS with TRY_PLAN_PREFIX, which SQL uses
// only as a coarse filter to hide or count try runs without a schema change.

/** The largest patch accepted, in bytes. It is stored with the run and sent to the sandbox. */
export const MAX_TRY_PATCH_BYTES = 256 * 1024;
/** The most files one patch may touch. */
export const MAX_TRY_PATCH_FILES = 200;
/** Try runs one principal may start per hour (a refusal says when it resets). */
export const MAX_TRIES_PER_HOUR = 30;
/** Prefix of the stored plan of every try run: a SQL filter only, never a check. */
export const TRY_PLAN_PREFIX = '{"tryPatch":';

/** What the plan of a try run carries under `tryPatch`. */
export type TryPlanField = {
  patch: string;
  /**
   * True when the project's `untrusted_run_approval` let this caller's run start with no human
   * approval (decided once, at creation, by poll/try-patch.ts). False: the run was held and
   * starts only through the normal approval, like an untrusted pull request.
   */
  approvalExempt: boolean;
};

/**
 * The typed try-run field of a stored plan, or undefined for any other run. Found by parsing the
 * plan and checking the shape of the top-level `tryPatch` key, never by a string prefix: the plan
 * is written by the server, and every other plan (an untrusted PR, a dispatch) has no such key.
 */
export function tryPlanOf(plan: string | null | undefined): TryPlanField | undefined {
  if (!plan) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plan);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const f = (parsed as Record<string, unknown>)["tryPatch"];
  if (typeof f !== "object" || f === null || Array.isArray(f)) return undefined;
  const { patch, approvalExempt } = f as Record<string, unknown>;
  if (typeof patch !== "string" || typeof approvalExempt !== "boolean") return undefined;
  return { patch, approvalExempt };
}

/** The patch of a try run from its stored plan, or undefined for any other run. */
export const tryPatchOf = (plan: string | null | undefined): string | undefined =>
  tryPlanOf(plan)?.patch;

export const isTryRun = (plan: string | null | undefined): boolean => tryPlanOf(plan) !== undefined;

/** Whether the scheduler may start this run with no stored approval (see TryPlanField). */
export const isApprovalExemptTryRun = (plan: string | null | undefined): boolean =>
  tryPlanOf(plan)?.approvalExempt === true;

/** The job-env field for a try run's patch, or nothing for any other run. */
export function patchOf(
  plan: string | null | undefined,
): { patch: string } | Record<string, never> {
  const patch = tryPatchOf(plan);
  return patch === undefined ? {} : { patch };
}

const HEADER = /^(?:---|\+\+\+) ([^\n]+)$/;
const GIT_HEADER = /^diff --git a\/(.+) b\/(.+)$/;

/**
 * A path a patch may name: relative, inside the tree, not `.git`, not a workflow. A C-quoted name
 * (git writes one for a name with a quote, a control character or non-ASCII bytes) is refused:
 * the checks below read plain names, and a quoted `".github/..."` must never slip past them.
 */
function pathProblem(raw: string, prefixed = false): string | undefined {
  // A header may carry a tab and a timestamp after the name.
  const p = raw.split("\t")[0]?.trim() ?? "";
  if (p === "/dev/null" || p === "") return undefined;
  if (p.includes('"')) return "quoted paths are not accepted in a patch";
  // `git apply -p1` strips any first component, so only the a/ and b/ it was written with may
  // be stripped here; any other prefix would hide the real path from the checks below.
  if (prefixed && !/^[ab]\//.test(p)) return "patch paths must start with a/ or b/";
  // `a/./.github//workflows/x` names the same file as `a/.github/workflows/x`.
  const path = p
    .replace(/^[ab]\//, "")
    .split("/")
    .filter((seg, i, all) => seg !== "." && !(seg === "" && i > 0 && i < all.length))
    .join("/");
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
    // git ends a header name at a CR (and at other whitespace), while the checks below read to the
    // end of the line: a header-like line carrying a CR, U+2028 or U+2029 could hide its path.
    if (
      /[\r\u2028\u2029]/.test(line) &&
      (!/^[ +\\-]/.test(line) || /^(?:---|\+\+\+) /.test(line))
    ) {
      return "a control character in a patch header line is not accepted";
    }
    if (/^(?:rename|copy) (?:from|to) /.test(line)) {
      const bad = pathProblem(line.replace(/^(?:rename|copy) (?:from|to) /, ""));
      if (bad) return bad;
    }
    if (/^(?:old|new) mode 120000/.test(line) || line.startsWith("new file mode 120000")) {
      return "symbolic links are not accepted";
    }
    if (line.startsWith("diff --git ") && line.includes('"')) {
      return "quoted paths are not accepted in a patch";
    }
    if (line.startsWith("diff --git ") && !GIT_HEADER.test(line)) {
      return "patch paths must start with a/ or b/";
    }
    // Retargeting an existing symlink: `index <a>..<b> 120000`.
    if (/^index [0-9a-f]+\.\.[0-9a-f]+ 120000\b/.test(line)) {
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
      // git apply also drops a space-separated timestamp from a traditional header, so a name
      // with whitespace could be read as a different file than patchPaths guards.
      if (/\s/.test((h[1] ?? "").split("\t")[0]?.trim() ?? "")) {
        return "whitespace in a file header name is not accepted";
      }
      const bad = pathProblem(h[1] ?? "", true);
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

/** Every path a (checked) patch names, without the a/ and b/ prefixes. */
export function patchPaths(patch: string): string[] {
  const out = new Set<string>();
  const add = (raw: string, strip = false, prefixed = true) => {
    const full = raw.split("\t")[0]?.trim() ?? "";
    // git apply drops a trailing timestamp: guard the name before any whitespace as well.
    for (const p of new Set([full, full.split(/\s/)[0] ?? ""])) {
      if (p === "" || p === "/dev/null") continue;
      out.add(
        p
          .replace(strip ? /^[^/]+\// : prefixed ? /^[ab]\// : /^(?!)/, "")
          .split("/")
          .filter((seg) => seg !== "." && seg !== "")
          .join("/"),
      );
    }
  };
  for (const line of patch.split("\n")) {
    const g = GIT_HEADER.exec(line);
    if (g) {
      add(`a/${g[1] ?? ""}`);
      add(`b/${g[2] ?? ""}`);
      continue;
    }
    const h = HEADER.exec(line);
    if (h) {
      // `git apply -p1` strips whatever first component the header has.
      add(h[1] ?? "", true);
      continue;
    }
    const r = /^(?:rename|copy) (?:from|to) ([^\n]+)$/.exec(line);
    if (r) add(r[1] ?? "", false, false);
  }
  return [...out];
}

/**
 * Why a patch may not touch these files, or undefined: the workflow itself and the `action.yml`
 * of every local action it uses are read at the base commit, so a patch must never change what
 * decides what runs (act would otherwise run the patched copy of an action it did not pin).
 */
export function patchTouchesPlan(
  patch: string,
  workflowPath: string,
  localActionFiles: Iterable<string>,
): string | undefined {
  const guarded = new Set<string>([workflowPath, ...localActionFiles]);
  const dirs = new Set<string>();
  for (const f of guarded) dirs.add(f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
  for (const path of patchPaths(patch)) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (guarded.has(path) || (dirs.has(dir) && /^action\.ya?ml$/.test(base))) {
      return `path ${path} is part of what the run executes; a try run uses it as at the base commit`;
    }
  }
  return undefined;
}
