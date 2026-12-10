// Releases the release-gate environment job of an auto-approved org (#1070). The lane's own
// pinned policy (TURNTABLE_RELEASE_APPROVAL_POLICY, a scoped entry with required 0 or level auto)
// is the only input: the database's policy never makes a job release itself. Only the job of the
// project's release environment is released; every other gate stays with its humans.
import {
  appendAudit,
  getProjectSigning,
  listAwaitingJobs,
  plannedEnvironment,
  releaseEnvironmentJobs,
  type Db,
} from "../db";

/** Releases what waits on the release environment for each org. Returns how many jobs it released. */
export async function releaseAutoGates(o: {
  db: Db;
  /** Org slug to org id, for the orgs the lane's environment waives approval for. */
  orgs: ReadonlyMap<string, string>;
}): Promise<number> {
  let total = 0;
  for (const [slug, orgId] of o.orgs) {
    const awaiting = (await listAwaitingJobs(o.db, orgId)).filter(
      (j) => j.approvalKind === "environment",
    );
    const seen = new Set<string>();
    for (const j of awaiting) {
      const environment = plannedEnvironment(j.planned);
      if (environment === undefined) continue;
      const key = `${j.projectId}/${j.runId}/${environment}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const scope = { orgId, projectId: j.projectId };
      if ((await getProjectSigning(o.db, scope)).environment !== environment) continue;
      const r = await releaseEnvironmentJobs(o.db, scope, j.runId, environment);
      if (r.released === 0) continue;
      total += r.released;
      await appendAudit(o.db, scope, {
        principalKind: "system",
        principalId: "release-lane",
        op: "release_gate_auto",
        effect: "write",
        outcome: "ok",
        input: {
          approval: "auto",
          policy_source: "lane_env",
          org: slug,
          run: j.runId,
          environment,
          released_jobs: r.released,
        },
      });
    }
  }
  return total;
}
