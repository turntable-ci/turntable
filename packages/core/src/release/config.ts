// The release lane's configuration, in one place (#541): which repository a project releases
// from, where its signed bytes go, and the lane secrets those targets use. The `turntable release`
// CLI and the lane's config channel both call this, so the two cannot disagree about what is valid.
// Everything it writes lives in the lane's own file (and, for a secret, its own vault view); the
// main database is only read, to refuse a destination no target uses.
import { createHash } from "node:crypto";
import type { Db } from "../db";
import { vaultCandidates } from "../db/repos";
import type { SecretVault } from "../secrets/vault";
import { VaultInputError } from "../secrets/vault";
import { z } from "zod";
import { approvalPolicyMap } from "../approvals/policy-setting";
import { normalizeAaguid, PRESET_NAMES } from "../approvals/key-policy";
import type { AttestationStore, PinnedApprover, PinnedPolicy } from "./attest";
import { CosignConfigError, cosignFingerprint, cosignKeyId, type CosignKey } from "./cosign";
import { initReleaseKey, readReleaseKey, ReleaseKeyError, type ReleaseKeyInfo } from "./init-key";
import type { FileKeyVault } from "./key-vault";
import { parseTarget, PublishConfigError, TARGET_KEY } from "./publish/config";
import type { PublishTarget } from "./publish/types";
import type { EnvSecrets } from "./env-secrets";

const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** A refusal that says what is wrong with the input: shown to the caller, never echoing a secret. */
export class LaneConfigError extends Error {}

/** The fields of a publish target as the CLI flags and the op input name them. */
export type TargetFields = {
  kind?: string | undefined;
  mode?: string | undefined;
  package?: string | undefined;
  artifact?: string | undefined;
  secret?: string | undefined;
  tag?: string | undefined;
  access?: string | undefined;
  assets?: readonly string[] | undefined;
  /** github-release: artifacts whose every file is attached. */
  asset_artifacts?: readonly string[] | undefined;
  /** A name, or `none` for no provenance asset. */
  provenance_asset?: string | undefined;
  accept_long_lived_token?: boolean | undefined;
  registry?: string | undefined;
  repository?: string | undefined;
  manifest?: string | undefined;
  tags?: readonly string[] | undefined;
  username?: string | undefined;
  realm_host?: string | undefined;
};

export function validateRepo(repo: string): string {
  if (!REPO.test(repo)) throw new LaneConfigError("repo must be owner/name");
  return repo;
}

export function validateTargetKey(key: string | undefined): string {
  if (!key || !TARGET_KEY.test(key)) {
    throw new LaneConfigError("key must be a short lower-case name (letters, digits, dashes)");
  }
  return key;
}

/** Builds and validates a target from flat fields. Throws LaneConfigError on anything off. */
export function buildTarget(f: TargetFields): PublishTarget {
  const mode = f.mode ? { mode: f.mode } : {};
  const raw =
    f.kind === "npm"
      ? {
          kind: "npm",
          ...mode,
          package: f.package,
          artifact: f.artifact,
          secret: f.secret,
          ...(f.tag ? { tag: f.tag } : {}),
          ...(f.access ? { access: f.access } : {}),
        }
      : f.kind === "github-release"
        ? {
            kind: "github-release",
            ...mode,
            assets: [...(f.assets ?? [])],
            assetArtifacts: [...(f.asset_artifacts ?? [])],
            ...(f.provenance_asset !== undefined
              ? { provenanceAsset: f.provenance_asset === "none" ? null : f.provenance_asset }
              : {}),
          }
        : f.kind === "oci-image"
          ? {
              kind: "oci-image",
              mode: f.mode ?? "compat",
              registry: f.registry,
              repository: f.repository,
              manifest: f.manifest,
              tags: [...(f.tags ?? [])],
              username: f.username,
              ...(f.realm_host !== undefined ? { realmHost: f.realm_host } : {}),
              secret: f.secret,
            }
          : undefined;
  if (!raw) throw new LaneConfigError("kind must be npm, github-release or oci-image");
  if (raw.kind === "npm" && !f.accept_long_lived_token) {
    throw new LaneConfigError(
      "publishing to npm uses a long-lived registry token (a granular, package-scoped, publish-only one); pass accept_long_lived_token (--accept-long-lived-token) to say you accept that",
    );
  }
  try {
    return parseTarget(raw);
  } catch (e) {
    if (e instanceof PublishConfigError) throw new LaneConfigError(e.message);
    throw e;
  }
}

/** The hosts a lane secret may be sent to, for the targets that name it. */
export function destinationsFor(
  targets: Record<string, PublishTarget>,
  name: string,
  npmRegistry: string,
): string[] {
  const hosts = new Set<string>();
  for (const t of Object.values(targets)) {
    if (t.kind === "npm" && t.secret === name) hosts.add(new URL(npmRegistry).hostname);
    if (t.kind === "oci-image" && t.secret === name) hosts.add(t.registry);
  }
  return [...hosts];
}

export type TargetView = {
  key: string;
  kind: string;
  mode: string;
  /** True when the vault holds a usable lane secret for the target (or the lane has its GitHub write token). */
  has_credential: boolean;
  /** The declaration, with the vault secret's name as `vault_name`. Never a value. */
  settings: Record<string, unknown>;
};

/** A co-signing key as the lane reports it: fingerprints and what it signs, never key material. */
export type CosignKeyView = {
  name: string;
  /** First 16 hex of sha256 over the SPKI DER: the id a client pins. */
  key_id: string;
  /** The full sha256 over the SPKI DER. */
  spki_sha256: string;
  signs: string;
  output_name: string;
  format: string;
  manifest: boolean;
};

const cosignView = (k: CosignKey): CosignKeyView => ({
  name: k.name,
  key_id: cosignKeyId(k.public_key_pem),
  spki_sha256: cosignFingerprint(k.public_key_pem),
  signs: k.signs,
  output_name: k.output_name,
  format: k.format,
  manifest: k.manifest !== undefined,
});

const short = z.string().min(1).max(512);
const pinnedApproverSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  kind: z.enum(["webauthn", "ed25519"]),
  publicKey: z.string().min(1).max(4096),
  alg: z.enum(["ES256", "EdDSA"]),
  person: short,
  forgeLogin: short.nullable(),
  credentialId: z.string().max(8192).nullable(),
  aaguid: z.string().max(64).nullable(),
  attested: z.boolean(),
});
const pinnedPolicySchema = z.strictObject({
  environments: approvalPolicyMap,
  keyPolicy: z.strictObject({
    mode: z.enum(["any", "hardware"]),
    presets: z.array(z.string().max(64)).max(32),
    aaguids: z.array(z.string().max(64)).max(256),
  }),
});

/** What a pinned approver shows: the key's fingerprint, never more than the lane needs to name it. */
export type ApproverView = {
  id: string;
  person: string;
  forge_login: string | null;
  kind: string;
  public_key_sha256: string;
  revoked: boolean;
  /** `env`: set by TURNTABLE_RELEASE_APPROVERS on this service; `file`: pinned with the lane CLI. */
  source: "env" | "file";
};
const approverView = (
  a: PinnedApprover & { revoked: boolean },
  source: "env" | "file" = "file",
): ApproverView => ({
  id: a.id,
  person: a.person,
  forge_login: a.forgeLogin,
  kind: a.kind,
  public_key_sha256: createHash("sha256").update(a.publicKey, "utf8").digest("hex"),
  revoked: a.revoked,
  source,
});

/**
 * What the operator confirms when pinning a key copied from the main database, besides its
 * fingerprint: the facts that decide who an approval counts as. A row main rewrote after
 * enrolment (the forge login, the hardware flag, the AAGUID) is refused, not copied.
 */
export function assertPinFacts(
  row: { forgeLogin: string | null; attested: boolean; aaguid: string | null },
  confirm: { forgeLogin: string; attested: boolean; aaguid?: string | undefined },
): void {
  if ((row.forgeLogin ?? "").toLowerCase() !== confirm.forgeLogin.trim().toLowerCase())
    throw new LaneConfigError("the key's forge login is not the one you confirmed");
  if (row.attested !== confirm.attested)
    throw new LaneConfigError("the key's hardware attestation is not what you confirmed");
  const want = confirm.aaguid === undefined ? null : normalizeAaguid(confirm.aaguid);
  const have = row.aaguid === null ? null : normalizeAaguid(row.aaguid);
  if (have !== want) throw new LaneConfigError("the key's AAGUID is not the one you confirmed");
}

export type LaneConfigSnapshot = {
  config_version: number;
  pinned_repo: string | null;
  targets: TargetView[];
};

export interface LaneConfigOptions {
  attest: AttestationStore;
  /** The lane's own vault view, and the database it reads. Absent: lane secrets cannot be set. */
  vault?: SecretVault | undefined;
  db?: Db | undefined;
  /** Whether the lane holds its GitHub publish token (for a github-release target). */
  githubCredential?: boolean | undefined;
  npmRegistry?: string | undefined;
  /**
   * The lane's signing keys, sealed under the release master key. Absent: the release master key
   * is not configured here, and creating or reading a key is refused.
   */
  keys?: FileKeyVault | undefined;
  /** The approver keys this service's own variables pin (env-pins.ts): listed, and revocable (deny only). */
  envApprovers?: ((orgId: string) => readonly PinnedApprover[]) | undefined;
  /** TURNTABLE_RELEASE_REPO_PINS is set: it is the only source of repository pins, the channel adds none. */
  repoPinsFromEnv?: boolean | undefined;
  /** Lane secrets the environment holds (env-secrets.ts): they win, and the channel cannot set them. */
  envSecrets?: EnvSecrets | undefined;
  now?: () => number;
}

export class LaneConfig {
  readonly #o: LaneConfigOptions;

  constructor(o: LaneConfigOptions) {
    this.#o = o;
  }

  get version(): number {
    return this.#o.attest.configVersion();
  }

  /** A project's signing settings changed (in the main database): earlier approvals must be renewed. */
  bumpVersion(): number {
    return this.#o.attest.bumpConfigVersion();
  }

  /** True when TURNTABLE_RELEASE_REPO_PINS is set: the channel then adds no repository pin. */
  get repoPinsFromEnv(): boolean {
    return this.#o.repoPinsFromEnv === true;
  }

  pinRepo(orgId: string, projectId: string, repo: string): string {
    validateRepo(repo);
    this.#o.attest.pinRepo(orgId, projectId, repo, (this.#o.now ?? Date.now)());
    return repo.toLowerCase();
  }

  pinnedRepo(orgId: string, projectId: string): string | undefined {
    return this.#o.attest.pinnedRepo(orgId, projectId);
  }

  setTarget(orgId: string, projectId: string, key: string, fields: TargetFields): PublishTarget {
    validateTargetKey(key);
    const target = buildTarget(fields);
    this.#o.attest.setPublishTarget(orgId, projectId, key, target, (this.#o.now ?? Date.now)());
    return target;
  }

  removeTarget(orgId: string, projectId: string, key: string): boolean {
    validateTargetKey(key);
    return this.#o.attest.removePublishTarget(orgId, projectId, key);
  }

  /**
   * Pins an approver key in the lane: the only keys a release approval is checked against. The
   * caller says which key (by the hash of its public key) it means to pin, so a row the main
   * service changed in between is refused. Bumps the config version.
   */
  pinApprover(orgId: string, raw: unknown, expectSha256?: string): ApproverView {
    const p = pinnedApproverSchema.safeParse(raw);
    if (!p.success) throw new LaneConfigError("not a valid approver key");
    const a = p.data as PinnedApprover;
    if (a.kind === "webauthn" && !a.credentialId)
      throw new LaneConfigError("a webauthn approver needs its credential id");
    if (a.aaguid !== null && normalizeAaguid(a.aaguid) === null)
      throw new LaneConfigError("aaguid is not a UUID");
    const view = approverView({ ...a, revoked: false });
    if (expectSha256 !== undefined && view.public_key_sha256 !== expectSha256.toLowerCase())
      throw new LaneConfigError("the key's fingerprint is not the one you confirmed");
    this.#o.attest.pinApprover(orgId, a, (this.#o.now ?? Date.now)());
    return view;
  }

  /**
   * Revokes a pinned approver, a key pinned by this service's variables included: a revoke only
   * denies, so it is safe on the channel. A revoked variable key stays revoked until the operator
   * removes it from the variable and pins it again with the CLI.
   */
  revokeApprover(orgId: string, id: string): boolean {
    const now = (this.#o.now ?? Date.now)();
    const env = this.#o.envApprovers?.(orgId).find((a) => a.id === id);
    if (env && this.#o.attest.pinnedApprover(orgId, id) === undefined) {
      // A tombstone: the key's facts with the revoke set, which the trust check reads as revoked.
      this.#o.attest.pinApprover(orgId, env, now);
    }
    return this.#o.attest.revokeApprover(orgId, id, now);
  }

  listApprovers(orgId: string): ApproverView[] {
    const filed = this.#o.attest.listPinnedApprovers(orgId);
    const envApprovers = this.#o.envApprovers?.(orgId) ?? [];
    const envIds = new Set(envApprovers.map((a) => a.id));
    const filedById = new Map(filed.map((a) => [a.id, a]));
    return [
      ...filed.filter((a) => !envIds.has(a.id)).map((a) => approverView(a)),
      ...envApprovers.map((a) =>
        approverView({ ...a, revoked: filedById.get(a.id)?.revoked === true }, "env"),
      ),
    ].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Sets the approval policy the lane holds for the org. Bumps the config version. */
  setApprovalPolicy(orgId: string, raw: unknown): PinnedPolicy {
    const p = pinnedPolicySchema.safeParse(raw);
    if (!p.success) throw new LaneConfigError("not a valid approval policy");
    for (const name of p.data.keyPolicy.presets)
      if (!PRESET_NAMES.includes(name)) throw new LaneConfigError(`unknown preset ${name}`);
    if (p.data.keyPolicy.aaguids.some((a) => normalizeAaguid(a) === null))
      throw new LaneConfigError("an aaguid is not a UUID");
    this.#o.attest.setPinnedPolicy(orgId, p.data, (this.#o.now ?? Date.now)());
    return p.data;
  }

  approvalPolicy(orgId: string): PinnedPolicy | null {
    return this.#o.attest.pinnedPolicy(orgId) ?? null;
  }

  /** Whether npm waits for the co-signatures of a held release (default true). */
  npmWaitsForCosign(orgId: string, projectId: string): boolean {
    return this.#o.attest.npmWaitsForCosign(orgId, projectId);
  }

  /** Sets whether npm waits for them. Bumps the config version. */
  setNpmWaitsForCosign(orgId: string, projectId: string, wait: boolean): boolean {
    this.#o.attest.setNpmWaitsForCosign(orgId, projectId, wait, (this.#o.now ?? Date.now)());
    return wait;
  }

  /** Sets (or replaces) a co-signing key of a project. Bumps the config version. */
  setCosignKey(orgId: string, projectId: string, raw: unknown): CosignKeyView {
    try {
      return cosignView(
        this.#o.attest.setCosignKey(orgId, projectId, raw, (this.#o.now ?? Date.now)()),
      );
    } catch (e) {
      if (e instanceof CosignConfigError) throw new LaneConfigError(e.message);
      throw e;
    }
  }

  removeCosignKey(orgId: string, projectId: string, name: string): boolean {
    try {
      return this.#o.attest.removeCosignKey(orgId, projectId, name);
    } catch (e) {
      if (e instanceof CosignConfigError) throw new LaneConfigError(e.message);
      throw e;
    }
  }

  listCosignKeys(orgId: string, projectId: string): CosignKeyView[] {
    try {
      return this.#o.attest.cosignKeys(orgId, projectId).map(cosignView);
    } catch (e) {
      if (e instanceof CosignConfigError) throw new LaneConfigError(e.message);
      throw e;
    }
  }

  async snapshot(orgId: string, projectId: string): Promise<LaneConfigSnapshot> {
    const targets: TargetView[] = [];
    for (const [key, t] of Object.entries(this.#o.attest.publishTargets(orgId, projectId))) {
      const { secret, ...rest } = t as PublishTarget & { secret?: string };
      targets.push({
        key,
        kind: t.kind,
        mode: t.mode,
        has_credential:
          secret === undefined
            ? this.#o.githubCredential === true
            : await this.#hasSecret(orgId, projectId, secret),
        settings: { ...rest, ...(secret === undefined ? {} : { vault_name: secret }) },
      });
    }
    return {
      config_version: this.version,
      pinned_repo: this.#o.attest.pinnedRepo(orgId, projectId) ?? null,
      targets,
    };
  }

  /**
   * Creates the org's signing key `name`, inside the lane: the private half is sealed under the
   * release master key and never leaves. Refuses a name already taken and an unset master key.
   * Returns the public half only.
   */
  async initKey(orgId: string, name: string): Promise<ReleaseKeyInfo> {
    const keys = this.#needKeys();
    try {
      return await initReleaseKey({ vault: keys, orgId, name, refuseExisting: true });
    } catch (e) {
      if (e instanceof ReleaseKeyError) throw new LaneConfigError(e.message);
      throw e;
    }
  }

  /** The public half of the org's signing key `name`. */
  async publicKey(orgId: string, name: string): Promise<ReleaseKeyInfo> {
    const keys = this.#needKeys();
    try {
      const k = await readReleaseKey({ vault: keys, orgId, name });
      if (!k) throw new LaneConfigError("no such release key");
      return k;
    } catch (e) {
      if (e instanceof ReleaseKeyError) throw new LaneConfigError(e.message);
      throw e;
    }
  }

  #needKeys(): FileKeyVault {
    if (!this.#o.keys) {
      throw new LaneConfigError(
        "the release master key is not configured on this lane, so it holds no signing keys",
      );
    }
    return this.#o.keys;
  }

  async #hasSecret(orgId: string, projectId: string, name: string): Promise<boolean> {
    if (this.#o.envSecrets?.has(orgId, projectId, name)) return true;
    if (!this.#o.db) return false;
    const rows = await vaultCandidates(this.#o.db, orgId, name);
    return rows.some(
      (r) =>
        (r.projectId === null || r.projectId === projectId) &&
        r.environment === null &&
        (JSON.parse(r.trustClasses) as string[]).includes("release"),
    );
  }

  /**
   * Stores a lane secret (a publish credential) in the lane's vault, for the hosts the project's
   * targets that name it send to. Release class only. The value is sealed under the release key
   * and never returned; a change bumps the config version like any other.
   */
  async setSecret(
    orgId: string,
    projectId: string,
    name: string,
    value: string,
    actor: string,
  ): Promise<{ created: boolean }> {
    const vault = this.#o.vault;
    if (!vault) throw new LaneConfigError("this lane has no vault");
    if (this.#o.envSecrets?.has(orgId, projectId, name)) {
      throw new LaneConfigError(
        "that secret comes from the release service's own variables: change it there",
      );
    }
    const destinations = destinationsFor(
      this.#o.attest.publishTargets(orgId, projectId),
      name,
      this.#o.npmRegistry ?? "https://registry.npmjs.org",
    );
    if (destinations.length === 0) {
      throw new LaneConfigError(
        "no publish target of this project uses that secret name: declare the target first",
      );
    }
    try {
      const r = await vault.set(orgId, actor, { name, projectId }, value, {
        trustClasses: ["release"],
        destinations,
      });
      this.#o.attest.bumpConfigVersion();
      return { created: r.created };
    } catch (e) {
      // A vault refusal names what is wrong with the input and never echoes the value.
      if (e instanceof VaultInputError) throw new LaneConfigError(e.message);
      throw e;
    }
  }
}
