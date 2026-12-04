// Persistent sandbox volumes (#749): a warm disk a provider keeps between jobs, such as a package
// manager store or a Docker layer cache. A volume is a poisoning route like the job cache, so it
// is kept apart the same way, and more strictly: the name is derived by the server from the org,
// project, trust class and ref scope, a job gets exactly one volume (its own), and nothing reads
// up or down. A trusted PR does NOT read the protected volume (the job cache lets it, a volume
// cannot be mounted read-only and then written to by a lower class without a copy). The release
// class gets none: a release job always starts cold.
import { createHash } from "node:crypto";
import type { SandboxVolume } from "@turntable/provider-sdk";
import { refScopeFor, type RunRefInfo } from "./cache/namespace";
import type { TrustClass } from "./trust";

/** Classes that may have a volume. */
const VOLUME_CLASSES: ReadonlySet<TrustClass> = new Set([
  "protected",
  "trusted_pr",
  "untrusted_pr",
]);

export type VolumeScope = { orgId: string; projectId: string };

/**
 * The volume for a job, or undefined when its class gets none. The name is a hash of the whole
 * namespace, so different orgs, projects, classes or pull requests never share one, and the
 * provider never sees an identifier it could mix up.
 */
export function volumeFor(
  scope: VolumeScope,
  klass: TrustClass,
  run: RunRefInfo,
): SandboxVolume | undefined {
  if (!VOLUME_CLASSES.has(klass)) return undefined;
  const key = JSON.stringify([scope.orgId, scope.projectId, klass, refScopeFor(klass, run)]);
  const name = `tt-vol-${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;
  return { name, labels: { "turntable.volume-class": klass } };
}
