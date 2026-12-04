// Applies the operator's environment pins at boot (see env-pins.ts).
import { type Db, getOrgBySlug, getProjectBySlug } from "../db";
import type { AttestationStore } from "./attest";
import { EnvPinError, type EnvPins, RELEASE_REPO_PINS_ENV } from "./env-pins";

/**
 * Applies the pins at boot: records the digest (bumping the config version when it moved) and
 * writes each repository pin into the lane's file, resolving `<org slug>/<project slug>` against
 * the main database (read only). A project that does not exist stops the boot.
 */
export async function applyEnvPins(o: {
  pins: EnvPins;
  attest: AttestationStore;
  db: Db;
  now?: number;
}): Promise<{ changed: boolean }> {
  const { pins, attest, db } = o;
  for (const r of pins.repoPins) {
    const [orgSlug, projectSlug, ...extra] = r.project.split("/");
    const org = orgSlug && extra.length === 0 ? await getOrgBySlug(db, orgSlug) : undefined;
    const project =
      org && projectSlug ? await getProjectBySlug(db, { orgId: org.id }, projectSlug) : undefined;
    if (!org || !project)
      throw new EnvPinError(
        `${RELEASE_REPO_PINS_ENV}: a project is not <org slug>/<project slug> of an existing project`,
      );
    // Written only when it differs, so a restart does not move the config version.
    if (attest.pinnedRepo(org.id, project.id) !== r.repo)
      attest.pinRepo(org.id, project.id, r.repo, o.now ?? Date.now());
  }
  return { changed: attest.syncEnvPinsDigest(pins.digest) };
}
