// `release_approval_level: auto` at the two places a release run is created (#1070): tag ingest
// and `run_dispatch`. One decision, so both make the same one and fail closed the same way.
import { createHash } from "node:crypto";
import type { Db } from "../db";
import { DEFAULT_SIGNING_ENVIRONMENT, getProjectSigning } from "../db/repos/artifacts";
import type { AutoRelease } from "../db/repos/poll";
import type { Scope } from "../db/repos/scope";
import { effectiveReleaseApprovalLevel } from "../ops/setting-guard";
import type { TrustClass } from "../trust";

/** The git blob sha of a file's text: what GitHub reports as the workflow file's blob sha. */
export function gitBlobSha(text: string): string {
  const body = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
}

/**
 * What the project's `release_approval_level` releases for a run of `klass`, or undefined when
 * the level is `human`, the run is not a release run or the project's signing environment is not the default `release`. `wouldHold` is
 * whether the run would be created held for a release operator without it. An untrusted run is
 * never touched.
 */
export async function autoReleaseFor(
  db: Db,
  scope: Scope,
  klass: TrustClass,
  wouldHold: boolean,
  yaml: string,
): Promise<AutoRelease | undefined> {
  // Only a release run, and only with the fixed default signing environment: `signing_environment`
  // is owner-writable project data. Once this returns a value, every protected environment hold of
  // the release run is waived (not only the signing environment's).
  if (klass !== "release") return undefined;
  if (!scope.projectId) return undefined;
  const signingEnvironment = (await getProjectSigning(db, scope)).environment;
  if (signingEnvironment !== DEFAULT_SIGNING_ENVIRONMENT) return undefined;
  if ((await effectiveReleaseApprovalLevel(undefined, db, scope.orgId, scope.projectId)) !== "auto")
    return undefined;
  return {
    signingEnvironment,
    runWaived: wouldHold,
    workflowBlobSha: gitBlobSha(yaml),
  };
}
