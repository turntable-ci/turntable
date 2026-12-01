import type { Db } from "../db";
import { appendAudit, type Scope } from "../db/repos";
import type { PlacementDecision } from "./placement";

/** Entries kept in the audit record; chosen and scored entries come before rejected ones. */
export const MAX_RECORDED_CANDIDATES = 12;

/**
 * Records a placement in the org's audit chain (`placement.choose`): the run, the policy, every
 * candidate with its score or the filter that dropped it, and the choice. Provider names and
 * fixed words only.
 */
export async function recordPlacement(
  db: Db,
  scope: Scope,
  ids: { runId: string; jobId: string },
  decision: PlacementDecision,
): Promise<void> {
  await appendAudit(db, scope, {
    principalKind: "system",
    principalId: "scheduler",
    op: "placement.choose",
    effect: "write",
    outcome: decision.chosen === null ? "refused" : "ok",
    // Verdict first and the candidate list capped, so the audit input limit never cuts the JSON.
    input: {
      runId: ids.runId,
      jobId: ids.jobId,
      policy: decision.policy,
      chosen: decision.chosen,
      reason: decision.reason,
      candidateCount: decision.candidates.length,
      candidates: [...decision.candidates]
        .sort((a, b) => Number(b.score !== undefined) - Number(a.score !== undefined))
        .slice(0, MAX_RECORDED_CANDIDATES),
    },
  });
}
