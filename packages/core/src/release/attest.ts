// The release lane's own record of artifact digests: a SQLite file that only the release process
// opens, apart from the main database. A digest is attested the first time the lane sees bytes
// that match what was recorded, and from then on a different digest for the same (org, run,
// artifact) is refused, whatever the main database now says. A compromised main process can edit
// its own rows, but not this file.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ApprovalPolicyMap } from "../approvals/policy-setting";
import { BUSY_TIMEOUT_MS, enableWal } from "../db/sqlite-wal";
import {
  checkCosignSet,
  CosignConfigError,
  parseCosignKey,
  type CosignExpectation,
  type CosignKey,
} from "./cosign";
import { parseTarget } from "./publish/config";
import type { PublishTarget } from "./publish/types";

/** The reason a publish is refused when the lane's configuration moved after the approval. */
export const CONFIG_CHANGED_REASON = "release lane config changed since approval; re-approve";

/** How long an approval can be registered with the proxy: a publish job starts soon after, or not at all. */
export const APPROVAL_TTL_MS = 6 * 3_600_000;

/** An approver key as the lane pins it: the facts a signature is checked against. */
export type PinnedApprover = {
  id: string;
  kind: string;
  publicKey: string;
  alg: string;
  person: string;
  forgeLogin: string | null;
  credentialId: string | null;
  aaguid: string | null;
  attested: boolean;
};

/** The approval policy of an org as the lane holds it. */
export type PinnedPolicy = {
  environments: ApprovalPolicyMap;
  keyPolicy: { mode: "any" | "hardware"; presets: string[]; aaguids: string[] };
};

export type AttestCheck = { state: "new" } | { state: "same" } | { state: "mismatch"; why: string };

export class AttestationStore {
  readonly #db: Database;
  /** Co-signing keys the operator's variables pin, by `<org id>/<project id>` (env-pins.ts). Not stored. */
  #envCosign = new Map<string, CosignKey[]>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new Database(path, { create: true, strict: true });
    // Before the WAL switch, which takes a lock: wait for another connection instead of failing.
    this.#db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    enableWal(this.#db);
    // Keyed by the release identity, not by the run: a second run for the same tag does not get a
    // fresh first sight of its artifacts.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS attested_releases (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, repo TEXT NOT NULL, tag TEXT NOT NULL,
         name TEXT NOT NULL, sha256 TEXT NOT NULL, first_seen INTEGER NOT NULL,
         PRIMARY KEY (org_id, project_id, repo, tag, name))`,
    );
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS publish_targets (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, key TEXT NOT NULL,
         config TEXT NOT NULL, set_at INTEGER NOT NULL, PRIMARY KEY (org_id, project_id, key))`,
    );
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS publish_state (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, repo TEXT NOT NULL, tag TEXT NOT NULL,
         target TEXT NOT NULL, state TEXT NOT NULL, detail TEXT, updated INTEGER NOT NULL,
         PRIMARY KEY (org_id, project_id, repo, tag, target))`,
    );
    // Written by the lane when it signs: the only thing the release proxy trusts to hand out rules.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS approved_releases (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL, repo TEXT NOT NULL,
         tag TEXT NOT NULL, sha TEXT NOT NULL, artifacts TEXT NOT NULL, approved_at INTEGER NOT NULL,
         envelope TEXT, expires_at INTEGER, finalized_at INTEGER,
         PRIMARY KEY (org_id, project_id, run_id))`,
    );
    // A file made before approvals expired and could be finalized: add the columns. A row without
    // an expiry is treated as approved_at plus the default window.
    const cols = this.#db
      .query<{ name: string }, []>("PRAGMA table_info(approved_releases)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("expires_at"))
      this.#db.run("ALTER TABLE approved_releases ADD COLUMN expires_at INTEGER");
    if (!cols.includes("finalized_at"))
      this.#db.run("ALTER TABLE approved_releases ADD COLUMN finalized_at INTEGER");
    // The lane config version the approval was given under (#541); an older file has none, and
    // a row without one is read as version 0.
    if (!cols.includes("config_version"))
      this.#db.run("ALTER TABLE approved_releases ADD COLUMN config_version INTEGER");
    // One row: a counter that every change to the lane's configuration bumps (pin, targets, secrets).
    this.#db.run(
      "CREATE TABLE IF NOT EXISTS lane_config (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
    );
    this.#db.run("INSERT OR IGNORE INTO lane_config VALUES (1, 0)");
    // Co-signing keys (#544): public material only, set by the operator in this file. Neither a
    // pull request nor the main process can touch it, and the main process never reads it.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS cosign_keys (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL,
         config TEXT NOT NULL, set_at INTEGER NOT NULL, PRIMARY KEY (org_id, project_id, name))`,
    );
    // The co-signatures the lane verified for a run, kept so a later publish (finalize) attaches
    // exactly those. Written only after verification.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS verified_cosignatures (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL, name TEXT NOT NULL,
         output_name TEXT NOT NULL, key_id TEXT NOT NULL, signs TEXT NOT NULL,
         signature_b64 TEXT NOT NULL, verified_at INTEGER NOT NULL,
         PRIMARY KEY (org_id, project_id, run_id, name))`,
    );
    // A release the lane signed and holds as a draft until the pinned key's co-signatures arrive
    // (#544): what is still expected, and whether the wait is over. Lane-owned, like the rest.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS cosign_holds (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL,
         request_id TEXT NOT NULL, tag TEXT NOT NULL, expected TEXT NOT NULL,
         state TEXT NOT NULL, created_at INTEGER NOT NULL, done_at INTEGER,
         PRIMARY KEY (org_id, project_id, run_id))`,
    );
    // Whether npm waits for the co-signatures of a held release (#1042). Lane-owned: the lane reads
    // only this row at publish time, never a setting in the main database. No row means it waits.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS npm_cosign_wait (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, wait INTEGER NOT NULL,
         set_at INTEGER NOT NULL, PRIMARY KEY (org_id, project_id))`,
    );
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS pinned_repos (
         org_id TEXT NOT NULL, project_id TEXT NOT NULL, repo TEXT NOT NULL,
         pinned_at INTEGER NOT NULL, PRIMARY KEY (org_id, project_id))`,
    );
    // The lane's own approver trust (#352): who may approve a release, and under which policy. The
    // main database holds copies for display; only these rows decide, and only the config channel
    // (or the lane's own CLI) writes them.
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS pinned_approvers (
         org_id TEXT NOT NULL, id TEXT NOT NULL, facts TEXT NOT NULL,
         pinned_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (org_id, id))`,
    );
    this.#db.run(
      `CREATE TABLE IF NOT EXISTS pinned_approval_policy (
         org_id TEXT PRIMARY KEY, config TEXT NOT NULL, set_at INTEGER NOT NULL)`,
    );
  }

  /**
   * Records the hash of the operator's environment pins (TURNTABLE_RELEASE_APPROVERS and its
   * siblings) and bumps the config version when it is not the one the last boot saw, so an
   * approval given under other pins is renewed. True when it changed. Nothing set is the empty
   * digest, so a lane that never used them is not bumped.
   */
  syncEnvPinsDigest(digest: string): boolean {
    this.#db.run(
      "CREATE TABLE IF NOT EXISTS env_pins_state (id INTEGER PRIMARY KEY CHECK (id = 1), digest TEXT NOT NULL)",
    );
    const have = this.#db
      .query<{ digest: string }, []>("SELECT digest FROM env_pins_state WHERE id = 1")
      .get()?.digest;
    if ((have ?? "") === digest) return false;
    this.#db
      .query(
        "INSERT INTO env_pins_state (id, digest) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET digest = excluded.digest",
      )
      .run(digest);
    this.bumpConfigVersion();
    return true;
  }

  /** Pins (or replaces) an approver key of an org. Bumps the config version. */
  pinApprover(orgId: string, facts: PinnedApprover, now: number): void {
    this.#db
      .query(
        "INSERT INTO pinned_approvers (org_id, id, facts, pinned_at, revoked_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT (org_id, id) DO UPDATE SET facts = excluded.facts, pinned_at = excluded.pinned_at, revoked_at = NULL",
      )
      .run(orgId, facts.id, JSON.stringify(facts), now);
    this.bumpConfigVersion();
  }

  /** Revokes a pinned approver: it stops counting at once. False when it was not pinned. */
  revokeApprover(orgId: string, id: string, now: number): boolean {
    const hit =
      this.#db
        .query(
          "UPDATE pinned_approvers SET revoked_at = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL",
        )
        .run(now, orgId, id).changes > 0;
    if (hit) this.bumpConfigVersion();
    return hit;
  }

  pinnedApprover(orgId: string, id: string): (PinnedApprover & { revoked: boolean }) | undefined {
    const row = this.#db
      .query<{ facts: string; revoked_at: number | null }, [string, string]>(
        "SELECT facts, revoked_at FROM pinned_approvers WHERE org_id = ? AND id = ?",
      )
      .get(orgId, id);
    if (!row) return undefined;
    return { ...(JSON.parse(row.facts) as PinnedApprover), revoked: row.revoked_at !== null };
  }

  listPinnedApprovers(orgId: string): (PinnedApprover & { revoked: boolean })[] {
    return this.#db
      .query<{ facts: string; revoked_at: number | null }, [string]>(
        "SELECT facts, revoked_at FROM pinned_approvers WHERE org_id = ? ORDER BY id",
      )
      .all(orgId)
      .map((r) => ({ ...(JSON.parse(r.facts) as PinnedApprover), revoked: r.revoked_at !== null }));
  }

  /** Sets the org's approval policy as the lane holds it. Bumps the config version. */
  setPinnedPolicy(orgId: string, policy: PinnedPolicy, now: number): void {
    this.#db
      .query(
        "INSERT INTO pinned_approval_policy (org_id, config, set_at) VALUES (?, ?, ?) ON CONFLICT (org_id) DO UPDATE SET config = excluded.config, set_at = excluded.set_at",
      )
      .run(orgId, JSON.stringify(policy), now);
    this.bumpConfigVersion();
  }

  /** The lane's own policy for the org, or undefined (the built-in strict default then applies). */
  pinnedPolicy(orgId: string): PinnedPolicy | undefined {
    const row = this.#db
      .query<{ config: string }, [string]>(
        "SELECT config FROM pinned_approval_policy WHERE org_id = ?",
      )
      .get(orgId);
    return row ? (JSON.parse(row.config) as PinnedPolicy) : undefined;
  }

  /**
   * The project's publish declaration, set by the operator in this file. A pull request cannot
   * touch it, and neither can the main process.
   */
  setPublishTarget(
    orgId: string,
    projectId: string,
    key: string,
    target: PublishTarget,
    now: number,
  ): void {
    this.#db
      .query(
        "INSERT INTO publish_targets VALUES (?, ?, ?, ?, ?) ON CONFLICT (org_id, project_id, key) DO UPDATE SET config = excluded.config, set_at = excluded.set_at",
      )
      .run(orgId, projectId, key, JSON.stringify(target), now);
    this.bumpConfigVersion();
  }

  /** The lane's configuration version: it moves on every change, so an approval can name the one it was given under. */
  configVersion(): number {
    return (
      this.#db.query<{ version: number }, []>("SELECT version FROM lane_config WHERE id = 1").get()
        ?.version ?? 0
    );
  }

  /** Called by every writer of lane configuration; the vault's secret writes call it directly. */
  bumpConfigVersion(): number {
    this.#db.run("UPDATE lane_config SET version = version + 1 WHERE id = 1");
    return this.configVersion();
  }

  removePublishTarget(orgId: string, projectId: string, key: string): boolean {
    const gone =
      this.#db
        .query("DELETE FROM publish_targets WHERE org_id = ? AND project_id = ? AND key = ?")
        .run(orgId, projectId, key).changes > 0;
    if (gone) this.bumpConfigVersion();
    return gone;
  }

  /** The declared targets by key, validated again as they are read. A bad row is skipped, not trusted. */
  publishTargets(orgId: string, projectId: string): Record<string, PublishTarget> {
    const rows = this.#db
      .query<{ key: string; config: string }, [string, string]>(
        "SELECT key, config FROM publish_targets WHERE org_id = ? AND project_id = ? ORDER BY key",
      )
      .all(orgId, projectId);
    const out: Record<string, PublishTarget> = {};
    for (const r of rows) {
      try {
        out[r.key] = parseTarget(JSON.parse(r.config));
      } catch {
        // an unreadable declaration publishes nothing
      }
    }
    return out;
  }

  /** What happened to a target for a release: kept so a re-run resumes instead of repeating. */
  publishState(
    id: { orgId: string; projectId: string; repo: string; tag: string },
    target: string,
  ): { state: string; detail: string | null } | undefined {
    return (
      this.#db
        .query<{ state: string; detail: string | null }, [string, string, string, string, string]>(
          "SELECT state, detail FROM publish_state WHERE org_id = ? AND project_id = ? AND repo = ? AND tag = ? AND target = ?",
        )
        .get(id.orgId, id.projectId, id.repo.toLowerCase(), id.tag, target) ?? undefined
    );
  }

  setPublishState(
    id: { orgId: string; projectId: string; repo: string; tag: string },
    target: string,
    state: string,
    detail: string | null,
    now: number,
  ): void {
    this.#db
      .query(
        "INSERT INTO publish_state VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (org_id, project_id, repo, tag, target) DO UPDATE SET state = excluded.state, detail = excluded.detail, updated = excluded.updated",
      )
      .run(id.orgId, id.projectId, id.repo.toLowerCase(), id.tag, target, state, detail, now);
  }

  /**
   * Compares the digests of a release (a tag of the pinned repository) with what this lane
   * attested for it before. A tag already attested must come back with exactly the same set of
   * (name, digest) pairs: a different digest, an added artifact or a missing one is a mismatch.
   * Signing the same tag again with identical digests is fine.
   */
  checkRelease(
    id: { orgId: string; projectId: string; repo: string; tag: string },
    digests: Readonly<Record<string, string>>,
  ): AttestCheck {
    const rows = this.#db
      .query<{ name: string; sha256: string }, [string, string, string, string]>(
        "SELECT name, sha256 FROM attested_releases WHERE org_id = ? AND project_id = ? AND repo = ? AND tag = ?",
      )
      .all(id.orgId, id.projectId, id.repo.toLowerCase(), id.tag);
    if (rows.length === 0) return { state: "new" };
    const have = new Map(rows.map((r) => [r.name, r.sha256]));
    const names = Object.keys(digests);
    if (have.size !== names.length) {
      return { state: "mismatch", why: `${id.tag} was attested with a different set of artifacts` };
    }
    for (const n of names) {
      if (have.get(n) !== digests[n]) {
        return { state: "mismatch", why: `${n} differs from what was attested for ${id.tag}` };
      }
    }
    return { state: "same" };
  }

  /**
   * The lane signed this run's release: remembered in this file, for the release proxy. The
   * approval lasts `ttlMs`; after that, or once the release is finalized, the proxy hands out no
   * rules for it.
   *
   * Order matters: `approved_at` is set once, at the first approval of the run, and never moved
   * (its row id breaks ties), because "newest approved release" is read from it. Signing a run
   * again therefore cannot make an older release the newest and roll a mutable tag back. Signing
   * again refreshes only the window, and only for an unfinalized run that no newer approval has
   * replaced; for any other run it changes nothing. Returns whether the approval is open for
   * registration after the call.
   */
  approveRelease(
    id: { orgId: string; projectId: string; runId: string },
    r: {
      repo: string;
      tag: string;
      sha: string;
      artifacts: readonly string[];
      /** The signed provenance, as JSON text, kept so a later publish attaches the lane's own. */
      envelope?: string;
      /** The config version the approval was judged under; default: the version now. */
      configVersion?: number;
    },
    now: number,
    ttlMs: number = APPROVAL_TTL_MS,
  ): boolean {
    const existing = this.approvedRelease(id);
    if (existing) {
      if (existing.finalizedAt !== undefined || !this.isNewestApproved(id)) return false;
      // A fresh approval is given under the configuration as it stands now.
      this.#db
        .query(
          "UPDATE approved_releases SET expires_at = ?, config_version = ? WHERE org_id = ? AND project_id = ? AND run_id = ?",
        )
        .run(
          now + ttlMs,
          r.configVersion ?? this.configVersion(),
          id.orgId,
          id.projectId,
          id.runId,
        );
      return true;
    }
    this.#db
      .query(
        `INSERT INTO approved_releases
           (org_id, project_id, run_id, repo, tag, sha, artifacts, approved_at, envelope, expires_at, finalized_at, config_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id.orgId,
        id.projectId,
        id.runId,
        r.repo.toLowerCase(),
        r.tag,
        r.sha,
        JSON.stringify(r.artifacts),
        now,
        r.envelope ?? null,
        now + ttlMs,
        r.configVersion ?? this.configVersion(),
      );
    return true;
  }

  /** The release is done (every target published): it can no longer be registered with the proxy. */
  markFinalized(id: { orgId: string; projectId: string; runId: string }, now: number): void {
    this.#db
      .query(
        "UPDATE approved_releases SET finalized_at = COALESCE(finalized_at, ?) WHERE org_id = ? AND project_id = ? AND run_id = ?",
      )
      .run(now, id.orgId, id.projectId, id.runId);
  }

  /**
   * True when no other approved release of the project was approved after this one: only the
   * newest may move a mutable name (an image's `latest`) forward.
   */
  isNewestApproved(id: { orgId: string; projectId: string; runId: string }): boolean {
    const mine = this.#db
      .query<{ approved_at: number; rowid: number }, [string, string, string]>(
        "SELECT approved_at, rowid FROM approved_releases WHERE org_id = ? AND project_id = ? AND run_id = ?",
      )
      .get(id.orgId, id.projectId, id.runId);
    if (!mine) return false;
    const newer = this.#db
      .query<{ n: number }, [string, string, string, number, number, number]>(
        `SELECT count(*) AS n FROM approved_releases
         WHERE org_id = ? AND project_id = ? AND run_id != ?
           AND (approved_at > ? OR (approved_at = ? AND rowid > ?))`,
      )
      .get(id.orgId, id.projectId, id.runId, mine.approved_at, mine.approved_at, mine.rowid);
    return (newer?.n ?? 0) === 0;
  }

  approvedRelease(id: { orgId: string; projectId: string; runId: string }):
    | {
        repo: string;
        tag: string;
        sha: string;
        artifacts: string[];
        envelope: string | undefined;
        approvedAt: number;
        expiresAt: number;
        finalizedAt: number | undefined;
        /** The lane config version the approval was given under. */
        configVersion: number;
      }
    | undefined {
    const row = this.#db
      .query<
        {
          repo: string;
          tag: string;
          sha: string;
          artifacts: string;
          envelope: string | null;
          approved_at: number;
          expires_at: number | null;
          finalized_at: number | null;
          config_version: number | null;
        },
        [string, string, string]
      >(
        "SELECT repo, tag, sha, artifacts, envelope, approved_at, expires_at, finalized_at, config_version FROM approved_releases WHERE org_id = ? AND project_id = ? AND run_id = ?",
      )
      .get(id.orgId, id.projectId, id.runId);
    return row
      ? {
          repo: row.repo,
          tag: row.tag,
          sha: row.sha,
          artifacts: JSON.parse(row.artifacts) as string[],
          envelope: row.envelope ?? undefined,
          approvedAt: row.approved_at,
          expiresAt: row.expires_at ?? row.approved_at + APPROVAL_TTL_MS,
          finalizedAt: row.finalized_at ?? undefined,
          configVersion: row.config_version ?? 0,
        }
      : undefined;
  }

  /** The digests attested for a release, by artifact name. */
  attestedDigests(id: {
    orgId: string;
    projectId: string;
    repo: string;
    tag: string;
  }): Record<string, string> {
    const rows = this.#db
      .query<{ name: string; sha256: string }, [string, string, string, string]>(
        "SELECT name, sha256 FROM attested_releases WHERE org_id = ? AND project_id = ? AND repo = ? AND tag = ?",
      )
      .all(id.orgId, id.projectId, id.repo.toLowerCase(), id.tag);
    return Object.fromEntries(rows.map((r) => [r.name, r.sha256]));
  }

  /** Records the digests of a release the first time; never overwrites. */
  attestRelease(
    id: { orgId: string; projectId: string; repo: string; tag: string },
    digests: Readonly<Record<string, string>>,
    now: number,
  ): void {
    for (const [name, sha] of Object.entries(digests)) {
      this.#db
        .query("INSERT OR IGNORE INTO attested_releases VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id.orgId, id.projectId, id.repo.toLowerCase(), id.tag, name, sha, now);
    }
  }

  /**
   * Which repository a project releases from, set by the operator in the lane's own file. The
   * lane asks the forge about THIS repository, never about whichever one a run row names.
   */
  pinRepo(orgId: string, projectId: string, repo: string, now: number): void {
    this.#db
      .query(
        "INSERT INTO pinned_repos VALUES (?, ?, ?, ?) ON CONFLICT (org_id, project_id) DO UPDATE SET repo = excluded.repo, pinned_at = excluded.pinned_at",
      )
      .run(orgId, projectId, repo.toLowerCase(), now);
    this.bumpConfigVersion();
  }

  pinnedRepo(orgId: string, projectId: string): string | undefined {
    return this.#db
      .query<{ repo: string }, [string, string]>(
        "SELECT repo FROM pinned_repos WHERE org_id = ? AND project_id = ?",
      )
      .get(orgId, projectId)?.repo;
  }

  /**
   * True when the release's approval was given under an older lane configuration than the one in
   * force: nothing is published or registered for it until it is approved again.
   */
  configChangedSince(id: { orgId: string; projectId: string; runId: string }): boolean {
    const a = this.approvedRelease(id);
    return a !== undefined && a.configVersion !== this.configVersion();
  }

  /**
   * True when npm waits for the co-signatures of a held release (the default). Only an explicit
   * stored `false` turns it off; a row that cannot be read keeps the safe value.
   */
  npmWaitsForCosign(orgId: string, projectId: string): boolean {
    const row = this.#db
      .query<{ wait: number }, [string, string]>(
        "SELECT wait FROM npm_cosign_wait WHERE org_id = ? AND project_id = ?",
      )
      .get(orgId, projectId);
    return row === null || row.wait !== 0;
  }

  /** Sets whether npm waits. Bumps the config version, so an earlier approval must be given again. */
  setNpmWaitsForCosign(orgId: string, projectId: string, wait: boolean, now: number): void {
    this.#db
      .query(
        "INSERT INTO npm_cosign_wait VALUES (?, ?, ?, ?) ON CONFLICT (org_id, project_id) DO UPDATE SET wait = excluded.wait, set_at = excluded.set_at",
      )
      .run(orgId, projectId, wait ? 1 : 0, now);
    this.bumpConfigVersion();
  }

  /** Sets the co-signing keys the environment pins. They win over a stored key of the same name. */
  setEnvCosignKeys(keys: ReadonlyMap<string, CosignKey[]>): void {
    this.#envCosign = new Map(keys);
  }

  /** True when the environment pins a co-signing key of this name for the project. */
  isEnvCosignKey(orgId: string, projectId: string, name: string): boolean {
    return (this.#envCosign.get(`${orgId}/${projectId}`) ?? []).some((k) => k.name === name);
  }

  /** Sets (or replaces) one co-signing key. Validated here; a set that repeats a name, signed file or output name is refused. */
  setCosignKey(orgId: string, projectId: string, raw: unknown, now: number): CosignKey {
    const key = parseCosignKey(raw);
    checkCosignSet([...this.cosignKeys(orgId, projectId).filter((k) => k.name !== key.name), key]);
    if (this.isEnvCosignKey(orgId, projectId, key.name))
      throw new CosignConfigError(
        "that co-signing key is pinned by the release service's variables",
      );
    this.#db
      .query(
        "INSERT INTO cosign_keys VALUES (?, ?, ?, ?, ?) ON CONFLICT (org_id, project_id, name) DO UPDATE SET config = excluded.config, set_at = excluded.set_at",
      )
      .run(orgId, projectId, key.name, JSON.stringify(key), now);
    // A change of the co-signing requirement is a change of the lane's configuration: an approval
    // given before it must be given again (#544).
    this.bumpConfigVersion();
    return key;
  }

  removeCosignKey(orgId: string, projectId: string, name: string): boolean {
    if (this.isEnvCosignKey(orgId, projectId, name))
      throw new CosignConfigError(
        "that co-signing key is pinned by the release service's variables",
      );
    const gone =
      this.#db
        .query("DELETE FROM cosign_keys WHERE org_id = ? AND project_id = ? AND name = ?")
        .run(orgId, projectId, name).changes > 0;
    if (gone) this.bumpConfigVersion();
    return gone;
  }

  /**
   * The configured co-signing keys, validated again as read. An unreadable row throws: a release
   * that needs a co-signature must never go through because its requirement could not be read.
   */
  cosignKeys(orgId: string, projectId: string): CosignKey[] {
    const env = this.#envCosign.get(`${orgId}/${projectId}`) ?? [];
    const names = new Set(env.map((k) => k.name));
    const filed = this.#db
      .query<{ config: string }, [string, string]>(
        "SELECT config FROM cosign_keys WHERE org_id = ? AND project_id = ? ORDER BY name",
      )
      .all(orgId, projectId)
      .map((r) => parseCosignKey(JSON.parse(r.config)))
      .filter((k) => !names.has(k.name));
    return [...filed, ...env].sort((a, b) => a.name.localeCompare(b.name));
  }

  saveVerifiedCosignatures(
    id: { orgId: string; projectId: string; runId: string },
    rows: readonly {
      name: string;
      outputName: string;
      keyId: string;
      signs: string;
      signature: Uint8Array;
    }[],
    now: number,
  ): void {
    this.#db
      .query("DELETE FROM verified_cosignatures WHERE org_id = ? AND project_id = ? AND run_id = ?")
      .run(id.orgId, id.projectId, id.runId);
    for (const r of rows) {
      this.#db
        .query("INSERT INTO verified_cosignatures VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(
          id.orgId,
          id.projectId,
          id.runId,
          r.name,
          r.outputName,
          r.keyId,
          r.signs,
          Buffer.from(r.signature).toString("base64"),
          now,
        );
    }
  }

  verifiedCosignatures(id: { orgId: string; projectId: string; runId: string }): {
    name: string;
    outputName: string;
    keyId: string;
    signs: string;
    signature: Uint8Array;
  }[] {
    return this.#db
      .query<
        { name: string; output_name: string; key_id: string; signs: string; signature_b64: string },
        [string, string, string]
      >(
        "SELECT name, output_name, key_id, signs, signature_b64 FROM verified_cosignatures WHERE org_id = ? AND project_id = ? AND run_id = ? ORDER BY name",
      )
      .all(id.orgId, id.projectId, id.runId)
      .map((r) => ({
        name: r.name,
        outputName: r.output_name,
        keyId: r.key_id,
        signs: r.signs,
        signature: new Uint8Array(Buffer.from(r.signature_b64, "base64")),
      }));
  }

  /** Records that the signed release of a run waits for these co-signatures. */
  openCosignHold(
    id: { orgId: string; projectId: string; runId: string },
    h: { requestId: string; tag: string; expected: readonly CosignExpectation[] },
    now: number,
  ): void {
    this.#db
      .query(
        `INSERT INTO cosign_holds VALUES (?, ?, ?, ?, ?, ?, 'open', ?, NULL)
         ON CONFLICT (org_id, project_id, run_id) DO UPDATE SET
           request_id = excluded.request_id, tag = excluded.tag, expected = excluded.expected,
           state = 'open', created_at = excluded.created_at, done_at = NULL`,
      )
      .run(id.orgId, id.projectId, id.runId, h.requestId, h.tag, JSON.stringify(h.expected), now);
  }

  /** The run's hold, open or done. */
  cosignHold(id: {
    orgId: string;
    projectId: string;
    runId: string;
  }): { requestId: string; tag: string; expected: CosignExpectation[]; open: boolean } | undefined {
    const row = this.#db
      .query<
        { request_id: string; tag: string; expected: string; state: string },
        [string, string, string]
      >(
        "SELECT request_id, tag, expected, state FROM cosign_holds WHERE org_id = ? AND project_id = ? AND run_id = ?",
      )
      .get(id.orgId, id.projectId, id.runId);
    return row
      ? {
          requestId: row.request_id,
          tag: row.tag,
          expected: JSON.parse(row.expected) as CosignExpectation[],
          open: row.state === "open",
        }
      : undefined;
  }

  /** The co-signatures were verified, bound and published: the wait is over. */
  completeCosignHold(id: { orgId: string; projectId: string; runId: string }, now: number): void {
    this.#db
      .query(
        "UPDATE cosign_holds SET state = 'done', done_at = ? WHERE org_id = ? AND project_id = ? AND run_id = ?",
      )
      .run(now, id.orgId, id.projectId, id.runId);
  }

  /** Replaces the kept provenance with the statement signed after co-signing (it lists the signatures). */
  replaceEnvelope(id: { orgId: string; projectId: string; runId: string }, envelope: string): void {
    this.#db
      .query(
        "UPDATE approved_releases SET envelope = ? WHERE org_id = ? AND project_id = ? AND run_id = ?",
      )
      .run(envelope, id.orgId, id.projectId, id.runId);
  }

  close(): void {
    this.#db.close();
  }
}
