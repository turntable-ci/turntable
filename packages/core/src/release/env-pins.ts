// Operator pins from the release service's own environment (#352). A host with no shell (the
// distroless Railway image) cannot run `turntable release approver pin`, and the config channel
// refuses pins on purpose (main holds its key and certificate). The release service's own
// variables are a third path that the main service cannot write: the operator sets them on the
// release service, and the lane reads them once at boot.
//
//   TURNTABLE_RELEASE_APPROVERS         JSON list of approver keys (see `release approver export`),
//                                       or {org slug: list} to pin keys for one org each
//   TURNTABLE_RELEASE_APPROVAL_POLICY   JSON {required, author_may_approve, key_policy}, or
//                                       {org slug: that} to set a policy for one org each. Only
//                                       the per-org form takes {"required": 0} or {"level":
//                                       "auto"}: that org's releases need no human approval
//                                       (#1070). Nothing else can set 0.
//   TURNTABLE_RELEASE_REPO_PINS         JSON {org/project: owner/name}; when set it is the only
//                                       source of repository pins (the channel refuses the first pin)
//   TURNTABLE_RELEASE_COSIGN_KEYS       JSON {org slug: {project slug: [co-signing key]}}, each key
//                                       as `release cosign set` takes it (public PEM only)
//
// A list or a policy that is not scoped applies to every org the lane serves. A scoped one applies
// to that org only: an approver pinned for one org cannot approve another org's release.
//
// They are authoritative when set: the lane's pinned approvers and policy are merged with them
// (an environment key wins over a file pin of the same id, an environment policy replaces the
// file policy), and nothing sent over the channel can undo them. A revoke still works (it only
// denies). A key whose `public_key_sha256` is not the hash of its `public_key` stops the boot.
import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeAaguid, PRESET_NAMES } from "../approvals/key-policy";
import { MAX_REQUIRED_APPROVALS, type EnvPolicyEntry } from "../approvals/policy-setting";
import type { PinnedApprover } from "./attest";
import { CosignConfigError, cosignKeyId, parseCosignKey, type CosignKey } from "./cosign";

export const RELEASE_APPROVERS_ENV = "TURNTABLE_RELEASE_APPROVERS";
export const RELEASE_APPROVAL_POLICY_ENV = "TURNTABLE_RELEASE_APPROVAL_POLICY";
export const RELEASE_REPO_PINS_ENV = "TURNTABLE_RELEASE_REPO_PINS";
export const RELEASE_COSIGN_KEYS_ENV = "TURNTABLE_RELEASE_COSIGN_KEYS";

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
  /** 0 is accepted here only, and only for a scoped (per org) policy: see `auto` below. */
  required: z.int().min(0).max(MAX_REQUIRED_APPROVALS).optional(),
  /** `auto`: no human release approval is needed for this org (#1070). Same as `required: 0`. */
  level: z.literal("auto").optional(),
  author_may_approve: z.boolean().default(false),
  key_policy: z.enum(["any", "hardware"]).default("any"),
  /** With key_policy hardware: the AAGUID allowlist (vendor presets and/or UUIDs). */
  presets: z.array(z.string().max(64)).max(32).default([]),
  aaguids: z.array(z.string().max(64)).max(256).default([]),
});

/** The policy the environment sets: one rule for every environment the lane asks about. */
export type EnvApprovalPolicy = {
  entry: EnvPolicyEntry;
  /**
   * True when this org's releases need no human approval (#1070). Set only by a scoped policy of
   * this variable: the main database, the config channel and the lane's file cannot produce it.
   */
  auto: boolean;
  keyPolicy: { mode: "any" | "hardware"; presets: string[]; aaguids: string[] };
};

export type EnvRepoPin = { project: string; repo: string };

/** The co-signing keys one project is pinned to by the environment. */
export type EnvCosignPin = { project: string; keys: CosignKey[] };

export type EnvPins = {
  /** Approver keys that apply to every org. */
  approvers: PinnedApprover[];
  /** Approver keys by org slug: each counts for that org only. */
  orgApprovers: Record<string, PinnedApprover[]>;
  /** The policy for every org without one of its own. */
  policy: EnvApprovalPolicy | undefined;
  /** Policies by org slug. */
  orgPolicies: Record<string, EnvApprovalPolicy>;
  repoPins: EnvRepoPin[];
  /** True when the repo pin variable is set, even to `{}`: the environment is then the only source. */
  repoPinsSet: boolean;
  /** Co-signing keys by `<org slug>/<project slug>`. */
  cosignKeys: EnvCosignPin[];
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

function parseApproverList(raw: unknown, scope: string): PinnedApprover[] {
  const list = z.array(z.unknown()).safeParse(raw);
  if (!list.success)
    throw new EnvPinError(`${RELEASE_APPROVERS_ENV}${scope} must be a JSON list of keys`);
  const approvers: PinnedApprover[] = [];
  list.data.forEach((item, i) => {
    const p = entrySchema.safeParse(item);
    const label = `${scope ? `${scope.trim()} ` : ""}entry ${i + 1}`;
    if (!p.success) {
      const where = p.error.issues[0]?.path.join(".") || "entry";
      throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: invalid ${where}`);
    }
    const a = approverFromEntry(p.data, label);
    if (approvers.some((x) => x.id === a.id))
      throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: ${label}: duplicate approver id`);
    approvers.push(a);
  });
  return approvers;
}

function parsePolicy(raw: unknown, scoped: boolean): EnvApprovalPolicy {
  const p = policySchema.safeParse(raw);
  if (!p.success) {
    const where = p.error.issues[0]?.path.join(".") || "value";
    throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: invalid ${where}`);
  }
  const auto = p.data.level === "auto" || p.data.required === 0;
  if (auto && !scoped)
    throw new EnvPinError(
      `${RELEASE_APPROVAL_POLICY_ENV}: no approval (required 0 or level auto) must name its org: {"<org slug>": ...}`,
    );
  if (p.data.level === "auto" && p.data.required !== undefined && p.data.required !== 0)
    throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: level auto means required 0`);
  if (p.data.required === undefined && !auto)
    throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: invalid required`);
  for (const n of p.data.presets)
    if (!PRESET_NAMES.includes(n))
      throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: unknown preset ${n}`);
  if (p.data.aaguids.some((a) => normalizeAaguid(a) === null))
    throw new EnvPinError(`${RELEASE_APPROVAL_POLICY_ENV}: an aaguid is not a UUID`);
  if (p.data.key_policy === "hardware" && p.data.presets.length + p.data.aaguids.length === 0)
    throw new EnvPinError(
      `${RELEASE_APPROVAL_POLICY_ENV}: key_policy hardware needs presets or aaguids, or no key would count`,
    );
  return {
    auto,
    entry: {
      required: auto ? 0 : p.data.required!,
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

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseCosignKeys(raw: unknown): EnvCosignPin[] {
  const bad = (why: string): EnvPinError => new EnvPinError(`${RELEASE_COSIGN_KEYS_ENV}: ${why}`);
  if (!isPlainObject(raw))
    throw bad("must be a JSON object of org slug to project slug to a list of keys");
  const out: EnvCosignPin[] = [];
  for (const [org, projects] of Object.entries(raw)) {
    if (!isPlainObject(projects)) throw bad("each org maps project slugs to a list of keys");
    for (const [project, list] of Object.entries(projects)) {
      if (!Array.isArray(list) || list.length === 0)
        throw bad("each project needs a non-empty list of keys");
      const keys: CosignKey[] = list.map((item, i) => {
        const label = `${org}/${project} entry ${i + 1}`;
        try {
          const key = parseCosignKey(item);
          const id = isPlainObject(item) ? item.key_id : undefined;
          if (id !== undefined && id !== cosignKeyId(key.public_key_pem))
            throw bad(`${label}: key_id is not the id of its public_key_pem`);
          return key;
        } catch (e) {
          if (e instanceof CosignConfigError) throw bad(`${label}: ${e.message}`);
          throw e;
        }
      });
      if (new Set(keys.map((k) => k.name)).size !== keys.length)
        throw bad(`${org}/${project}: duplicate key name`);
      out.push({ project: `${org}/${project}`, keys });
    }
  }
  return out.sort((a, b) => a.project.localeCompare(b.project));
}

export function parseEnvPins(env: Record<string, string | undefined>): EnvPins {
  const approversRaw = env[RELEASE_APPROVERS_ENV]?.trim();
  const policyRaw = env[RELEASE_APPROVAL_POLICY_ENV]?.trim();
  const reposRaw = env[RELEASE_REPO_PINS_ENV]?.trim();
  const cosignRaw = env[RELEASE_COSIGN_KEYS_ENV]?.trim();

  let approvers: PinnedApprover[] = [];
  const orgApprovers: Record<string, PinnedApprover[]> = {};
  if (approversRaw) {
    const v = json(RELEASE_APPROVERS_ENV, approversRaw);
    if (isPlainObject(v)) {
      for (const [org, list] of Object.entries(v)) {
        if (!list || !Array.isArray(list))
          throw new EnvPinError(`${RELEASE_APPROVERS_ENV}: each org maps to a list of keys`);
        orgApprovers[org] = parseApproverList(list, ` for ${org}`);
      }
    } else {
      approvers = parseApproverList(v, "");
    }
  }

  let policy: EnvApprovalPolicy | undefined;
  const orgPolicies: Record<string, EnvApprovalPolicy> = {};
  if (policyRaw) {
    const v = json(RELEASE_APPROVAL_POLICY_ENV, policyRaw);
    // A policy has `required`; a map of org slug to policy does not.
    if (isPlainObject(v) && !("required" in v)) {
      for (const [org, p] of Object.entries(v)) orgPolicies[org] = parsePolicy(p, true);
    } else {
      policy = parsePolicy(v, false);
    }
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

  const cosignKeys = cosignRaw ? parseCosignKeys(json(RELEASE_COSIGN_KEYS_ENV, cosignRaw)) : [];

  const byId = (a: PinnedApprover, b: PinnedApprover): number => a.id.localeCompare(b.id);
  const sortedApprovers = [...approvers].sort(byId);
  const scopedApprovers = Object.fromEntries(
    Object.entries(orgApprovers)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([org, list]) => [org, [...list].sort(byId)]),
  );
  const scopedPolicies = Object.fromEntries(
    Object.entries(orgPolicies).sort(([a], [b]) => a.localeCompare(b)),
  );
  const empty =
    approvers.length === 0 &&
    Object.keys(orgApprovers).length === 0 &&
    !policy &&
    Object.keys(orgPolicies).length === 0 &&
    repoPins.length === 0 &&
    cosignKeys.length === 0;
  const digest = empty
    ? ""
    : sha256Hex(
        JSON.stringify({
          approvers: sortedApprovers,
          policy,
          repoPins,
          // New fields enter the digest only when used, so a lane that never scopes is not bumped.
          ...(Object.keys(scopedApprovers).length ? { orgApprovers: scopedApprovers } : {}),
          ...(Object.keys(scopedPolicies).length ? { orgPolicies: scopedPolicies } : {}),
          ...(cosignKeys.length ? { cosignKeys } : {}),
        }),
      );
  return {
    approvers,
    orgApprovers,
    policy,
    orgPolicies,
    repoPins,
    repoPinsSet: Boolean(reposRaw),
    cosignKeys,
    digest,
  };
}
