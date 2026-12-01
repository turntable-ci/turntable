// Approval gates (#816): a named gate per project, and a person's approval of one (gate, sha).
// A job whose `environment:` names a gate waits until the run's exact sha is approved.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "..";
import { aggregateRunStatus } from "../job-state";
import * as s from "../schema";
import { ulid } from "../ulid";
import { plannedEnvironment } from "./approvals";
import { listAttempts, listJobs, setRunStatus, transitionJob, updateAttempt } from "./index";
import { effectiveStates } from "./readiness";
import { requireProject, type Scope } from "./scope";
import { releasedPatch } from "./waiting";

export type ApprovalGate = typeof s.approvalGates.$inferSelect;
export type GateApproval = typeof s.gateApprovals.$inferSelect;

/** A scope with a project; a bare org scope is refused. */
type ProjectScope = Scope;

/** The gate names are workflow environment names: short, plain, case-sensitive. */
export const GATE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const pid = (scope: Scope): string => requireProject(scope).projectId;

/** Gate names match like GitHub's environment names: case-insensitively, stored lowercase. */
const norm = (name: string): string => name.toLowerCase();

const sameSha = (sha: string): string => sha.toLowerCase();

export function listGates(db: Db, scope: ProjectScope): Promise<ApprovalGate[]> {
  return db.run((h) =>
    h.orm
      .select()
      .from(s.approvalGates)
      .where(and(eq(s.approvalGates.orgId, scope.orgId), eq(s.approvalGates.projectId, pid(scope))))
      .orderBy(s.approvalGates.name),
  );
}

export async function getGate(
  db: Db,
  scope: ProjectScope,
  name: string,
): Promise<ApprovalGate | undefined> {
  return (await listGates(db, scope)).find((g) => g.name === norm(name));
}

export function upsertGate(
  db: Db,
  scope: ProjectScope,
  g: { name: string; onUnapproved: s.GateOnUnapproved; minRole: string; by: string },
): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .insert(s.approvalGates)
      .values({
        orgId: scope.orgId,
        projectId: pid(scope),
        name: norm(g.name),
        onUnapproved: g.onUnapproved,
        minRole: g.minRole,
        updatedBy: g.by,
      })
      .onConflictDoUpdate({
        target: [s.approvalGates.orgId, s.approvalGates.projectId, s.approvalGates.name],
        set: {
          onUnapproved: g.onUnapproved,
          minRole: g.minRole,
          updatedBy: g.by,
          updatedAt: Date.now(),
        },
      });
  });
}

/** Removes the gate and its approvals. Returns false when there was none. */
export function deleteGate(db: Db, scope: ProjectScope, name: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.orm
      .delete(s.gateApprovals)
      .where(
        and(
          eq(s.gateApprovals.orgId, scope.orgId),
          eq(s.gateApprovals.projectId, pid(scope)),
          eq(s.gateApprovals.gate, norm(name)),
        ),
      );
    const rows = await tx.orm
      .delete(s.approvalGates)
      .where(
        and(
          eq(s.approvalGates.orgId, scope.orgId),
          eq(s.approvalGates.projectId, pid(scope)),
          eq(s.approvalGates.name, norm(name)),
        ),
      )
      .returning({ name: s.approvalGates.name });
    return rows.length > 0;
  });
}

/** True when a live (not revoked) approval of exactly this sha exists for the gate. */
export async function isGateApproved(
  db: Db,
  scope: ProjectScope,
  gate: string,
  sha: string,
): Promise<boolean> {
  const rows = await db.run((h) =>
    h.orm
      .select({ id: s.gateApprovals.id })
      .from(s.gateApprovals)
      .where(
        and(
          eq(s.gateApprovals.orgId, scope.orgId),
          eq(s.gateApprovals.projectId, pid(scope)),
          eq(s.gateApprovals.gate, norm(gate)),
          eq(s.gateApprovals.sha, sameSha(sha)),
          isNull(s.gateApprovals.revokedAt),
        ),
      )
      .limit(1),
  );
  return rows.length > 0;
}

export function listGateApprovals(
  db: Db,
  scope: ProjectScope,
  filter: { gate?: string | undefined; sha?: string | undefined },
): Promise<GateApproval[]> {
  return db.run((h) =>
    h.orm
      .select()
      .from(s.gateApprovals)
      .where(
        and(
          eq(s.gateApprovals.orgId, scope.orgId),
          eq(s.gateApprovals.projectId, pid(scope)),
          filter.gate === undefined ? undefined : eq(s.gateApprovals.gate, norm(filter.gate)),
          filter.sha === undefined ? undefined : eq(s.gateApprovals.sha, sameSha(filter.sha)),
        ),
      )
      .orderBy(sql`${s.gateApprovals.createdAt} desc`)
      .limit(100),
  );
}

/**
 * Records the approval of (gate, sha) and releases the jobs of the project's runs at that sha that
 * wait on the gate. One transaction. A second approval of the same pair changes nothing.
 */
export function approveGateSha(
  db: Db,
  scope: ProjectScope,
  a: { gate: string; sha: string; by: string; now?: number },
): Promise<{ created: boolean; released: number }> {
  return db.transaction(async (tx) => {
    const created = !(await isGateApproved(tx, scope, a.gate, a.sha));
    if (created) {
      await tx.orm.insert(s.gateApprovals).values({
        id: ulid(),
        orgId: scope.orgId,
        projectId: pid(scope),
        gate: norm(a.gate),
        sha: sameSha(a.sha),
        approvedBy: a.by,
      });
    }
    return { created, released: await releaseGateJobs(tx, scope, a.gate, a.sha, a.now) };
  });
}

/** Revokes the live approvals of (gate, sha). Jobs already released keep running. */
export function revokeGateSha(
  db: Db,
  scope: ProjectScope,
  a: { gate: string; sha: string; by: string; now?: number },
): Promise<number> {
  return db.run(async (h) => {
    const rows = await h.orm
      .update(s.gateApprovals)
      .set({ revokedAt: a.now ?? Date.now(), revokedBy: a.by })
      .where(
        and(
          eq(s.gateApprovals.orgId, scope.orgId),
          eq(s.gateApprovals.projectId, pid(scope)),
          eq(s.gateApprovals.gate, norm(a.gate)),
          eq(s.gateApprovals.sha, sameSha(a.sha)),
          isNull(s.gateApprovals.revokedAt),
        ),
      )
      .returning({ id: s.gateApprovals.id });
    return rows.length;
  });
}

/** Queues the jobs held on `gate` in runs at `sha`. Returns how many were released. */
async function releaseGateJobs(
  tx: Db,
  scope: ProjectScope,
  gate: string,
  sha: string,
  now = Date.now(),
): Promise<number> {
  const runs = await tx.orm
    .select({ id: s.runs.id })
    .from(s.runs)
    .where(
      and(
        eq(s.runs.orgId, scope.orgId),
        eq(s.runs.projectId, pid(scope)),
        sql`lower(${s.runs.sha}) = ${sameSha(sha)}`,
      ),
    );
  let released = 0;
  for (const run of runs) {
    const jobs = (await listJobs(tx, scope, run.id)).filter(
      (j) =>
        j.state === "awaiting_approval" &&
        j.approvalKind === "gate" &&
        plannedEnvironment(j.planned)?.toLowerCase() === norm(gate),
    );
    for (const job of jobs) {
      await transitionJob(tx, scope, job.id, "queued");
      const waiting = (await listAttempts(tx, scope, job.id)).findLast(
        (x) => x.state === "awaiting_approval",
      );
      if (waiting) {
        await updateAttempt(tx, scope, waiting.id, {
          state: "queued",
          ...releasedPatch(waiting, now),
        });
      }
      released += 1;
    }
    if (jobs.length > 0) {
      const all = await listJobs(tx, scope, run.id);
      await setRunStatus(tx, scope, run.id, aggregateRunStatus(effectiveStates(all)));
    }
  }
  return released;
}
