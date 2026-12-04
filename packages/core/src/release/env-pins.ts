// Operator pins from the release service's own environment (#352). A host with no shell (the
// distroless Railway image) cannot run `turntable release approver pin`, and the config channel
// refuses pins on purpose (main holds its key and certificate). The release service's own
// variables are a third path that the main service cannot write: the operator sets them on the
// release service, and the lane reads them once at boot.
//
//   TURNTABLE_RELEASE_APPROVERS         JSON list of approver keys (see `release approver export`)
//   TURNTABLE_RELEASE_APPROVAL_POLICY   JSON {required, author_may_approve, key_policy}
//   TURNTABLE_RELEASE_REPO_PINS         JSON {project: owner/name}
//
// They are authoritative when set: the lane's pinned approvers and policy are merged with them
// (an environment key wins over a file pin of the same id, an environment policy replaces the
// file policy), and nothing sent over the channel can undo them. A revoke still works (it only
// denies). A key whose `public_key_sha256` is not the hash of its `public_key` stops the boot.
import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeAaguid, PRESET_NAMES } from "../approvals/key-policy";
import { envPolicyEntry, type EnvPolicyEntry } from "../approvals/policy-setting";
import type { PinnedApprover } from "./attest";

export const RELEASE_APPROVERS_ENV = "TURNTABLE_RELEASE_APPROVERS";
export const RELEASE_APPROVAL_POLICY_ENV = "TURNTABLE_RELEASE_APPROVAL_POLICY";
export const RELEASE_REPO_PINS_ENV = "TURNTABLE_RELEASE_REPO_PINS";

/** A bad pin variable: names the variable and what is wrong, never echoes a value. */
export class EnvPinError extends Error {}

export const sha256Hex = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");

const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const entrySchema = z.strictObject({
  name: z.string().min(1).max(512),
  kind: z.enum(["webauthn", "ed25519"]),
  public_key: z.string().min(1).max(4096),
  public_key_sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  credential_id: z.string().min(1).max(8192).optional(),
  /** The approver id the key signs under on the main service. Default: `name`. */
  id: z.string().optional(),
  /** The forge login the approval counts as (author exclusion, one person once). Default: `name`. */
  forge_login: z.string().min(1).max(512).optional(),
  alg: z.enum(["ES256", "EdDSA"]).optional(),
  aaguid: z.string().max(64).optional(),
  attested: z.boolean().optional(),
});
export type ApproverEntry = z.infer<typeof entrySchema>;

const policySchema = z.strictObject({
  required: envPolicyEntry.shape.required,
  author_may_approve: z.boolean().default(false),
  key_policy: z.enum(["any", "hardware"]).default("any"),
  /** With key_policy hardware: the AAGUID allowlist (vendor presets and/or UUIDs). */
  presets: z.array(z.string().max(64)).max(32).default([]),
  aaguids: z.array(z.string().max(64)).max(256).default([]),
});

/** The policy the environment sets: one rule for every environment the lane asks about. */
export type EnvApprovalPolicy = {
  entry: EnvPolicyEntry;
  keyPolicy: { mode: "any" | "hardware"; presets: string[]; aaguids: string[] };
};

export type EnvRepoPin = { project: string; repo: string };

export type EnvPins = {
  approvers: PinnedApprover[];
  policy: EnvApprovalPolicy | undefined;
  repoPins: EnvRepoPin[];
  /** A hash over the three variables as parsed: it moves when any of them changes ("" when none is set). */
  digest: string;
};

function json(name: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new EnvPinError(`${name} is not valid JSON`);
  }
}

/** Turns one export entry into the facts the lane pins. Throws EnvPinError. */
export function approverFromEntry(e: ApproverEntry, label: string): PinnedApprover {
  if (sha256Hex(e.public_key) !== e.public_key_sha256.toLowerCase()) {
    throw new EnvPinError(
      `${RELEASE_APPROVERS_ENV}: ${label}: public_key_sha256 is not the sha256 of its public_key`,
    );
  }
  const id = e.id ?? e.name;
  if (!ID.test(id)) {
    throw new EnvPinError(
      `${RELEASE_APPROVERS_ENV}: ${label}: the approver id (id, else name) must be 1 to 100 letters, digits or . _ : -`,
    );
  }
  if (e.kind === "webauthn" && !e.credential_id) {
    throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: a webauthn key needs credential_id`);
  }
  if (e.kind === "ed25519" && e.credential_id !== undefined) {
    throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: credential_id is only for webauthn`);
  }
  if (e.aaguid !== undefined && normalizeAaguid(e.aaguid) === null) {
    throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: aaguid is not a UUID`);
  }
  const alg = e.alg ?? (e.kind === "ed25519" ? "EdDSA" : "ES256");
  if ((e.kind === "ed25519") !== (alg === "EdDSA")) {
    throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: alg does not fit the kind`);
  }
  return {
    id,
    kind: e.kind,
    publicKey: e.public_key,
    alg,
    person: e.name,
    forgeLogin: e.forge_login ?? e.name,
    credentialId: e.credential_id ?? null,
    aaguid: e.aaguid === undefined ? null : normalizeAaguid(e.aaguid),
    attested: e.attested === true,
  };
}

export function parseEnvPins(env: Record<string, string | undefined>): EnvPins {
  const approversRaw = env[RELEASE_APPROVERS_ENV]?.trim();
  const policyRaw = env[RELEASE_APPROVAL_POLICY_ENV]?.trim();
  const reposRaw = env[RELEASE_REPO_PINS_ENV]?.trim();

  const approvers: PinnedApprover[] = [];
  if (approversRaw) {
    const list = z.array(z.unknown()).safeParse(json(RELEASE_APPROVERS_ENV, approversRaw));
    if (!list.success) throw new EnvPinError(`${RELEASE_APPROVERS_ENV} must be a JSON list`);
    list.data.forEach((raw, i) => {
      const p = entrySchema.safeParse(raw);
      const label = `entry ${i + 1}`;
      if (!p.success) {
        const where = p.error.issues[0]?.path.join(".") || "entry";
        throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: invalid ${where}`);
      }
      const a = approverFromEntry(p.data, label);
      if (approvers.some((x) => x.id === a.id))
        throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: duplicate approver id`);
      approvers.push(a);
    });
  }

  let policy: EnvApprovalPolicy | undefined;
  if (policyRaw) {
    const p = policySchema.safeParse(json(RELEASE_APPROVAL_POLICY_ENV, policyRaw));
    if (!p.success) {
      const where = p.error.issues[0]?.path.join(".") || "value";
      throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: invalid ${where}`);
    }
    for (const n of p.data.presets)
      if (!PRESET_NAMES.includes(n))
        throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: unknown preset ${n}`);
    if (p.data.aaguids.some((a) => normalizeAaguid(a) === null))
      throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: an aaguid is not a UUID`);
    if (p.data.key_policy === "hardware" && p.data.presets.length + p.data.aaguids.length === 0)
      throw new EnvPinError(
        `${RELEASE_APPROVAL_POLICY_ENV}: key_policy hardware needs presets or aaguids, or no key would count`,
      );
    policy = {
      entry: {
        required: p.data.required,
        allow_author_approval: p.data.author_may_approve,
        key_policy: p.data.key_policy,
      },
      keyPolicy: {
        mode: p.data.key_policy,
        presets: p.data.presets,
        aaguids: p.data.aaguids.map((a) => normalizeAaguid(a)!),
      },
    };
  }

  const repoPins: EnvRepoPin[] = [];
  if (reposRaw) {
    const m = z
      .record(z.string().min(1).max(200), z.string())
      .safeParse(json(RELEASE_REPO_PINS_ENV, reposRaw));
    if (!m.success)
      throw new EnvPinError(
        `${RELEASE_REPO_PINS_ENV} must be a JSON object of project to owner/name`,
      );
    for (const [project, repo] of Object.entries(m.data)) {
      if (!REPO.test(repo))
        throw new EnvPinError(
          `${RELEASE_REPO_PINS_ENV}: the repository of a project must be owner/name`,
        );
      repoPins.push({ project, repo: repo.toLowerCase() });
    }
    repoPins.sort((a, b) => a.project.localeCompare(b.project));
  }

  const sortedApprovers = [...approvers].sort((a, b) => a.id.localeCompare(b.id));
  const digest =
    approvers.length === 0 && !policy && repoPins.length === 0
      ? ""
      : sha256Hex(JSON.stringify({ approvers: sortedApprovers, policy, repoPins }));
  return { approvers, policy, repoPins, digest };
}
