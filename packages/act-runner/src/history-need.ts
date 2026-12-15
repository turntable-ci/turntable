// Which jobs of a workflow need more than the one commit the control plane delivers by default:
// a checkout step that asks for `fetch-depth: 0` (or an expression) or `fetch-tags: true` gets the
// full history, the tags and the default branch; one that asks for an exact `fetch-depth: N`
// (N above 1) gets the last N commits and no tags.
import { parse } from "yaml";
import {
  evaluate,
  evaluateCondition,
  hasStatusFunction,
  referencedContexts,
  toStr,
  wholeExpression,
  type Value,
} from "./expr";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What is known about the run when its checkout is chosen: whole contexts by name (`github`,
 * `vars`). Only the keys present are known. Anything else a checkout input or `if:` reads (needs,
 * steps, matrix, secrets, env, an absent key) is unknown and keeps the full history.
 */
export type HistoryContext = Readonly<Record<string, Record<string, Value>>>;

const KNOWN_CONTEXTS = new Set(["github", "vars"]);

/** Whether every context and key the expression reads is known. Over-cautious by design. */
function readsOnlyKnown(expr: string, hc: HistoryContext): boolean {
  for (const name of referencedContexts(expr)) {
    if (!KNOWN_CONTEXTS.has(name) || hc[name] === undefined) return false;
  }
  for (const name of KNOWN_CONTEXTS) {
    const total = [...expr.matchAll(new RegExp(`\\b${name}\\b`, "gi"))].length;
    if (total === 0) continue;
    // Every mention must be `name.key` with a key the run knows: no bare object, no `[...]`.
    const known = hc[name] ?? {};
    const keys = [...expr.matchAll(new RegExp(`\\b${name}\\s*\\.\\s*([A-Za-z_][\\w-]*)`, "gi"))];
    if (keys.length !== total) return false;
    if (keys.some((m) => !Object.hasOwn(known, (m[1] as string).toLowerCase()))) return false;
  }
  return true;
}

/** A value's text with its expressions evaluated, or undefined when it cannot be known. */
function resolveText(text: string, hc: HistoryContext): string | undefined {
  if (!text.includes("${{")) return text;
  const ectx = { contexts: hc, status: { needs: [], cancelled: false } };
  try {
    const whole = wholeExpression(text);
    if (whole !== undefined) {
      if (!readsOnlyKnown(whole, hc) || hasStatusFunction(whole)) return undefined;
      return toStr(evaluate(whole, ectx));
    }
    let out = "";
    let last = 0;
    for (const m of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
      const e = (m[1] ?? "").trim();
      if (!readsOnlyKnown(e, hc) || hasStatusFunction(e)) return undefined;
      out += text.slice(last, m.index) + toStr(evaluate(e, ectx));
      last = m.index + m[0].length;
    }
    return out + text.slice(last);
  } catch {
    return undefined;
  }
}

/** The `with` of a checkout step, its known expressions replaced by their values. */
function resolveWith(w: unknown, hc: HistoryContext | undefined): unknown {
  if (!hc || !isObj(w)) return w;
  const out: Obj = { ...w };
  for (const k of ["fetch-depth", "fetch-tags", "ref", "submodules"]) {
    const v = w[k];
    if (typeof v !== "string") continue;
    const r = resolveText(v, hc);
    if (r !== undefined) out[k] = r;
  }
  return out;
}

/**
 * Whether the step can run on this event. Only an `if:` that is known to be false skips it: one
 * that reads anything unknown, calls a status function or fails to evaluate counts as running.
 */
function stepMayRun(s: Obj, hc: HistoryContext | undefined): boolean {
  if (!hc) return true;
  const cond = s["if"];
  if (typeof cond === "boolean") return cond;
  if (typeof cond !== "string") return true;
  try {
    const expr = wholeExpression(cond) ?? cond;
    if (cond.includes("${{") && wholeExpression(cond) === undefined) return true;
    if (!readsOnlyKnown(expr, hc) || hasStatusFunction(expr)) return true;
    return evaluateCondition(cond, { contexts: hc, status: { needs: [], cancelled: false } });
  } catch {
    return true;
  }
}

/** The job's checkout steps that may run, with their `with` resolved against what is known. */
function liveCheckouts(job: Obj, hc: HistoryContext | undefined): unknown[] {
  const out: unknown[] = [];
  if (!Array.isArray(job.steps)) return out;
  for (const s of job.steps) {
    if (!isObj(s) || !isCheckout(s.uses) || !stepMayRun(s, hc)) continue;
    out.push(resolveWith(s.with, hc));
  }
  return out;
}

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
  hc?: HistoryContext,
): Record<string, number | undefined> {
  const doc: unknown = parse(yaml, { merge: true });
  const jobs = isObj(doc) && isObj(doc.jobs) ? doc.jobs : {};
  const out: Record<string, number | undefined> = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job) || !Array.isArray(job.steps)) continue;
    let deepest: number | undefined;
    let full = false;
    for (const w of liveCheckouts(job, hc)) {
      if (stepNeedsFullHistory(w, sha)) full = true;
      const d = stepFetchDepth(w, sha);
      if (d !== undefined && (deepest === undefined || d > deepest)) deepest = d;
    }
    out[id] = full ? undefined : deepest;
  }
  return out;
}

/** Per job id: true when a checkout step of the job needs the full history. */
export function workflowFullHistoryJobs(
  yaml: string,
  sha?: string,
  hc?: HistoryContext,
): Record<string, boolean> {
  const doc: unknown = parse(yaml, { merge: true });
  const jobs = isObj(doc) && isObj(doc.jobs) ? doc.jobs : {};
  const out: Record<string, boolean> = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job) || !Array.isArray(job.steps)) continue;
    out[id] = liveCheckouts(job, hc).some((w) => stepNeedsFullHistory(w, sha));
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
export function workflowSubmodulesJobs(
  yaml: string,
  hc?: HistoryContext,
): Record<string, SubmoduleMode | undefined> {
  const doc: unknown = parse(yaml, { merge: true });
  const jobs = isObj(doc) && isObj(doc.jobs) ? doc.jobs : {};
  const out: Record<string, SubmoduleMode | undefined> = {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job) || !Array.isArray(job.steps)) continue;
    let mode: SubmoduleMode | undefined;
    for (const w of liveCheckouts(job, hc)) {
      const m = stepSubmodules(w);
      if (m === "recursive" || (m === "true" && mode === undefined)) mode = m;
    }
    out[id] = mode;
  }
  return out;
}
