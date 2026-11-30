// The job result cache key (#870, slice 1). A pure function: sha256 over a canonical JSON
// encoding of everything that decides what a job computes. Any change to the list of inputs bumps
// KEY_VERSION, so an old entry can never match a new encoding.
import { createHash } from "node:crypto";

export const KEY_VERSION = 1;

/**
 * Fields of the plan that differ between two runs of the same work, by path from the plan's root.
 * Only these exact paths are dropped: a user's matrix key or input that happens to be named
 * `attempt` or `now` lives elsewhere (`planned.matrix.attempt`) and stays in the key.
 */
const VOLATILE_PATHS: readonly (readonly string[])[] = [
  ["id_token"],
  ["planned", "id_token"],
  ["planned", "run_id"],
  ["planned", "run_number"],
  ["planned", "run_attempt"],
  ["planned", "attempt_id"],
  ["planned", "created_at"],
  ["planned", "started_at"],
  ["planned", "finished_at"],
];

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** JSON with sorted keys, UTF-8, no whitespace. `undefined` members are dropped. */
export function canonicalJson(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
    case "boolean":
      return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new Error("result key: a number is not finite");
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v))
        return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .toSorted();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`result key: cannot encode a ${typeof v}`);
  }
}

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The plan without its known volatile fields (by path, see VOLATILE_PATHS). Does not mutate. */
export function stripVolatile(plan: unknown): unknown {
  const drop = (v: unknown, depth: number, live: readonly (readonly string[])[]): unknown => {
    if (live.length === 0 || typeof v !== "object" || v === null || Array.isArray(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (live.some((p) => p.length === depth + 1 && p[depth] === k)) continue;
      out[k] = drop(
        x,
        depth + 1,
        live.filter((p) => p.length > depth + 1 && p[depth] === k),
      );
    }
    return out;
  };
  return drop(plan, 0, VOLATILE_PATHS);
}

export type ContextRefs = {
  /** Referenced dotted paths per context, without the context name: `event.number`. */
  paths: { github: string[]; vars: string[]; inputs: string[] };
  /** The whole context is read (`toJSON(github)`, `github[x]`): every value of it counts. */
  whole: { github: boolean; vars: boolean; inputs: boolean };
  /** Any `secrets` context in an expression. */
  secrets: boolean;
};

/** The bodies of the expressions in a workflow text: every `${{ }}` and each bare `if:` value. */
export function expressionBodies(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) out.push(m[1] ?? "");
  for (const m of text.matchAll(/^[ \t]*(?:-[ \t]+)?if:[ \t]*(.+)$/gm)) {
    const v = (m[1] ?? "").trim();
    if (!v.includes("${{")) out.push(v);
  }
  return out;
}

/**
 * The `github.*`, `vars.*` and `inputs.*` paths the expressions read. Conservative: anything the
 * scan cannot resolve to a path (a bare context, an index by expression) counts as the whole
 * context, which can only make a key more specific. String literals are skipped.
 */
export function referencedContext(bodies: readonly string[]): ContextRefs {
  const paths = { github: new Set<string>(), vars: new Set<string>(), inputs: new Set<string>() };
  const whole = { github: false, vars: false, inputs: false };
  let secrets = false;
  for (const raw of bodies) {
    // Drop single-quoted literals (the expression language's only string form).
    const body = raw.replace(/'(?:[^']|'')*'/g, "''");
    if (/\bsecrets\b/i.test(body)) secrets = true;
    for (const m of body.matchAll(
      /(?<![\w.-])(github|vars|inputs)\b(?![\w-])(\s*(?:\.\s*(\*|[A-Za-z_][\w-]*)|\[))?/gi,
    )) {
      const ctx = (m[1] ?? "").toLowerCase() as keyof typeof paths;
      if (m[3] !== undefined && m[3] !== "*") {
        // Take the rest of the dotted chain: `github.event.pull_request.number`.
        const tail = /^(?:\s*\.\s*[A-Za-z_][\w-]*)*/.exec(
          body.slice((m.index ?? 0) + (m[1] ?? "").length),
        );
        const chain = (tail?.[0] ?? "")
          .split(".")
          .map((x) => x.trim())
          .filter(Boolean);
        paths[ctx].add(chain.join("."));
      } else {
        whole[ctx] = true;
      }
    }
  }
  return {
    paths: {
      github: [...paths.github].toSorted(),
      vars: [...paths.vars].toSorted(),
      inputs: [...paths.inputs].toSorted(),
    },
    whole,
    secrets,
  };
}

/** The value at a dotted path, or undefined. Case-sensitive for `github` and `inputs`. */
export function valueAt(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".")) {
    if (typeof cur !== "object" || cur === null || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export type ContextSources = {
  github: Record<string, unknown>;
  vars: Record<string, string>;
  inputs: Record<string, unknown>;
  /**
   * What a referenced `github.*` path with no known value counts as. A run-specific token (the run
   * id), so an unknown value can never make two runs share a key: it fails closed.
   */
  unresolved: string;
};

/** The values of exactly the referenced paths (or the whole context where it is read whole). */
export function referencedValues(refs: ContextRefs, src: ContextSources): Record<string, Json> {
  const out: Record<string, Json> = {};
  const put = (ctx: "github" | "vars" | "inputs", root: Record<string, unknown>): void => {
    if (refs.whole[ctx]) {
      out[ctx] = root as Json;
      return;
    }
    for (const p of refs.paths[ctx]) {
      const v = valueAt(root, p);
      out[`${ctx}.${p}`] = (v === undefined ? { unresolved: src.unresolved } : v) as Json;
    }
  };
  put("github", src.github);
  put("vars", src.vars);
  put("inputs", src.inputs);
  return out;
}

export type KeyInputs = {
  /** The resolved plan, volatile fields already stripped by the caller or by `stripVolatile`. */
  plan: unknown;
  /** The workflow file's git blob sha. */
  workflowBlob: string;
  /** The image identity: the registered digest, or `name:<snapshot name>` (shadow mode only). */
  image: string;
  /** Values the job receives from `needs`, by job id then output name. */
  needsOutputs: Record<string, Record<string, string>>;
  /** `referencedValues` output. */
  ctx: Record<string, Json>;
  /** The commit tree sha (phase 1). */
  tree: string;
};

export type ResultKey = {
  key: string;
  /** The canonical text that was hashed. */
  canonical: string;
};

const SHA256 = /^(sha256:)?[0-9a-f]{64}$/i;

/** The key of one job. Throws on an input that cannot be keyed (fail closed). */
export function computeResultKey(i: KeyInputs): ResultKey {
  if (!/^[0-9a-f]{40}$/i.test(i.tree) && !SHA256.test(i.tree))
    throw new Error("result key: the tree is not a git object id");
  if (i.image === "") throw new Error("result key: no image identity");
  const canonical = canonicalJson({
    v: KEY_VERSION,
    plan: stripVolatile(i.plan),
    workflow_blob: i.workflowBlob,
    image: i.image,
    needs_outputs: sortedNeeds(i.needsOutputs),
    ctx: i.ctx,
    tree: i.tree.toLowerCase(),
  });
  return { key: sha256(canonical), canonical };
}

function sortedNeeds(n: Record<string, Record<string, string>>): Json {
  const out: Record<string, Json> = {};
  for (const job of Object.keys(n).toSorted()) {
    const o: Record<string, Json> = {};
    for (const name of Object.keys(n[job]!).toSorted()) o[name] = n[job]![name]!;
    out[job] = o;
  }
  return out;
}

/**
 * The inputs as stored for debugging next to a result: the plan, the values of `vars.*` and of the
 * needs outputs are replaced by their sha256, so no value that could be sensitive sits in clear.
 */
export function storableInputs(i: KeyInputs): Json {
  const ctx: Record<string, Json> = {};
  for (const [k, v] of Object.entries(i.ctx)) {
    ctx[k] = k === "vars" || k.startsWith("vars.") ? hashLeaves(v) : v;
  }
  const needs: Record<string, Json> = {};
  for (const [job, outs] of Object.entries(i.needsOutputs)) {
    needs[job] = Object.fromEntries(Object.entries(outs).map(([n, v]) => [n, sha256(v)]));
  }
  return {
    v: KEY_VERSION,
    // Hashed whole: the planner has already put `vars.*` values into the job name, `runs-on` and
    // the labels, and the plan carries the docker image, so no part of it is stored in clear.
    plan_sha256: sha256(canonicalJson(stripVolatile(i.plan))),
    workflow_blob: i.workflowBlob,
    image: i.image,
    needs_outputs: needs,
    ctx,
    tree: i.tree.toLowerCase(),
  };
}

function hashLeaves(v: Json): Json {
  if (Array.isArray(v)) return v.map(hashLeaves);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hashLeaves(x)]));
  }
  return sha256(canonicalJson(v));
}
