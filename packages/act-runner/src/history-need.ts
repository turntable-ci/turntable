// Which jobs of a workflow need more than the one commit the control plane delivers by default:
// a checkout step that asks for `fetch-depth: 0` (or an expression) or `fetch-tags: true` gets the
// full history, the tags and the default branch; one that asks for an exact `fetch-depth: N`
// (N above 1) gets the last N commits and no tags.
import { parse } from "yaml";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const isCheckout = (uses: unknown): boolean =>
  typeof uses === "string" && /^actions\/checkout(@|$)/i.test(uses.trim());

/** Whether the step's `ref:` is anything but empty or the run's own commit. */
function namesOtherRef(w: Obj, sha?: string): boolean {
  const ref = w["ref"];
  if (ref === undefined || ref === null) return false;
  const text = String(ref).trim();
  if (text === "") return false;
  return !(
    sha !== undefined &&
    /^[0-9a-f]{40}$/i.test(text) &&
    text.toLowerCase() === sha.toLowerCase()
  );
}

/**
 * Whether one checkout step's `with` needs the full history. A value that is an expression
 * (`${{ ... }}`) cannot be read before the job runs, so it counts as needing it: a job that wants
 * less still gets a correct repository, only a bigger one.
 */
export function stepNeedsFullHistory(w: unknown, sha?: string): boolean {
  if (!isObj(w)) return false;
  const depth = w["fetch-depth"];
  if (depth !== undefined && depth !== null) {
    const text = String(depth).trim();
    if (text.includes("${{")) return true;
    // Not a whole number, 0, or too large to count exactly: the full history.
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) === 0)
      return true;
    // An exact depth N counts only against the run's own commit. A step that names a branch, a tag
    // or an expression keeps the full history (and the default branch and tags): the ref is not
    // the commit the control plane fetches, so the commit's depth says nothing about it.
    if (Number(text) > 1 && namesOtherRef(w, sha)) return true;
  }
  const tags = w["fetch-tags"];
  if (tags !== undefined && tags !== null) {
    const text = String(tags).trim().toLowerCase();
    if (text.includes("${{") || text === "true") return true;
  }
  return false;
}

/**
 * The exact depth one checkout step asks for: a whole number above 1, else undefined (the default,
 * 1, 0 and an expression are not an exact depth). A number too large to count exactly is the
 * full history.
 */
export function stepFetchDepth(w: unknown, sha?: string): number | undefined {
  if (!isObj(w) || namesOtherRef(w, sha)) return undefined;
  const depth = w["fetch-depth"];
  if (depth === undefined || depth === null) return undefined;
  const text = String(depth).trim();
  if (!/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 1 ? n : undefined;
}

/**
 * Per job id: the depth its checkout steps ask for when it is an exact N above 1 and no step needs
 * the full history (the deepest of them), else undefined.
 */
export function workflowFetchDepthJobs(
  yaml: string,
  sha?: string,
): Record<string, number | undefined> {
  const doc: unknown = parse(yaml, { merge: true });
  const jobs = isObj(doc) && isObj(doc.jobs) ? doc.jobs : {};
  const out: Record<string, number | undefined> = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job) || !Array.isArray(job.steps)) continue;
    let deepest: number | undefined;
    let full = false;
    for (const s of job.steps) {
      if (!isObj(s) || !isCheckout(s.uses)) continue;
      if (stepNeedsFullHistory(s.with, sha)) full = true;
      const d = stepFetchDepth(s.with, sha);
      if (d !== undefined && (deepest === undefined || d > deepest)) deepest = d;
    }
    out[id] = full ? undefined : deepest;
  }
  return out;
}

/** Per job id: true when a checkout step of the job needs the full history. */
export function workflowFullHistoryJobs(yaml: string, sha?: string): Record<string, boolean> {
  const doc: unknown = parse(yaml, { merge: true });
  const jobs = isObj(doc) && isObj(doc.jobs) ? doc.jobs : {};
  const out: Record<string, boolean> = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job) || !Array.isArray(job.steps)) continue;
    out[id] = job.steps.some(
      (s) => isObj(s) && isCheckout(s.uses) && stepNeedsFullHistory(s.with, sha),
    );
  }
  return out;
}

export type SubmoduleMode = "true" | "recursive";

/**
 * What one checkout step's `submodules` input asks for: nothing (`false`, the default), the
 * gitlinks (`true`) or their own too (`recursive`). An expression cannot be read before the job
 * runs, so it counts as `recursive`: the job gets a bigger repository, never a wrong one.
 */
export function stepSubmodules(w: unknown): SubmoduleMode | undefined {
  if (!isObj(w)) return undefined;
  const v = w["submodules"];
  if (v === undefined || v === null) return undefined;
  const text = String(v).trim().toLowerCase();
  if (text.includes("${{")) return "recursive";
  if (text === "true") return "true";
  if (text === "recursive") return "recursive";
  return undefined;
}

/** Per job id: the submodule delivery its checkout steps ask for (the widest), if any. */
export function workflowSubmodulesJobs(yaml: string): Record<string, SubmoduleMode | undefined> {
  const doc: unknown = parse(yaml, { merge: true });
  const jobs = isObj(doc) && isObj(doc.jobs) ? doc.jobs : {};
  const out: Record<string, SubmoduleMode | undefined> = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job) || !Array.isArray(job.steps)) continue;
    let mode: SubmoduleMode | undefined;
    for (const s of job.steps) {
      if (!isObj(s) || !isCheckout(s.uses)) continue;
      const m = stepSubmodules(s.with);
      if (m === "recursive" || (m === "true" && mode === undefined)) mode = m;
    }
    out[id] = mode;
  }
  return out;
}
