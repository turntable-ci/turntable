// `release_approval_level: auto` at the two places a release run is created (#1070): tag ingest
// and `run_dispatch`. One decision, so both make the same one and fail closed the same way.
import { createHash } from "node:crypto";
import type { Db } from "../db";
import { getProjectSigning } from "../db/repos/artifacts";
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
 * the level is `human` or the run is not one that can hold deploy credentials. `wouldHold` is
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
  if (klass !== "release" && klass !== "protected") return undefined;
  if (!scope.projectId) return undefined;
  const signingEnvironment = (await getProjectSigning(db, scope)).environment;
  // A protected run holds nothing of this level's unless a job can name the signing environment
  // (a substring test, so it only ever over-matches), so the setting is not read for the rest.
  if (klass === "protected" && !yaml.includes(signingEnvironment)) return undefined;
  if ((await effectiveReleaseApprovalLevel(undefined, db, scope.orgId, scope.projectId)) !== "auto")
    return undefined;
  return {
    signingEnvironment,
    runWaived: wouldHold && klass === "release",
    workflowBlobSha: gitBlobSha(yaml),
  };
}
