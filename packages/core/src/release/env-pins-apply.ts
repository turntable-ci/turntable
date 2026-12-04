// Applies the operator's environment pins at boot (see env-pins.ts).
import { type Db, getOrgBySlug, getProjectBySlug } from "../db";
import type { AttestationStore } from "./attest";
import type { CosignKey } from "./cosign";
import {
  EnvPinError,
  type EnvPins,
  RELEASE_APPROVAL_POLICY_ENV,
  RELEASE_APPROVERS_ENV,
  RELEASE_COSIGN_KEYS_ENV,
  RELEASE_REPO_PINS_ENV,
} from "./env-pins";

/** The org and project ids a `<org slug>/<project slug>` names; throws EnvPinError when there is none. */
export async function resolveProjectSlug(
  db: Db,
  slug: string,
  variable: string,
): Promise<{ orgId: string; projectId: string }> {
  const [orgSlug, projectSlug, ...extra] = slug.split("/");
  const org = orgSlug && extra.length === 0 ? await getOrgBySlug(db, orgSlug) : undefined;
  const project =
    org && projectSlug ? await getProjectBySlug(db, { orgId: org.id }, projectSlug) : undefined;
  if (!org || !project)
    throw new EnvPinError(
      `${variable}: a project is not <org slug>/<project slug> of an existing project`,
    );
  return { orgId: org.id, projectId: project.id };
}

/**
 * Applies the pins at boot: records the digest (bumping the config version when it moved), writes
 * each repository pin into the lane's file, and hands the environment's co-signing keys to the
 * store, resolving slugs against the main database (read only). A slug that names nothing stops
 * the boot. Returns the org id of every org slug a scoped approver list or policy names.
 */
export async function applyEnvPins(o: {
  pins: EnvPins;
  attest: AttestationStore;
  db: Db;
  now?: number;
}): Promise<{ changed: boolean; orgIds: ReadonlyMap<string, string> }> {
  const { pins, attest, db } = o;
  for (const r of pins.repoPins) {
    const { orgId, projectId } = await resolveProjectSlug(db, r.project, RELEASE_REPO_PINS_ENV);
    // Written only when it differs, so a restart does not move the config version.
    if (attest.pinnedRepo(orgId, projectId) !== r.repo)
      attest.pinRepo(orgId, projectId, r.repo, o.now ?? Date.now());
  }
  const keys = new Map<string, CosignKey[]>();
  for (const c of pins.cosignKeys) {
    const { orgId, projectId } = await resolveProjectSlug(db, c.project, RELEASE_COSIGN_KEYS_ENV);
    keys.set(`${orgId}/${projectId}`, c.keys);
  }
  attest.setEnvCosignKeys(keys);
  const orgIds = new Map<string, string>();
  const scoped: [string, string][] = [
    ...Object.keys(pins.orgApprovers).map((s): [string, string] => [s, RELEASE_APPROVERS_ENV]),
    ...Object.keys(pins.orgPolicies).map((s): [string, string] => [s, RELEASE_APPROVAL_POLICY_ENV]),
  ];
  for (const [slug, variable] of scoped) {
    const org = await getOrgBySlug(db, slug);
    if (!org) throw new EnvPinError(`${variable}: an org slug is not an existing org`);
    orgIds.set(slug, org.id);
  }
  return { changed: attest.syncEnvPinsDigest(pins.digest), orgIds };
}
