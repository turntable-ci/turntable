import type { Db } from "../db";
import { appendAudit } from "../db/repos";
import type { NetworkSnapshot } from "../network";
import { systemOrgId } from "./failures";

/**
 * Writes the system-chain row for a degraded window that passed its maximum (#785): claims
 * resumed with the probe still failing. Fixed fields and counts only, no probe detail.
 */
export async function auditNetworkGiveUp(
  db: Db,
  snap: NetworkSnapshot,
  maxDegradedMs: number,
): Promise<void> {
  await appendAudit(
    db,
    { orgId: await systemOrgId(db) },
    {
      principalKind: "system",
      principalId: "network-probe",
      op: "network.gave_up",
      effect: "write",
      outcome: "ok",
      input: {
        state: "gave_up",
        since: snap.since,
        failures: snap.consecutive_failures,
        max_degraded_ms: maxDegradedMs,
      },
    },
  );
}
