import { assertTryRunVisible } from "../try-visibility";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  approvalWarnings,
  assertFirstApproverAllowed,
  bootstrapFirstPasskey,
  applyEnrolmentApproval,
  applyEnvironmentApproval,
  applyReleaseApproval,
  applyKeyPolicyApproval,
  applyApprovalPolicySignature,
  buildApprovalPolicyStatement,
  buildKeyPolicyStatement,
  enrolmentQuorum,
  liveEnvironmentRecords,
} from "../../approvals/apply";
import {
  challengeOf,
  CHALLENGE_TTL_MS,
  canonicalStatement,
  ENROL_STATEMENT_TYPE,
  ENV_STATEMENT_TYPE,
  RELEASE_STATEMENT_TYPE,
  releaseStatementSchema,
  enrolStatementSchema,
  policyStatementSchema,
  approvalPolicyStatementSchema,
  policyDigest,
  envStatementSchema,
  keyFingerprint,
  MAX_STATEMENT_TTL_MS,
  statementHash,
} from "../../approvals/statement";
import { approverIdentity, normalizeLogin, notCountingReason } from "../../approvals/identity";
import { KeyPolicyError, keyPolicyViolation } from "../../approvals/key-policy";
import { parseEd25519PublicKey } from "../../approvals/keys";
import { resolveGithubUserId } from "../../approvals/github-id";
import { dbKeyStore } from "../../approvals/store";
import { signatureSchema, verifySignature, VerifyError } from "../../approvals/verify";
import { verifyRegistration, WebAuthnError } from "../../approvals/webauthn";
import {
  ApprovalConflict,
  appendEvent,
  consumeChallenge,
  countOpenChallenges,
  purgeExpiredChallenges,
  recordIdentities,
  getApprover,
  getIdentityByUserId,
  getEnrolment,
  approvalDefaultMode,
  getEnvPolicy,
  getKeyPolicy,
  getOrgById,
  getSessionSignedInAt,
  getProject,
  getProjectSigning,
  isReleaseEnvironment,
  getRun,
  insertChallenge,
  insertEnrolment,
  listApprovers,
  listAuditByOp,
  listEnrolmentRecords,
  listEnvironmentRecords,
  listEnvPolicies,
  listPendingEnrolments,
  listRunArtifacts,
  parseTrust,
  waitingEnvironments,
  PROTECTED_ENVIRONMENTS,
} from "../../db/repos";
import { APPROVER_KINDS } from "../../db/schema";
import { createSettingsRuntime, resolveSetting } from "../../settings/resolve";
import { settingsRegistry } from "../../settings/definitions";
import { iso } from "../common";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";
import { principalLabel } from "../principal";
import { ManifestError, manifestSha256 } from "../../release/manifest";

const nonce = () => randomBytes(24).toString("base64url");
const MAX_OPEN_CHALLENGES = 50;
const DEFAULT_APPROVAL_TTL_MS = 24 * 3600_000;
const ENROLMENT_TTL_MS = 7 * 24 * 3600_000;

const rp = (ctx: OpContext) => {
  if (!ctx.webauthn)
    throw new OpError(
      "unavailable",
      "WebAuthn is not configured: set TURNTABLE_PUBLIC_URL (or TURNTABLE_WEBAUTHN_RP_ID and TURNTABLE_WEBAUTHN_ORIGINS)",
    );
  return ctx.webauthn;
};

/**
 * Tells the org's live feed that an approval item changed: its id and kind only, never text, so
 * a browser can refetch `my_pending_approvals` (#545). Run and environment approvals already ride
 * `job.state_changed` and `approval.required`; enrolments and key policy changes had no event.
 */
async function itemChanged(
  ctx: OpContext,
  kind: "enrolment_approval" | "key_policy_approval" | "approval_policy_approval",
  itemId: string,
  change: "pending" | "approved" | "resolved",
): Promise<void> {
  await appendEvent(
    ctx.db,
    { orgId: ctx.scope.orgId },
    { type: "approval.changed", payload: { kind, item_id: itemId, change } },
  );
}

async function slugs(ctx: OpContext): Promise<{ org: string; project: string }> {
  const org = await getOrgById(ctx.db, ctx.scope.orgId);
  const project = ctx.scope.projectId
    ? await getProject(ctx.db, { orgId: ctx.scope.orgId }, ctx.scope.projectId)
    : undefined;
  if (!org || !project) throw new OpError("invalid_input", "project is required");
  return { org: org.slug, project: project.slug };
}

const signedInput = {
  statement: envStatementSchema,
  signature: signatureSchema,
};

// ---- reading ----

export const approvalStatus = defineOp({
  name: "approval_status",
  summary: "Which environments of a run wait for approval, and who has approved so far.",
  description:
    "For one run: the sha and workflow hash an approval must bind, and for each environment with " +
    "a job waiting on a human, how many distinct people are required (the environment's policy: " +
    "2 for production and release by default, 1 otherwise) and who has approved with a valid, " +
    "unexpired statement. Names are people's labels. Read-only. The author of a run cannot " +
    "approve it unless the policy allows.",
  input: z.object({ run_id: z.string().min(1).max(64) }),
  output: z.object({
    run_id: z.string(),
    head_sha: z.string().nullable(),
    workflow_hash: z.string().nullable(),
    author: z.string().nullable().describe("Forge login of the run's author. Untrusted text."),
    environments: z.array(
      z.object({
        environment: z.string(),
        required: z.int(),
        allow_author_approval: z.boolean(),
        waiting: z.boolean(),
        level: z
          .enum(["auto", "confirm", "passkey", "hardware"])
          .describe(
            "How this environment is released. A release environment is never confirm or auto here: the release lane verifies a signature.",
          ),
        release: z
          .boolean()
          .describe(
            "True for the project's release environment: it is approved with release_approval_challenge and approve_release, over the release manifest.",
          ),
        approvals: z.array(
          z.object({
            person: z.string(),
            method: z.enum(APPROVER_KINDS),
            approved_at: z.string(),
            expires_at: z.string(),
          }),
        ),
      }),
    ),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/approvals/status" },
  async handler(ctx, input) {
    const run = await getRun(ctx.db, ctx.scope, input.run_id);
    if (!run) throw new OpError("not_found", "run not found");
    assertTryRunVisible(ctx, run);
    const trust = parseTrust(run);
    const waiting = await waitingEnvironments(ctx.db, ctx.scope, run.id);
    const records = await listEnvironmentRecords(ctx.db, ctx.scope.orgId, run.id);
    const names = [...new Set([...waiting, ...records.map((r) => r.environment!)])].toSorted();
    const now = ctx.now();
    const releaseEnvironment = (
      await getProjectSigning(ctx.db, { orgId: ctx.scope.orgId, projectId: run.projectId })
    ).environment;
    const environments = [];
    for (const environment of names) {
      const policy = await getEnvPolicy(ctx.db, ctx.scope.orgId, environment, ctx.settings);
      const live =
        run.sha && trust
          ? liveEnvironmentRecords(
              records.filter((r) => r.environment === environment),
              { runId: run.id, headSha: run.sha, workflowHash: trust.workflowHash, environment },
              now,
            )
          : [];
      environments.push({
        environment,
        required: policy.required,
        allow_author_approval: policy.allowAuthorApproval,
        waiting: waiting.includes(environment),
        level:
          environment === releaseEnvironment ||
          (await isReleaseEnvironment(ctx.db, ctx.scope.orgId, environment))
            ? policy.level === "hardware"
              ? ("hardware" as const)
              : ("passkey" as const)
            : policy.level,
        release: environment === releaseEnvironment,
        approvals: live.map((r) => ({
          person: r.person,
          method: r.method as "webauthn" | "ed25519",
          approved_at: iso(r.createdAt)!,
          expires_at: iso(r.expiresAt)!,
        })),
      });
    }
    return {
      run_id: run.id,
      head_sha: run.sha,
      workflow_hash: trust?.workflowHash ?? null,
      author: run.actor,
      environments,
    };
  },
});

const keyPolicyOutput = z.object({
  mode: z.enum(["any", "hardware"]),
  presets: z.array(z.string()),
  aaguids: z.array(z.string()),
});

export const approversOverview = defineOp({
  name: "approvers_overview",
  summary: "Enrolled approvers, pending enrolments and the per-environment approval policies.",
  description:
    "Who can approve in this org: each enrolled key (person label, kind, credential id for a " +
    "passkey), the enrolments waiting for a quorum of existing approvers, and the environment " +
    "policies (how many distinct people each environment needs). Public keys and credential ids " +
    "are not secret. Read-only.",
  input: z.object({}),
  output: z.object({
    approvers: z.array(
      z.object({
        id: z.string(),
        person: z.string(),
        forge_login: z.string().nullable(),
        kind: z.enum(APPROVER_KINDS),
        passkey_id: z.string().nullable(),
        created_at: z.string(),
        not_counting: z
          .string()
          .nullable()
          .describe(
            "Why this key counts toward no approval or quorum (no forge login, or it does not satisfy the key policy); null when it does.",
          ),
        attested: z.boolean().describe("A pinned vendor attestation chain verified at enrolment."),
        aaguid: z.string().nullable(),
      }),
    ),
    key_policy: keyPolicyOutput,
    pending_enrolments: z.array(
      z.object({
        id: z.string(),
        person: z.string(),
        forge_login: z.string().nullable(),
        kind: z.enum(APPROVER_KINDS),
        key_fingerprint: z.string(),
        approvals: z.int(),
        required: z.int(),
        expires_at: z.string(),
      }),
    ),
    policies: z.array(
      z.object({
        environment: z.string(),
        required: z.int(),
        allow_author_approval: z.boolean(),
        key_policy: z
          .enum(["any", "hardware"])
          .describe("Added to the org key policy for this environment: hardware is stricter."),
        locked: z
          .boolean()
          .describe("Set by the environment or turntable.toml: it cannot be changed here."),
        source: z.enum(["configured", "default"]),
      }),
    ),
    warnings: z
      .array(z.string())
      .describe("Ways the approval setup is weaker than it looks, such as too few approvers."),
    default_mode: z
      .enum(["solo", "strict"])
      .describe(
        "The built-in default for `production` and `release` where no policy entry is set: `solo` (one approver, the author may approve) while the org has at most one owner or admin, `strict` (two people, author excluded) once it has had two. It never goes back to solo.",
      ),
    instance_loosenings: z
      .array(
        z.object({
          at: z.string(),
          by: z.string().describe("The instance administrator's principal id."),
          reason: z.string().describe("The reason the administrator gave. Untrusted text."),
          loosened: z.array(z.string()),
        }),
      )
      .describe(
        "The newest loosenings of this org's approval policy made by the instance administrator (`approval_policy.loosened_by_instance` in the org's audit chain), newest first.",
      ),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/approvers" },
  async handler(ctx) {
    const orgId = ctx.scope.orgId;
    const now = ctx.now();
    const approvers = await listApprovers(ctx.db, orgId);
    const keyPolicy = await getKeyPolicy(ctx.db, orgId);
    const pending = [];
    for (const e of await listPendingEnrolments(ctx.db, orgId, now)) {
      const recs = (await listEnrolmentRecords(ctx.db, orgId, e.id)).filter(
        (r) => r.expiresAt > now,
      );
      pending.push({
        id: e.id,
        person: e.person,
        forge_login: e.forgeLogin,
        kind: e.kind as "webauthn" | "ed25519",
        key_fingerprint: keyFingerprint(e),
        approvals: (await recordIdentities(ctx.db, orgId, recs, keyPolicy)).size,
        required: await enrolmentQuorum(ctx.db, orgId, approverIdentity(e)),
        expires_at: iso(e.expiresAt)!,
      });
    }
    const configured = await listEnvPolicies(ctx.db, orgId, ctx.settings);
    const defaultMode = await approvalDefaultMode(ctx.db, orgId);
    const names = new Set([...PROTECTED_ENVIRONMENTS, ...configured.map((p) => p.environment)]);
    const policies = [];
    for (const environment of [...names].toSorted()) {
      const p = await getEnvPolicy(ctx.db, orgId, environment, ctx.settings);
      policies.push({
        environment,
        required: p.required,
        allow_author_approval: p.allowAuthorApproval,
        key_policy: p.keyPolicy,
        locked: p.locked,
        source: p.source,
      });
    }
    return {
      approvers: approvers.map((a) => ({
        id: a.id,
        person: a.person,
        forge_login: a.forgeLogin,
        kind: a.kind as "webauthn" | "ed25519",
        passkey_id: a.credentialId,
        created_at: iso(a.createdAt)!,
        not_counting: notCountingReason(a) ?? keyPolicyViolation(keyPolicy, a),
        attested: a.attested,
        aaguid: a.aaguid,
      })),
      key_policy: keyPolicy,
      pending_enrolments: pending,
      policies,
      default_mode: defaultMode,
      warnings: await approvalWarnings(ctx.db, orgId, [...names]),
      instance_loosenings: (
        await listAuditByOp(
          ctx.db,
          { orgId },
          { op: "approval_policy.loosened_by_instance", outcome: "ok", limit: 5 },
        )
      ).map((r) => {
        let input: { reason?: string; loosened?: string[] } = {};
        try {
          input = JSON.parse(r.input) as typeof input;
        } catch {
          // an entry truncated at the audit size limit still shows who and when
        }
        return {
          at: iso(r.createdAt)!,
          by: r.principalId,
          reason: input.reason ?? "",
          loosened: input.loosened ?? [],
        };
      }),
    };
  },
});

// ---- challenges (REST, UI and CLI only: an agent never builds a statement to sign) ----

const challengeOutput = z.object({
  statement: z.record(z.string(), z.unknown()),
  canonical: z.string().describe("The exact text an offline ed25519 key signs."),
  statement_hash: z.string(),
  challenge: z.string().describe("base64url of the statement hash: the WebAuthn challenge."),
  rp_id: z.string().nullable(),
  passkey_id: z.string().nullable().describe("The approver's passkey id (WebAuthn credential id)."),
  challenge_expires_at: z.string(),
});

async function openChallenge(
  ctx: OpContext,
  kind: "approve" | "enrol" | "policy",
  statement: { nonce: string },
  hash: string,
  approverId: string,
) {
  const approver = await getApprover(ctx.db, ctx.scope.orgId, approverId);
  if (!approver || approver.revokedAt !== null) throw new OpError("not_found", "no such approver");
  await storeChallenge(ctx, kind, statement.nonce, hash);
  return approver;
}

/**
 * Stores a challenge under a cap on what one principal may hold open, so one token cannot fill
 * the table or crowd out another caller's challenges. Expired rows are purged on the way.
 */
async function storeChallenge(
  ctx: OpContext,
  kind: "approve" | "enrol" | "register" | "policy",
  id: string,
  hash: string,
): Promise<void> {
  const now = ctx.now();
  const principal = principalLabel(ctx.principal);
  await purgeExpiredChallenges(ctx.db, ctx.scope.orgId, now);
  if ((await countOpenChallenges(ctx.db, ctx.scope.orgId, principal, now)) >= MAX_OPEN_CHALLENGES)
    throw new OpError("conflict", "too many open challenges: wait for some to expire");
  await insertChallenge(ctx.db, ctx.scope.orgId, {
    id,
    kind,
    statementHash: hash,
    principal,
    expiresAt: now + CHALLENGE_TTL_MS,
  });
}

export const approvalChallenge = defineOp({
  name: "approval_challenge",
  summary: "Issue the statement an approver signs to approve a run in an environment.",
  description:
    "Builds the approval statement for a run waiting on an environment and the single-use " +
    "challenge for it. A passkey signs `challenge` in the browser (WebAuthn); an offline ed25519 " +
    "key signs `canonical`. The statement binds the org, project, run, head sha, workflow hash, " +
    "environment, the approver's key id, an expiry and a nonce: change any of them and the " +
    "signature is void. Issuing a statement approves nothing. Not available over MCP: an agent " +
    "may relay a statement a human already signed, never create one for signing.",
  input: z.object({
    run_id: z.string().min(1).max(64),
    environment: z.string().min(1).max(100),
    approver: z.string().min(1).max(64).describe("The approver key id that will sign."),
    ttl_minutes: z
      .int()
      .min(5)
      .max(MAX_STATEMENT_TTL_MS / 60_000)
      .default(DEFAULT_APPROVAL_TTL_MS / 60_000)
      .describe("How long the approval stays valid once signed."),
  }),
  output: challengeOutput,
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approvals/challenge" },
  mcp: false,
  async handler(ctx, input) {
    const now = ctx.now();
    const run = await getRun(ctx.db, ctx.scope, input.run_id);
    if (!run) throw new OpError("not_found", "run not found");
    assertTryRunVisible(ctx, run);
    const trust = parseTrust(run);
    if (run.sha === null || !trust)
      throw new OpError("conflict", "the run has no recorded sha or workflow hash to approve");
    if ((await getProjectSigning(ctx.db, ctx.scope)).environment === input.environment)
      throw new OpError(
        "conflict",
        `release_requires_v2: ${input.environment} is this project's release environment: use release_approval_challenge`,
        undefined,
        { refused: "release_requires_v2" },
      );
    if (!(await waitingEnvironments(ctx.db, ctx.scope, run.id)).includes(input.environment))
      throw new OpError("conflict", "no job of this run waits for approval in that environment");
    const { org, project } = await slugs(ctx);
    const statement = envStatementSchema.parse({
      type: ENV_STATEMENT_TYPE,
      org,
      project,
      run_id: run.id,
      head_sha: run.sha.toLowerCase(),
      workflow_hash: trust.workflowHash,
      environment: input.environment,
      approver: input.approver,
      expires_at: now + input.ttl_minutes * 60_000,
      nonce: nonce(),
    });
    const hash = statementHash(statement);
    const approver = await openChallenge(ctx, "approve", statement, hash, input.approver);
    return {
      statement,
      canonical: canonicalStatement(statement),
      statement_hash: hash,
      challenge: challengeOf(statement),
      rp_id: ctx.webauthn?.rpId ?? null,
      passkey_id: approver.credentialId,
      challenge_expires_at: iso(now + CHALLENGE_TTL_MS)!,
    };
  },
});

export const releaseApprovalChallenge = defineOp({
  name: "release_approval_challenge",
  summary: "Issue the statement an approver signs to approve a release's artifacts.",
  description:
    `Builds the ${RELEASE_STATEMENT_TYPE} statement for a run whose jobs wait on the project's ` +
    "release environment, and its single-use challenge. The statement binds the org, project, " +
    "run, head sha, workflow hash, environment, the approver's key id, an expiry, a nonce and " +
    "manifest_sha256: the digest the server computes from the artifacts it has recorded for the " +
    "run (the run's release-class artifacts, or the names given), as name, sha256 and size. The " +
    "release lane signs only an artifact set with exactly that digest, once. Refused when no " +
    "artifact is recorded yet. A passkey signs `challenge` in the browser; an offline ed25519 key " +
    "signs `canonical`. The statement also binds `lane_config_version`, read from the release lane " +
    "when it is issued: the lane refuses to sign or publish if its configuration (pin, targets, " +
    "secrets) changed since, with `release lane config changed since approval; re-approve`. " +
    "Refused when the lane's config channel is not configured or cannot be reached. " +
    "Issuing a statement approves nothing. Not available over MCP.",
  input: z.object({
    run_id: z.string().min(1).max(64),
    approver: z.string().min(1).max(64).describe("The approver key id that will sign."),
    artifacts: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(50)
      .optional()
      .describe(
        "Artifact names to approve; default: every release-class artifact recorded for the run. The release request must name exactly this set.",
      ),
    ttl_minutes: z
      .int()
      .min(5)
      .max(MAX_STATEMENT_TTL_MS / 60_000)
      .default(DEFAULT_APPROVAL_TTL_MS / 60_000)
      .describe("How long the approval stays valid once signed."),
  }),
  output: challengeOutput.extend({
    manifest_sha256: z.string().describe("The digest of the artifact set this approval covers."),
    artifacts: z.array(z.object({ name: z.string(), sha256: z.string(), size: z.int() })),
  }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approvals/release-challenge" },
  mcp: false,
  async handler(ctx, input) {
    const now = ctx.now();
    const run = await getRun(ctx.db, ctx.scope, input.run_id);
    if (!run) throw new OpError("not_found", "run not found");
    const trust = parseTrust(run);
    if (run.sha === null || !trust)
      throw new OpError("conflict", "the run has no recorded sha or workflow hash to approve");
    const environment = (await getProjectSigning(ctx.db, ctx.scope)).environment;
    if (!(await waitingEnvironments(ctx.db, ctx.scope, run.id)).includes(environment))
      throw new OpError(
        "conflict",
        "no job of this run waits for approval in the release environment",
      );
    const recorded = await listRunArtifacts(ctx.db, ctx.scope, run.id);
    let chosen = recorded.filter((a) => a.klass === "release");
    if (input.artifacts !== undefined) {
      const wanted = new Set(input.artifacts);
      chosen = recorded.filter((a) => wanted.has(a.name));
      const missing = [...wanted].filter(
        (n) => !chosen.some((a) => a.name === n && a.klass === "release"),
      );
      if (missing.length > 0)
        throw new OpError(
          "conflict",
          `release_manifest_unknown: not recorded as release-class artifacts of this run: ${missing.join(", ")}`,
        );
    }
    if (chosen.length === 0)
      throw new OpError(
        "conflict",
        "release_manifest_unknown: no release-class artifact is recorded for this run yet, so there is nothing to approve",
      );
    const files = chosen.map((a) => ({ name: a.name, sha256: a.sha256, size: a.size }));
    let manifest: string;
    try {
      manifest = manifestSha256(files);
    } catch (e) {
      if (e instanceof ManifestError)
        throw new OpError("conflict", `release_manifest_unknown: ${e.message}`);
      throw e;
    }
    // The lane's configuration version, read from the lane now: the approver signs over the pin,
    // targets and secrets as they stand, and the lane refuses to sign or publish if they move.
    if (!ctx.releaseConfig) {
      throw new OpError(
        "unavailable",
        "release_lane_unreachable: the release lane's config channel is not configured here, so the lane's configuration version cannot be bound into the approval",
        { reason: "lane_not_configured" },
      );
    }
    const laneVersion = await ctx.releaseConfig.call("version", {
      orgId: ctx.scope.orgId,
      projectId: ctx.scope.projectId,
    });
    if (!laneVersion.ok) {
      throw new OpError(
        "unavailable",
        `release_lane_unreachable: could not read the release lane's configuration version (${laneVersion.reason})`,
        { reason: "lane_unreachable" },
      );
    }
    const laneConfigVersion = Number(
      (laneVersion.result as { config_version?: unknown }).config_version,
    );
    if (!Number.isInteger(laneConfigVersion) || laneConfigVersion < 0) {
      throw new OpError("unavailable", "release_lane_unreachable: the lane returned no version");
    }
    const { org, project } = await slugs(ctx);
    const statement = releaseStatementSchema.parse({
      type: RELEASE_STATEMENT_TYPE,
      org,
      project,
      run_id: run.id,
      head_sha: run.sha.toLowerCase(),
      workflow_hash: trust.workflowHash,
      environment,
      manifest_sha256: manifest,
      lane_config_version: laneConfigVersion,
      approver: input.approver,
      expires_at: now + input.ttl_minutes * 60_000,
      nonce: nonce(),
    });
    const hash = statementHash(statement);
    const approver = await openChallenge(ctx, "approve", statement, hash, input.approver);
    return {
      statement,
      canonical: canonicalStatement(statement),
      statement_hash: hash,
      challenge: challengeOf(statement),
      rp_id: ctx.webauthn?.rpId ?? null,
      passkey_id: approver.credentialId,
      challenge_expires_at: iso(now + CHALLENGE_TTL_MS)!,
      manifest_sha256: manifest,
      artifacts: files,
    };
  },
});

export const enrolmentChallenge = defineOp({
  name: "enrolment_challenge",
  summary: "Issue the statement an approver signs to approve enrolling a new key.",
  description:
    "For a pending enrolment (see approvers_overview): builds the statement an existing approver " +
    "signs to approve it, with its single-use challenge. Enrolling a key needs a quorum of " +
    "distinct existing approvers (the production policy's count, capped by how many people " +
    "could sign). A person cannot approve their own new key. Not available over MCP.",
  input: z.object({
    enrolment_id: z.string().min(1).max(64),
    approver: z.string().min(1).max(64),
  }),
  output: challengeOutput,
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/challenge" },
  mcp: false,
  async handler(ctx, input) {
    const now = ctx.now();
    const e = await getEnrolment(ctx.db, ctx.scope.orgId, input.enrolment_id);
    if (!e || e.activatedAt !== null || e.expiresAt <= now)
      throw new OpError("not_found", "no pending enrolment with that id");
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    const statement = enrolStatementSchema.parse({
      type: ENROL_STATEMENT_TYPE,
      org: org!.slug,
      enrolment_id: e.id,
      person: e.person,
      forge_login: e.forgeLogin === null ? "" : normalizeLogin(e.forgeLogin),
      key_fingerprint: keyFingerprint(e),
      approver: input.approver,
      expires_at: Math.min(e.expiresAt, now + DEFAULT_APPROVAL_TTL_MS),
      nonce: nonce(),
    });
    const hash = statementHash(statement);
    const approver = await openChallenge(ctx, "enrol", statement, hash, input.approver);
    return {
      statement,
      canonical: canonicalStatement(statement),
      statement_hash: hash,
      challenge: challengeOf(statement),
      rp_id: ctx.webauthn?.rpId ?? null,
      passkey_id: approver.credentialId,
      challenge_expires_at: iso(now + CHALLENGE_TTL_MS)!,
    };
  },
});

// ---- key policy (#152) ----

export const keyPolicyChallenge = defineOp({
  name: "key_policy_challenge",
  summary: "Issue the statement an approver signs to change the key policy.",
  description:
    "Builds the policy-change statement (the policy being replaced, the new one, the hash of the " +
    "allowlist it expands to, an expiry and a nonce) and the single-use challenge for one " +
    "approver to sign. The change applies when a quorum of the currently counted approvers has " +
    "signed it with approve_key_policy. Refused when the change would leave fewer counted people " +
    "than the current quorum needs. Needs release_operator. Not available over MCP.",
  input: z.object({
    mode: z.enum(["any", "hardware"]),
    presets: z.array(z.string().max(40)).max(10).optional(),
    aaguids: z.array(z.string().max(40)).max(200).optional(),
    approver: z.string().min(1).max(64),
  }),
  output: challengeOutput,
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/key-policy/challenge" },
  mcp: false,
  async handler(ctx, input) {
    const now = ctx.now();
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    let statement;
    try {
      statement = policyStatementSchema.parse(
        await buildKeyPolicyStatement(ctx.db, ctx.scope.orgId, org!.slug, input, {
          approver: input.approver,
          expiresAt: now + DEFAULT_APPROVAL_TTL_MS,
          nonce: nonce(),
        }),
      );
    } catch (e) {
      if (e instanceof KeyPolicyError) throw new OpError(e.code, e.message);
      throw e;
    }
    const hash = statementHash(statement);
    const approver = await openChallenge(ctx, "policy", statement, hash, input.approver);
    return {
      statement,
      canonical: canonicalStatement(statement),
      statement_hash: hash,
      challenge: challengeOf(statement),
      rp_id: ctx.webauthn?.rpId ?? null,
      passkey_id: approver.credentialId,
      challenge_expires_at: iso(now + CHALLENGE_TTL_MS)!,
    };
  },
});

export const approveKeyPolicy = defineOp({
  name: "approve_key_policy",
  summary: "Approve a key policy change with a signed statement. Human only.",
  description:
    "Records one approver's signed policy-change statement. A policy change is a change of what " +
    "counts as an approval, so it needs the same quorum as enrolling a key: when enough distinct " +
    "people among the currently counted approvers have signed the same statement (the production " +
    "policy's count, capped by how many could sign, computed before the change), the policy " +
    "changes. Takes no bearer token: the signature is the credential.",
  input: z.object({ statement: policyStatementSchema, signature: signatureSchema }),
  output: z.object({
    approvals: z.int(),
    required: z.int(),
    applied: z.boolean(),
    policy: keyPolicyOutput,
  }),
  effect: "write",
  auth: { type: "signature", minRole: "viewer" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/key-policy" },
  async handler(ctx, input) {
    const r = await applyKeyPolicyApproval(
      { db: ctx.db, scope: ctx.scope, now: ctx.now(), rp: ctx.webauthn },
      input.statement,
      input.signature,
    );
    await itemChanged(
      ctx,
      "key_policy_approval",
      policyDigest(input.statement),
      r.applied ? "resolved" : "approved",
    );
    return r;
  },
});

// ---- approval policy loosening (#664) ----

export const approvalPolicyChallenge = defineOp({
  name: "approval_policy_challenge",
  summary: "Issue the statement an approver signs to let an environment's approval policy loosen.",
  description:
    "Builds the statement (the org, the environment, the effective policy being replaced, the one " +
    "that replaces it, an expiry and a nonce) and the single-use challenge for one approver to " +
    "sign. Loosening means fewer approvers, the author allowed, or an environment no longer " +
    "waiting for approval. In an org with two or more counted approvers the org's owner can " +
    "loosen only after a quorum of them signed this statement with approve_approval_policy. " +
    "Refused for a change that does not loosen. Needs release_operator. Not available over MCP.",
  input: z.object({
    environment: z.string().min(1).max(100),
    required: z.int().min(1).max(10),
    allow_author_approval: z.boolean().default(false),
    key_policy: z.enum(["any", "hardware"]).optional(),
    approver: z.string().min(1).max(64),
  }),
  output: challengeOutput,
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/approval-policy/challenge" },
  mcp: false,
  async handler(ctx, input) {
    const now = ctx.now();
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    const statement = approvalPolicyStatementSchema.parse(
      await buildApprovalPolicyStatement(ctx.db, ctx.scope.orgId, org!.slug, input, {
        approver: input.approver,
        expiresAt: now + DEFAULT_APPROVAL_TTL_MS,
        nonce: nonce(),
        rt: ctx.settings,
      }),
    );
    const hash = statementHash(statement);
    const approver = await openChallenge(ctx, "policy", statement, hash, input.approver);
    return {
      statement,
      canonical: canonicalStatement(statement),
      statement_hash: hash,
      challenge: challengeOf(statement),
      rp_id: ctx.webauthn?.rpId ?? null,
      passkey_id: approver.credentialId,
      challenge_expires_at: iso(now + CHALLENGE_TTL_MS)!,
    };
  },
});

export const approveApprovalPolicy = defineOp({
  name: "approve_approval_policy",
  summary: "Sign an approval policy loosening. Human only.",
  description:
    "Records one approver's signed statement for loosening one environment's approval policy. " +
    "It changes nothing by itself: the org's owner then makes the change with " +
    "set_approval_policy (and a passkey step-up), which needs signatures from the same quorum " +
    "an approver-key policy change needs. Takes no bearer token: the signature is the credential.",
  input: z.object({ statement: approvalPolicyStatementSchema, signature: signatureSchema }),
  output: z.object({ approvals: z.int(), required: z.int(), digest: z.string() }),
  effect: "write",
  auth: { type: "signature", minRole: "viewer" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/approval-policy" },
  async handler(ctx, input) {
    const r = await applyApprovalPolicySignature(
      { db: ctx.db, scope: ctx.scope, now: ctx.now(), rp: ctx.webauthn },
      input.statement,
      input.signature,
      ctx.settings,
    );
    await itemChanged(ctx, "approval_policy_approval", r.digest, "approved");
    return r;
  },
});

// ---- enrolment ----

export const registerChallenge = defineOp({
  name: "register_challenge",
  summary: "Issue a challenge for registering a new passkey as an approver key.",
  description:
    "Returns a single-use challenge for `navigator.credentials.create`. Registering only creates " +
    "a pending enrolment (request_enrolment); it becomes an approver when a quorum of existing " +
    "approvers signs it. Needs release_operator. Not available over MCP.",
  input: z.object({}),
  output: z.object({
    challenge: z.string(),
    rp_id: z.string(),
    expires_at: z.string(),
    attestation: z
      .enum(["none", "direct"])
      .describe(
        "The attestation conveyance to request in navigator.credentials.create: direct under the hardware key policy.",
      ),
  }),
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/register-challenge" },
  mcp: false,
  async handler(ctx) {
    const rpv = rp(ctx);
    const now = ctx.now();
    const id = nonce();
    await storeChallenge(ctx, "register", id, "");
    const kp = await getKeyPolicy(ctx.db, ctx.scope.orgId);
    return {
      challenge: id,
      rp_id: rpv.rpId,
      expires_at: iso(now + CHALLENGE_TTL_MS)!,
      attestation: kp.mode === "hardware" ? ("direct" as const) : ("none" as const),
    };
  },
});

// ---- the first approver, self-serve (#587) ----

/** How recently the owner must have signed in with GitHub to enrol the org's first approver. */
export const FIRST_APPROVER_SIGN_IN_MS = 10 * 60_000;

/**
 * The gate shared by the challenge and the enrolment: a web session of an org owner whose GitHub
 * sign-in is at most ten minutes old. A token of any role, the instance administrator and MCP never
 * pass (the dispatcher already refuses them; this refuses again). Returns the person's GitHub
 * identity, which the enrolled passkey is bound to.
 */
async function firstApproverCaller(
  ctx: OpContext,
): Promise<{ login: string; githubUserId: string }> {
  const p = ctx.principal;
  if (ctx.viaMcp === true || ctx.transport === "mcp")
    throw new OpError("forbidden", "the first approver is enrolled in the web UI, not over MCP");
  if (p.kind !== "session")
    throw new OpError("forbidden", "the first approver is enrolled by a signed-in org owner");
  if (p.role !== "owner")
    throw new OpError("forbidden", "only an org owner can enrol the org's first approver");
  const signedInAt = p.sessionHash ? await getSessionSignedInAt(ctx.db, p.sessionHash) : null;
  if (signedInAt === null || ctx.now() - signedInAt > FIRST_APPROVER_SIGN_IN_MS)
    throw new OpError(
      "forbidden",
      "sign in with GitHub again (fresh_sign_in_required): enrolling the first approver needs a sign-in from the last 10 minutes",
      { reason: "fresh_sign_in_required" },
    );
  const identity = await getIdentityByUserId(ctx.db, p.id);
  if (!identity) throw new OpError("forbidden", "this session has no GitHub identity");
  return { login: identity.login, githubUserId: identity.githubUserId };
}

async function rebootstrapDelayMs(ctx: OpContext): Promise<number> {
  const org = await getOrgById(ctx.db, ctx.scope.orgId);
  const rt = ctx.settings ?? createSettingsRuntime(settingsRegistry);
  const hours = (
    await resolveSetting(rt, ctx.db, "approver_rebootstrap_delay_hours", {
      orgId: ctx.scope.orgId,
      orgSlug: org?.slug ?? "",
    })
  ).value as number;
  return hours * 3_600_000;
}

export const firstApproverChallenge = defineOp({
  name: "first_approver_challenge",
  summary: "Issue a challenge for the org's first approver passkey (owner web session only).",
  description:
    "Returns a single-use challenge for `navigator.credentials.create`, for an org that has no " +
    "active approver. Only a signed-in org owner whose GitHub sign-in is at most 10 minutes old " +
    "can call it, from the web UI: no token of any role, no instance token and no MCP call can. " +
    "Refused while the org has an approver or inside the `approver_rebootstrap_delay_hours` " +
    "window after its last revocation.",
  input: z.object({}),
  output: z.object({
    challenge: z.string(),
    rp_id: z.string(),
    expires_at: z.string(),
    attestation: z.enum(["none", "direct"]),
  }),
  effect: "write",
  auth: { type: "token", minRole: "owner" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/first/challenge" },
  mcp: false,
  async handler(ctx) {
    await firstApproverCaller(ctx);
    const rpv = rp(ctx);
    const now = ctx.now();
    try {
      await assertFirstApproverAllowed(ctx.db, ctx.scope.orgId, now, await rebootstrapDelayMs(ctx));
    } catch (e) {
      if (e instanceof ApprovalConflict) throw new OpError("conflict", e.message);
      throw e;
    }
    const id = nonce();
    await storeChallenge(ctx, "register", id, "");
    const kp = await getKeyPolicy(ctx.db, ctx.scope.orgId);
    return {
      challenge: id,
      rp_id: rpv.rpId,
      expires_at: iso(now + CHALLENGE_TTL_MS)!,
      attestation: kp.mode === "hardware" ? ("direct" as const) : ("none" as const),
    };
  },
});

export const enrolFirstApprover = defineOp({
  name: "enrol_first_approver",
  summary: "Enrol the org's first approver with a passkey (owner web session only).",
  description:
    "Self-serve first approver for an org with none. The caller must be a signed-in org owner " +
    "(a web session; Turntable's own membership decides the role) whose GitHub sign-in is at most " +
    "10 minutes old, and the passkey must satisfy the org's key policy. The passkey is bound to the " +
    "owner's own GitHub login and numeric id, so it can also step up their session. In one " +
    "transaction the call re-checks that the org has no active approver and that the " +
    "`approver_rebootstrap_delay_hours` delay since the last revocation has passed, so two " +
    "concurrent enrolments, or one racing a CLI or instance bootstrap, cannot both win. Audited, " +
    "and emits `approver.bootstrapped`. Never available to a token (org or instance) or over MCP. " +
    "After this, further approvers need a quorum (request_enrolment, approve_enrolment).",
  input: z.object({
    person: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("A name for the human who holds the passkey. Defaults to their GitHub login."),
    webauthn: z.strictObject({
      challenge: z.string().min(16).max(128),
      client_data_json: z.string().max(8192),
      attestation_object: z.string().max(16384),
    }),
  }),
  output: z.object({
    approver_id: z.string(),
    person: z.string(),
    key_fingerprint: z.string(),
    warnings: z.array(z.string()),
  }),
  effect: "write",
  auth: { type: "token", minRole: "owner" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/first" },
  mcp: false,
  logOmitFields: ["webauthn"],
  auditDetail: (o) => ({ approver_id: o.approver_id, key_fingerprint: o.key_fingerprint }),
  async handler(ctx, input) {
    const who = await firstApproverCaller(ctx);
    const orgId = ctx.scope.orgId;
    const now = ctx.now();
    const delayMs = await rebootstrapDelayMs(ctx);
    // Cheap refusal first; the authoritative re-check is in bootstrapFirstPasskey, same transaction.
    try {
      await assertFirstApproverAllowed(ctx.db, orgId, now, delayMs);
    } catch (e) {
      if (e instanceof ApprovalConflict) throw new OpError("conflict", e.message);
      throw e;
    }
    const w = input.webauthn;
    const ok = await consumeChallenge(ctx.db, orgId, {
      id: w.challenge,
      kind: "register",
      statementHash: "",
      now,
    });
    if (!ok) throw new OpError("conflict", "the challenge is unknown, already used or expired");
    let key;
    try {
      const r = verifyRegistration(
        { clientDataJSON: w.client_data_json, attestationObject: w.attestation_object },
        {
          challenge: w.challenge,
          rp: rp(ctx),
          ...(ctx.attestationAnchors ? { anchors: ctx.attestationAnchors } : {}),
          now,
        },
      );
      key = {
        credentialId: r.credentialId,
        publicKey: r.publicKey,
        alg: r.alg,
        signCount: r.signCount,
        aaguid: r.attestation.verified ? r.attestation.aaguid : null,
        attested: r.attestation.verified,
      };
      const violation = keyPolicyViolation(await getKeyPolicy(ctx.db, orgId), {
        kind: "webauthn",
        ...key,
      });
      if (violation !== null)
        throw new OpError("invalid_input", `registration refused by the key policy: ${violation}`);
    } catch (e) {
      if (e instanceof WebAuthnError)
        throw new OpError("invalid_input", `registration refused: ${e.message}`);
      throw e;
    }
    try {
      const made = await bootstrapFirstPasskey(
        ctx.db,
        orgId,
        {
          person: input.person ?? who.login,
          forgeLogin: who.login,
          githubUserId: who.githubUserId,
          createdBy: principalLabel(ctx.principal),
          key,
        },
        now,
        { delayMs },
      );
      return {
        approver_id: made.id,
        person: made.person,
        key_fingerprint: made.fingerprint,
        warnings: await approvalWarnings(ctx.db, orgId, ["production", "release"]),
      };
    } catch (e) {
      if (e instanceof ApprovalConflict) throw new OpError("conflict", e.message);
      throw e;
    }
  },
});

export const requestEnrolment = defineOp({
  name: "request_enrolment",
  summary: "Ask to enrol a passkey or an ed25519 public key as an approver, pending a quorum.",
  description:
    "Creates a pending enrolment for a person's key: a WebAuthn registration made with the " +
    "challenge from register_challenge (attestation none, or direct and verified against pinned " +
    "vendor roots under the hardware key policy), or an ed25519 public key (refused under the " +
    "hardware policy). Nothing is " +
    "enrolled until a quorum of existing approvers signs it. Refused while no approver exists: " +
    "the first approver is enrolled from the server's CLI (the local trust root). Needs " +
    "release_operator. The forge login is resolved to its numeric GitHub id through the App when " +
    "the enrolment is requested (refused if it cannot be): web step-up matches on that id. Not available over MCP.",
  input: z.object({
    person: z.string().trim().min(1).max(200).describe("A name for the human who holds the key."),
    forge_login: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe(
        "Their forge login. Required: an approval is refused when it cannot be shown that the approver is not the run's author.",
      ),
    ed25519_public_key: z.string().max(4096).optional(),
    webauthn: z
      .strictObject({
        challenge: z.string().min(16).max(128),
        client_data_json: z.string().max(8192),
        attestation_object: z.string().max(16384),
      })
      .optional(),
  }),
  output: z.object({
    enrolment_id: z.string(),
    kind: z.enum(APPROVER_KINDS),
    key_fingerprint: z.string(),
    required: z.int(),
    expires_at: z.string(),
  }),
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/enrolments" },
  mcp: false,
  async handler(ctx, input) {
    if ((input.ed25519_public_key === undefined) === (input.webauthn === undefined))
      throw new OpError("invalid_input", "give exactly one of ed25519_public_key or webauthn");
    const orgId = ctx.scope.orgId;
    const now = ctx.now();
    if ((await listApprovers(ctx.db, orgId)).length === 0) {
      throw new OpError(
        "conflict",
        "no approver is enrolled yet: the org's owner enrols the first approver with a passkey on the Approvers page (self-hosted: the server CLI, turntable approvals bootstrap)",
      );
    }
    const keyPolicy = await getKeyPolicy(ctx.db, orgId);
    let key: {
      kind: "webauthn" | "ed25519";
      credentialId: string | null;
      publicKey: string;
      alg: string;
      signCount: number;
      aaguid: string | null;
      attested: boolean;
    };
    if (input.ed25519_public_key !== undefined) {
      if (keyPolicy.mode === "hardware")
        throw new OpError(
          "invalid_input",
          "this org's key policy is hardware: an offline ed25519 key cannot be enrolled",
        );
      try {
        key = {
          kind: "ed25519",
          credentialId: null,
          publicKey: parseEd25519PublicKey(input.ed25519_public_key),
          alg: "EdDSA",
          signCount: 0,
          aaguid: null,
          attested: false,
        };
      } catch {
        throw new OpError("invalid_input", "ed25519_public_key is not a valid ed25519 public key");
      }
    } else {
      const w = input.webauthn!;
      const ok = await consumeChallenge(ctx.db, orgId, {
        id: w.challenge,
        kind: "register",
        statementHash: "",
        now,
      });
      if (!ok) throw new OpError("conflict", "the challenge is unknown, already used or expired");
      try {
        const r = verifyRegistration(
          { clientDataJSON: w.client_data_json, attestationObject: w.attestation_object },
          {
            challenge: w.challenge,
            rp: rp(ctx),
            ...(ctx.attestationAnchors ? { anchors: ctx.attestationAnchors } : {}),
            now,
          },
        );
        key = {
          kind: "webauthn",
          credentialId: r.credentialId,
          publicKey: r.publicKey,
          alg: r.alg,
          signCount: r.signCount,
          aaguid: r.attestation.verified ? r.attestation.aaguid : null,
          attested: r.attestation.verified,
        };
        const violation = keyPolicyViolation(keyPolicy, key);
        if (violation !== null)
          throw new OpError(
            "invalid_input",
            `registration refused by the key policy: ${violation}`,
          );
      } catch (e) {
        if (e instanceof WebAuthnError)
          throw new OpError("invalid_input", `registration refused: ${e.message}`);
        throw e;
      }
    }
    // The numeric GitHub id the key is enrolled for. A session enrolling its own login records
    // the session's id; anything else (a token) resolves the login now. Failure refuses.
    let githubUserId: string | undefined;
    if (ctx.principal.kind === "session") {
      const own = await getIdentityByUserId(ctx.db, ctx.principal.id);
      if (own && own.login.toLowerCase() === input.forge_login.trim().toLowerCase()) {
        githubUserId = own.githubUserId;
      }
    }
    githubUserId ??= await resolveGithubUserId(ctx.githubUsers, input.forge_login);
    try {
      const e = await insertEnrolment(
        ctx.db,
        orgId,
        {
          person: input.person,
          forgeLogin: input.forge_login,
          githubUserId,
          ...key,
          requestedBy: principalLabel(ctx.principal),
          expiresAt: now + ENROLMENT_TTL_MS,
        },
        now,
      );
      await itemChanged(ctx, "enrolment_approval", e.id, "pending");
      return {
        enrolment_id: e.id,
        kind: key.kind,
        key_fingerprint: keyFingerprint(key),
        required: await enrolmentQuorum(ctx.db, orgId, approverIdentity(e)),
        expires_at: iso(e.expiresAt)!,
      };
    } catch (e) {
      if (e instanceof ApprovalConflict) throw new OpError("conflict", e.message);
      throw e;
    }
  },
});

// ---- approving ----

const environmentOutput = z.object({
  run_id: z.string(),
  environment: z.string(),
  approvals: z
    .int()
    .describe("Distinct approvers (by verified forge login) with a valid approval now."),
  required: z.int(),
  released_jobs: z.int(),
  state: z.string(),
});

export const approveEnvironment = defineOp({
  name: "approve_environment",
  // Signature op: a human-signed statement is the credential, never a token.
  mcp: false,
  summary: "Approve a run for an environment with a signed statement. Human only.",
  description:
    "Records one approver's signed statement for a run waiting on an environment. The statement " +
    "binds the run's head sha, workflow hash and the environment; the signature is a WebAuthn " +
    "assertion over its hash or an offline ed25519 signature over its canonical text. When " +
    "enough distinct people have approved (2 for production and release by default) the gated " +
    "jobs are released. The run's author cannot approve it unless the policy allows. This " +
    "operation takes no bearer token: the signature is the credential, so no token, session or " +
    "agent can approve by itself.",
  input: z.object(signedInput),
  output: environmentOutput,
  effect: "write",
  auth: { type: "signature", minRole: "viewer" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approvals" },
  async handler(ctx, input) {
    return applyEnvironmentApproval(
      { db: ctx.db, scope: ctx.scope, now: ctx.now(), rp: ctx.webauthn },
      input.statement,
      input.signature,
    );
  },
});

export const approveRelease = defineOp({
  name: "approve_release",
  // Signature op: a human-signed statement is the credential, never a token.
  mcp: false,
  summary: "Approve a release's artifacts with a signed statement. Human only.",
  description:
    `Records one approver's signed ${RELEASE_STATEMENT_TYPE} statement for a run waiting on the ` +
    "project's release environment. The statement binds the run, head sha, workflow hash, the " +
    "environment and manifest_sha256, the digest of the artifacts the release lane will sign; the " +
    "signature is a WebAuthn assertion over its hash or an offline ed25519 signature over its " +
    "canonical text. The statement must be the one release_approval_challenge issued (its " +
    "challenge is spent here). When enough distinct people have approved the same manifest the " +
    "gated jobs are released, and the release lane may sign exactly that artifact set once. " +
    "Takes no bearer token: the signature is the credential.",
  input: z.object({ statement: releaseStatementSchema, signature: signatureSchema }),
  output: environmentOutput.extend({ manifest_sha256: z.string() }),
  effect: "write",
  auth: { type: "signature", minRole: "viewer" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approvals/release" },
  async handler(ctx, input) {
    return applyReleaseApproval(
      { db: ctx.db, scope: ctx.scope, now: ctx.now(), rp: ctx.webauthn },
      input.statement,
      input.signature,
    );
  },
});

export const submitApproval = defineOp({
  name: "submit_approval",
  summary: "Upload an approval statement a human already signed.",
  description:
    "Relays a statement that an enrolled approver signed elsewhere (a passkey in a browser, or an " +
    "offline key) to the server, for an agent or script that holds only a token. It cannot " +
    "create or alter a statement: the signature must verify over exactly the statement given, " +
    "so a token without a human's signature approves nothing. Same checks and effect as " +
    "approve_environment.",
  input: z.object(signedInput),
  output: environmentOutput,
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/approvals/relay" },
  async handler(ctx, input) {
    // The same verification as the signature op: the token only carries the bytes.
    const s = input.statement;
    const key = await dbKeyStore(ctx.db, ctx.scope.orgId).lookup(s.approver);
    try {
      if (!key) throw new VerifyError("unauthenticated", "unknown approver");
      verifySignature(s, input.signature, key, { rp: ctx.webauthn, counter: "check" });
    } catch (e) {
      if (e instanceof VerifyError) throw new OpError("unauthenticated", "signature not accepted");
      throw e;
    }
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    const project = await getProject(ctx.db, { orgId: ctx.scope.orgId }, ctx.scope.projectId!);
    if (s.org !== org?.slug || s.project !== project?.slug)
      throw new OpError("forbidden", "the statement is for another org or project");
    return applyEnvironmentApproval(
      { db: ctx.db, scope: ctx.scope, now: ctx.now(), rp: ctx.webauthn },
      input.statement,
      input.signature,
    );
  },
});

export const approveEnrolment = defineOp({
  name: "approve_enrolment",
  // Signature op: a human-signed statement is the credential, never a token.
  mcp: false,
  summary: "Approve enrolling a new approver key with a signed statement. Human only.",
  description:
    "Records one existing approver's signed statement approving a pending enrolment. When a " +
    "quorum of distinct existing people has signed (the production policy's count, capped by " +
    "how many could sign), the key becomes an approver. A person cannot approve their own " +
    "new key. Takes no bearer token: the signature is the credential.",
  input: z.object({ statement: enrolStatementSchema, signature: signatureSchema }),
  output: z.object({
    enrolment_id: z.string(),
    approvals: z.int(),
    required: z.int(),
    activated: z.boolean(),
    approver_id: z.string().nullable(),
  }),
  effect: "write",
  auth: { type: "signature", minRole: "viewer" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/approvers/approve" },
  async handler(ctx, input) {
    const r = await applyEnrolmentApproval(
      { db: ctx.db, scope: ctx.scope, now: ctx.now(), rp: ctx.webauthn },
      input.statement,
      input.signature,
    );
    await itemChanged(
      ctx,
      "enrolment_approval",
      r.enrolment_id,
      r.activated ? "resolved" : "approved",
    );
    return r;
  },
});
