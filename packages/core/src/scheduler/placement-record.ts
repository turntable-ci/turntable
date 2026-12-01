import type { Db } from "../db";
import { appendAudit, type Scope } from "../db/repos";
import type { PlacementDecision } from "./placement";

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
    input: { runId: ids.runId, jobId: ids.jobId, ...decision },
  });
}
