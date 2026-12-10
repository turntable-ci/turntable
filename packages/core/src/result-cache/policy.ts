// The per-job result cache policy (#1004): the value of `TURNTABLE_RESULT_CACHE` in a workflow's or
// job's `env:`. Pure. A value that is not understood is refused at plan time, never ignored.

/** `off` opts out, `run` reuses only within the same run, `age` bounds the age of a reusable entry. */
export type ResultCachePolicy =
  | { kind: "default" }
  | { kind: "off" }
  | { kind: "run" }
  | { kind: "age"; maxAgeMs: number; text: string };

export const POLICY_MAX_AGE_MS = 30 * 86_400_000;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const SYNTAX = "expected `off`, `run` or a duration such as `30m`, `12h` or `7d` (at most `30d`)";

export type PolicyParse = { ok: true; policy: ResultCachePolicy } | { ok: false; error: string };

/** Parses one policy value. Case-insensitive; surrounding space and quotes were removed by the caller. */
export function parseResultCachePolicy(raw: string): PolicyParse {
  const v = raw.trim().toLowerCase();
  if (v === "off") return { ok: true, policy: { kind: "off" } };
  if (v === "run") return { ok: true, policy: { kind: "run" } };
  const m = /^(\d+)([mhd])$/.exec(v);
  if (!m)
    return { ok: false, error: `TURNTABLE_RESULT_CACHE: invalid value "${clip(raw)}": ${SYNTAX}` };
  const n = Number(m[1]);
  const ms = n * UNIT_MS[m[2] as keyof typeof UNIT_MS];
  if (n < 1 || !Number.isSafeInteger(ms))
    return {
      ok: false,
      error: `TURNTABLE_RESULT_CACHE: invalid duration "${clip(raw)}": it must be at least 1`,
    };
  if (ms > POLICY_MAX_AGE_MS)
    return {
      ok: false,
      error: `TURNTABLE_RESULT_CACHE: duration "${clip(raw)}" is over the 30 day limit`,
    };
  return { ok: true, policy: { kind: "age", maxAgeMs: ms, text: v } };
}

const clip = (s: string): string =>
  s
    .trim()
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, 40);

const LINE = /^[ \t]*TURNTABLE_RESULT_CACHE[ \t]*:[ \t]*(.*?)[ \t]*$/gm;

function unquote(v: string): string {
  const q = /^"([^"]*)"|^'([^']*)'/.exec(v);
  if (q) return q[1] ?? q[2] ?? "";
  return v.replace(/[ \t]+#.*$/, "").trim();
}

/** How strict a policy is: smaller is stricter. */
const strictness = (p: ResultCachePolicy): number =>
  p.kind === "off" ? 0 : p.kind === "run" ? 1 : p.kind === "age" ? 2 : 3;

/**
 * The policy a job's files set. Every `TURNTABLE_RESULT_CACHE:` entry is parsed and any invalid one
 * refuses the job; with several valid ones the strictest wins (`off`, then `run`, then the shortest age).
 */
export function policyFromTexts(texts: readonly string[]): PolicyParse {
  let best: ResultCachePolicy = { kind: "default" };
  for (const t of texts) {
    for (const m of t.matchAll(LINE)) {
      const r = parseResultCachePolicy(unquote(m[1] ?? ""));
      if (!r.ok) return r;
      const p = r.policy;
      if (
        strictness(p) < strictness(best) ||
        (p.kind === "age" && best.kind === "age" && p.maxAgeMs < best.maxAgeMs)
      )
        best = p;
    }
  }
  return { ok: true, policy: best };
}

/** The policy as the report prints it. */
export function describePolicy(p: ResultCachePolicy): string {
  return p.kind === "age" ? p.text : p.kind;
}
