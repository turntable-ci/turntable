import { z } from "zod";

// Where a job attempt's time goes before its first step (#1032): the server checkout, action
// resolution, the provider create, the tarball upload and the rest of the sandbox setup. Kept
// apart so a slow phase is blamed on the right component.

export const PHASE_NAMES = ["checkout", "resolve", "provider_create", "upload", "setup"] as const;
export type PhaseName = (typeof PHASE_NAMES)[number];

/** A phase this long is named by the failure digest (the alert's threshold is a setting). */
export const SLOW_PHASE_DIGEST_MS = 30_000;

/** The attempt row's columns for the phases, in ms. Null: not measured. */
export type PhaseColumns = {
  checkoutMs: number | null;
  resolveMs: number | null;
  providerCreateMs: number | null;
  uploadMs: number | null;
  setupMs: number | null;
};

export type Phases = Record<`${PhaseName}_ms`, number | null>;

export function phasesOf(a: PhaseColumns): Phases {
  return {
    checkout_ms: a.checkoutMs,
    resolve_ms: a.resolveMs,
    provider_create_ms: a.providerCreateMs,
    upload_ms: a.uploadMs,
    setup_ms: a.setupMs,
  };
}

/** The slowest phase, when it ran at least `thresholdMs` (0 or less: never). */
export function slowestPhase(
  p: Phases,
  thresholdMs: number,
): { phase: PhaseName; ms: number } | null {
  if (thresholdMs <= 0) return null;
  let best: { phase: PhaseName; ms: number } | null = null;
  for (const phase of PHASE_NAMES) {
    const ms = p[`${phase}_ms`];
    if (ms !== null && ms >= thresholdMs && (!best || ms > best.ms)) best = { phase, ms };
  }
  return best;
}

/** The zod shape every op shows for the phases of an attempt. */
export const phasesSchema = z
  .object({
    checkout_ms: z.int().nullable().describe("Server checkout of the repo tree, in ms."),
    resolve_ms: z.int().nullable().describe("Action resolution, in ms."),
    provider_create_ms: z
      .int()
      .nullable()
      .describe("The provider's create call, capacity wait included, in ms."),
    upload_ms: z.int().nullable().describe("Pushing the act and repo tarballs, in ms."),
    setup_ms: z.int().nullable().describe("Other sandbox preparation until act starts, in ms."),
  })
  .describe(
    "Where the time before the first step went (#1032). Each is null when not measured (a job that reused a shared checkout, a phase not reached, a row from before the split).",
  );
