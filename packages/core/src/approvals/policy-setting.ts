// The shape of the `approval_policy` setting (#345): one map per org, keyed by environment name.
// Pure (no database), so the settings registry, the resolver's callers and the tests share it.
import { z } from "zod";

/** Most distinct approvers an environment may require. The CLI has always capped it here. */
export const MAX_REQUIRED_APPROVALS = 10;

/** Environments that always need approval and default to two people. */
export const PROTECTED_ENVIRONMENTS: readonly string[] = ["production", "release"];

export const KEY_POLICY_MODES = ["any", "hardware"] as const;

/**
 * How a hold is released (#1070), weakest first. `auto`: no human step, released at once and
 * audited. `confirm`: one click in a signed-in web session with a recent sign-in. `passkey`: a
 * WebAuthn assertion over the signed statement. `hardware`: a passkey restricted to attested
 * hardware keys.
 */
export const APPROVAL_LEVELS = ["auto", "confirm", "passkey", "hardware"] as const;
export type ApprovalLevel = (typeof APPROVAL_LEVELS)[number];

/** Levels the release lane can never take from main: it can only verify a signature. */
export const RELEASE_REFUSED_LEVELS: readonly ApprovalLevel[] = ["auto", "confirm"];

/** The level a run held for an untrusted author has until an org sets one. */
export const DEFAULT_RUN_HOLD_LEVEL: ApprovalLevel = "confirm";

export const levelRank = (l: ApprovalLevel): number => APPROVAL_LEVELS.indexOf(l);

/** Why `level` cannot be set on a release environment, or null. The lane is the only authority there. */
export function releaseLevelRefusal(level: ApprovalLevel): string | null {
  return RELEASE_REFUSED_LEVELS.includes(level)
    ? `${level} cannot be used for a release environment: the release lane only verifies a signature, so ${level} would make it take main's word. Use passkey or hardware; auto for a release is pinned in the release lane's own policy with required 0`
    : null;
}

export const envPolicyEntry = z.strictObject({
  required: z.int().min(1).max(MAX_REQUIRED_APPROVALS),
  allow_author_approval: z.boolean().default(false),
  key_policy: z.enum(KEY_POLICY_MODES).default("any"),
  /** Absent: `hardware` when `key_policy` is hardware, else `passkey` (what every entry meant before levels). */
  level: z.enum(APPROVAL_LEVELS).optional(),
});

export const approvalPolicyMap = z
  .record(z.string().min(1).max(100), envPolicyEntry)
  .superRefine((map, ctx) => {
    // The built-in release environment never takes a level the lane cannot verify (#1070).
    const e = map["release"];
    const refusal = e ? releaseLevelRefusal(entryLevel(e)) : null;
    if (refusal) ctx.addIssue({ code: "custom", path: ["release", "level"], message: refusal });
  });

export type EnvPolicyEntry = z.infer<typeof envPolicyEntry>;
export type ApprovalPolicyMap = z.infer<typeof approvalPolicyMap>;

/** The level an entry stands for. A hardware key policy always means `hardware`. */
export const entryLevel = (e: {
  key_policy: "any" | "hardware";
  level?: ApprovalLevel | undefined;
}): ApprovalLevel => (e.key_policy === "hardware" ? "hardware" : (e.level ?? "passkey"));

/**
 * Which built-in default an org without an explicit entry is under (#663). `solo`: at most one
 * person could approve, so a protected environment needs one approver and lets the author be it.
 * `strict`: two people, author excluded. An org moves to strict when a second eligible person
 * exists and never back on its own.
 */
export type DefaultMode = "solo" | "strict";

/**
 * What an environment with no entry has: protected ones need two people (one in `solo` mode), the
 * rest need none. `mode` only ever relaxes the protected environments of an org that has no one
 * else to ask.
 */
export function defaultEnvEntry(
  environment: string,
  mode: DefaultMode = "strict",
): { entry: EnvPolicyEntry; gated: boolean } {
  const gated = PROTECTED_ENVIRONMENTS.includes(environment);
  const solo = gated && mode === "solo";
  return {
    entry: {
      required: gated && !solo ? 2 : 1,
      allow_author_approval: solo,
      key_policy: "any",
    },
    gated,
  };
}

/** One environment's effective entry in a map: its own, or the built-in default. */
export const effective = (
  map: ApprovalPolicyMap,
  environment: string,
  mode: DefaultMode = "strict",
) => {
  const e = map[environment];
  return e ? { entry: e, gated: true } : defaultEnvEntry(environment, mode);
};

/**
 * The parts of a change to the map that weaken a protection, per environment: fewer approvers
 * required, the author allowed to approve, a hardware key policy relaxed to any key, or an
 * environment that waited for approval no longer doing so. Compared as effective policies, so
 * removing an entry counts when the default is weaker than what it held.
 */
export function approvalPolicyLoosening(
  before: ApprovalPolicyMap,
  after: ApprovalPolicyMap,
): string[] {
  const out: string[] = [];
  for (const environment of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = effective(before, environment);
    const a = effective(after, environment);
    if (a.gated && a.entry.required < b.entry.required)
      out.push(
        `${environment}: approvers required ${b.entry.required} -> ${a.entry.required}${
          a.entry.required < 2 ? " (one person can approve alone)" : ""
        }`,
      );
    if (a.entry.allow_author_approval && !b.entry.allow_author_approval)
      out.push(`${environment}: the author of a run may approve it`);
    if (b.entry.key_policy === "hardware" && a.entry.key_policy === "any")
      out.push(`${environment}: any key may approve, not only hardware keys`);
    if (a.gated && levelRank(entryLevel(a.entry)) < levelRank(entryLevel(b.entry)))
      out.push(`${environment}: approval level ${entryLevel(b.entry)} -> ${entryLevel(a.entry)}`);
    if (b.gated && !a.gated) out.push(`${environment}: no longer waits for approval`);
  }
  return out;
}
