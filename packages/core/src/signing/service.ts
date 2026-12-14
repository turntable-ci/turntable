// The signing service. It signs a statement it builds itself, from what the server stored: the
// run, its stored plan and the artifact store. A caller names a run and artifact names; it never
// supplies a digest, a class, a ref or a key.
import {
  type DsseEnvelope,
  type Artifact,
  PAYLOAD_TYPE,
  type ResolvedAction,
  type Signer,
  buildStatement,
  sha256Hex,
  signEnvelope,
  statementBytes,
  verifyEnvelope,
} from "@turntable/signer";
import type { Db } from "../db";
import {
  appendAudit,
  getProjectSigning,
  signingKeyUsedByOtherOrg,
  getRun,
  getRunArtifactsByName,
  latestAuditContaining,
  listRunArtifacts,
  listRunAttempts,
  parseTrust,
  type Scope,
} from "../db/repos";
import { manifestSha256 } from "../release/manifest";
import type { ReleaseApprovalVerifier, ApprovalSubject } from "./approvals";
import { CONFIG_CHANGED_REASON } from "../release/attest";
import { decideSigning, type SigningDenial } from "./policy";

export type Backend = "builtin" | "aws-kms" | "gcp-kms";

export interface SigningServiceOptions {
  db: Db;
  /** The backends this instance has. A project's key names one of them. */
  signers: Partial<Record<Backend, Signer>>;
  approvals: ReleaseApprovalVerifier;
  /** The Turntable instance, as a URL: the provenance's builder id. */
  builderId: string;
  /**
   * The ids of the project's pinned co-signing keys, from the lane's own store (never the main
   * database). A co-signature naming any other key is refused; with no reader, none is accepted.
   */
  cosignKeyIds?: ((scope: Required<Scope>) => readonly string[]) | undefined;
  /** How many approver keys the lane has pinned for an org (its own store), for a dry run's report. */
  pinnedApprovers?: ((orgId: string) => number) | undefined;
}

/** A dry run's answer on the approval: verified and never spent. */
export type ApprovalCheck =
  | { ok: true; pinnedApprovers: number }
  | {
      ok: false;
      reason: "no_approval" | "config_changed" | "manifest_mismatch";
      pinnedApprovers: number;
    };

export interface SignRequest {
  runId: string;
  /** Names of artifacts recorded for the run. */
  artifacts: readonly string[];
  /**
   * Optional, and never trusted: the approval environment is the project's own setting. A request
   * that names a different one is refused.
   */
  environment?: string | undefined;
  /**
   * What a caller that checked the facts itself (the release lane) verified: the commit, the
   * repository and the digests it computed from the bytes. The service signs only if its own
   * read of the stored run and artifacts is exactly this, so a row changed after the caller
   * looked is refused, never signed.
   *
   * An artifact that is a zip is only transport: the lane unpacks it and the statement names the
   * files inside, so `subjects` are those files, and `archives` lists each zip the lane unpacked
   * with the digest it computed. The service checks each of those digests against its own row
   * (the zip really is the recorded artifact), and every recorded artifact NOT listed there must
   * itself be a subject, name and digest. Subject names must be unique.
   */
  verified?:
    | {
        sha: string;
        repo: string;
        ref: string;
        subjects: readonly Artifact[];
        archives?: readonly Artifact[] | undefined;
        /**
         * The lane's configuration version now: a release approval given under another version
         * does not count (the pin, targets or secrets changed since the approver looked).
         */
        configVersion?: number | undefined;
        /**
         * The co-signature assets the lane verified (#593): each becomes a subject of the
         * statement (its name is the release asset, its digest the signature's), annotated with the
         * pinned key's id and name, so the lane's own signature covers exactly which co-signatures
         * were published. Names must not repeat a file subject.
         */
        cosignatures?:
          readonly { name: string; sha256: string; keyId: string; key: string }[] | undefined;
        /**
         * The statement made AFTER co-signing for a release this service already signed: no
         * approval is read or spent again. It needs `firstEnvelope`, and is made at most once
         * per first statement.
         */
        afterCosign?: boolean | undefined;
        /**
         * The lane's first signed statement of this release. The service verifies its own
         * signature over it, and that it is for this run and names exactly these file subjects.
         * That proof, not a row the main database can write, is what allows `afterCosign`.
         */
        firstEnvelope?: unknown;
      }
    | undefined;
}

export type SignOutcome =
  | {
      ok: true;
      envelope: DsseEnvelope;
      keyid: string;
      subjects: Artifact[];
      /** The co-signature subjects bound in the statement, as signed. */
      cosignatures?: Artifact[];
    }
  | { ok: false; reason: SigningDenial; detail?: string };

/**
 * The name a project's `builtin:<name>` key has in the key vault: the ORG's id and the name. The
 * org comes from the run's scope, never from the setting or the request, so a project cannot name
 * another org's key: whatever it writes after `builtin:` is looked up inside its own org.
 * Org ids are ULIDs (no dots), so `<org id>.<name>` decodes one way.
 */
export const builtinKeyRef = (orgId: string, name: string): string => `${orgId}.${name}`;

/** The digest of the recorded rows of the requested artifacts, or undefined when there is none. */
function manifestOf(
  recorded: readonly { name: string; sha256: string; size: number }[],
): string | undefined {
  if (recorded.length === 0) return undefined;
  try {
    return manifestSha256(recorded);
  } catch {
    return undefined;
  }
}

/**
 * What an approval must name for these bytes: the run, its commit and workflow, the digest of the
 * recorded artifacts and the lane's configuration version. Undefined when the run has no sha, no
 * recorded workflow hash or no artifact set that can be digested: it cannot have been approved.
 */
function approvalSubject(
  scope: Required<Scope>,
  run: Parameters<typeof parseTrust>[0] & { id: string; sha: string | null },
  recorded: readonly { name: string; sha256: string; size: number }[],
  configVersion: number | undefined,
): ApprovalSubject | undefined {
  const workflowHash = parseTrust(run)?.workflowHash;
  const manifest = manifestOf(recorded);
  if (run.sha === null || workflowHash === undefined || manifest === undefined) return undefined;
  return {
    orgId: scope.orgId,
    projectId: scope.projectId,
    runId: run.id,
    headSha: run.sha,
    workflowHash,
    manifestSha256: manifest,
    ...(configVersion !== undefined ? { laneConfigVersion: configVersion } : {}),
  };
}

const BACKENDS: readonly Backend[] = ["builtin", "aws-kms", "gcp-kms"];

/** `backend:ref`, or undefined when the setting is not one the service understands. */
export function parseKeyRef(setting: string): { backend: Backend; keyRef: string } | undefined {
  const i = setting.indexOf(":");
  const backend = setting.slice(0, i) as Backend;
  const keyRef = setting.slice(i + 1);
  return i > 0 && BACKENDS.includes(backend) && keyRef !== "" ? { backend, keyRef } : undefined;
}

export class SigningService {
  readonly #o: SigningServiceOptions;
  readonly #cosigned = new Set<string>();

  constructor(o: SigningServiceOptions) {
    this.#o = o;
  }

  /**
   * A dry run's question: is the project's signing key there to sign with? Reads the key's public
   * half only; signs nothing, reads and spends no approval.
   */
  async checkKey(scope: Required<Scope>): Promise<{ ok: true } | { ok: false; reason: string }> {
    const project = await getProjectSigning(this.#o.db, scope);
    if (!project.signingKey) return { ok: false, reason: "no signing key is set for the project" };
    const key = parseKeyRef(project.signingKey);
    const signer = key ? this.#o.signers[key.backend] : undefined;
    if (!key || !signer)
      return { ok: false, reason: "the lane has no backend for the signing key" };
    const keyRef = key.backend === "builtin" ? builtinKeyRef(scope.orgId, key.keyRef) : key.keyRef;
    try {
      await signer.publicKey(keyRef);
      return { ok: true };
    } catch {
      return { ok: false, reason: "the lane does not hold the project's signing key" };
    }
  }

  /**
   * A dry run's question: would a real signature of these bytes find its approval? Runs the same
   * verification as signRelease and stops there: it never calls `spend`, so the approval stays for
   * the real request. The reasons are the ones a real request would be refused with.
   */
  async checkApproval(
    scope: Required<Scope>,
    req: { runId: string; artifacts: readonly string[]; configVersion?: number },
  ): Promise<ApprovalCheck> {
    const pinnedApprovers = this.#o.pinnedApprovers?.(scope.orgId) ?? 0;
    const run = await getRun(this.#o.db, scope, req.runId);
    if (!run) return { ok: false, reason: "no_approval", pinnedApprovers };
    const project = await getProjectSigning(this.#o.db, scope);
    const recorded = await getRunArtifactsByName(this.#o.db, scope, run.id, req.artifacts);
    const subject = approvalSubject(scope, run, recorded, req.configVersion);
    if (!subject) return { ok: false, reason: "no_approval", pinnedApprovers };
    const v = await this.#o.approvals.verify(subject, project.environment);
    if (v.approved) return { ok: true, pinnedApprovers };
    if (v.reason === "config_changed")
      return { ok: false, reason: "config_changed", pinnedApprovers };
    // A spent approval of these bytes, or one of other bytes, both mean: not this manifest.
    if (v.reason === "manifest_mismatch" || v.reason === "approval_spent")
      return { ok: false, reason: "manifest_mismatch", pinnedApprovers };
    return { ok: false, reason: "no_approval", pinnedApprovers };
  }

  async signRelease(scope: Required<Scope>, req: SignRequest): Promise<SignOutcome> {
    const { db } = this.#o;
    const deny = async (
      reason: SigningDenial,
      detail?: string,
      extra: Record<string, unknown> = {},
    ): Promise<SignOutcome> => {
      await this.#audit(scope, `denied:${reason}`, {
        runId: req.runId,
        environment: req.environment,
        ...extra,
      });
      return { ok: false, reason, ...(detail ? { detail } : {}) };
    };

    const run = await getRun(db, scope, req.runId);
    if (!run) return deny("unknown_run");
    const project = await getProjectSigning(db, scope);
    // The approval policy comes from the project, not from the caller.
    const environment = project.environment;
    if (req.environment !== undefined && req.environment !== environment) {
      return deny("environment_mismatch", undefined, { required: environment });
    }
    const recorded = await getRunArtifactsByName(db, scope, run.id, req.artifacts);
    // The verifier re-checks the signed statements itself, for exactly this run, sha, workflow,
    // environment AND the digest of the artifacts about to be signed (#424): an approval of other
    // bytes counts for nothing. A run with no sha, no recorded workflow hash or no artifact set
    // that can be digested cannot have been approved.
    const manifest = manifestOf(recorded);
    const subject = approvalSubject(scope, run, recorded, req.verified?.configVersion);
    const after = req.verified?.afterCosign === true;
    // A statement after co-signing needs no approval of its own: the first signature spent it.
    // What allows it is the first statement itself, checked below against the signer's key.
    if (after && req.verified?.firstEnvelope === undefined)
      return deny("no_approval", "no earlier signature of this release");
    const approval =
      after || subject === undefined
        ? undefined
        : await this.#o.approvals.verify(subject, environment);
    const decision = decideSigning({
      klass: parseTrust(run)?.class,
      status: run.status,
      ref: run.ref,
      repo: run.repo,
      releaseRefs: project.releaseRefs,
      signingKey: project.signingKey,
      requested: req.artifacts,
      recorded: recorded.map((a) => a.name),
      approvalOk: after || approval?.approved === true,
    });
    if (!decision.ok) {
      // A classified reason for a release approval that exists but does not cover these bytes.
      if (
        decision.reason === "no_approval" &&
        approval?.approved === false &&
        approval.reason === "config_changed"
      ) {
        return deny("config_changed", CONFIG_CHANGED_REASON, { manifest_sha256: manifest });
      }
      if (
        decision.reason === "no_approval" &&
        approval?.approved === false &&
        (approval.reason === "webauthn_not_configured" || approval.reason === "approval_invalid")
      ) {
        return deny(approval.reason, approval.detail, { manifest_sha256: manifest });
      }
      if (
        decision.reason === "no_approval" &&
        approval?.approved === false &&
        (approval.reason === "manifest_mismatch" || approval.reason === "approval_spent")
      ) {
        // An artifact no release attempt wrote is the more telling refusal than a digest that
        // differs only because that artifact is in the request.
        const lower = recorded.find((a) => a.klass !== "release");
        if (lower) return deny("artifact_not_release_class", lower.name);
        return deny(approval.reason, undefined, { manifest_sha256: manifest });
      }
      return deny(decision.reason, decision.detail);
    }
    // A release signs only what a release-class run produced: nothing a lower class could write.
    const lower = recorded.find((a) => a.klass !== "release");
    if (lower) return deny("artifact_not_release_class", lower.name);

    let afterKey: string | undefined;
    if (req.verified) {
      const v = req.verified;
      const own = new Map(recorded.map((a) => [a.name, a.sha256]));
      const archives = new Map((v.archives ?? []).map((a) => [a.name, a.sha256]));
      const subjectNames = new Set(v.subjects.map((s) => s.name));
      const subjectDigest = new Map(v.subjects.map((s) => [s.name, s.sha256]));
      // Each archive is a recorded artifact with the digest the lane saw; each recorded artifact
      // that is not an archive is a subject as it is; the names signed are all different.
      const sameSubjects =
        v.subjects.length > 0 &&
        subjectNames.size === v.subjects.length &&
        archives.size === (v.archives ?? []).length &&
        // With no archive there is nothing to unpack: the subjects are the recorded artifacts.
        (archives.size > 0 || subjectNames.size === own.size) &&
        [...archives].every(([name, sha]) => own.get(name) === sha) &&
        [...own].every(([name, sha]) => archives.has(name) || subjectDigest.get(name) === sha);
      const sameSha = run.sha !== null && run.sha.toLowerCase() === v.sha.toLowerCase();
      const sameRepo = run.repo !== null && run.repo.toLowerCase() === v.repo.toLowerCase();
      const sameRef = run.ref === v.ref;
      const cosigNames = (v.cosignatures ?? []).map((c) => c.name);
      const cosigClash =
        new Set(cosigNames).size !== cosigNames.length ||
        cosigNames.some((n) => subjectNames.has(n) || own.has(n));
      if (cosigClash) return deny("verification_mismatch", "co-signature names");
      if (!after) {
        const badCosig = this.#checkCosignatures(scope, v);
        if (badCosig) return deny("verification_mismatch", badCosig);
      }
      let firstSig: string | undefined;
      if (after) {
        const bad = await this.#checkAfterCosign(scope, project, run.id, v);
        if (typeof bad === "string") return deny("verification_mismatch", bad);
        firstSig = bad.sig;
        if (
          await latestAuditContaining(db, scope, {
            op: "sign_release",
            outcome: "ok:cosigned",
            contains: JSON.stringify({ first_statement_sha256: firstSig }).slice(1, -1),
            since: 0,
          })
        )
          return deny("verification_mismatch", "this statement was already co-signed");
        afterKey = firstSig;
      }
      if (!sameSha || !sameRepo || !sameRef || !sameSubjects) {
        return deny(
          "verification_mismatch",
          [
            !sameSha && "sha",
            !sameRepo && "repo",
            !sameRef && "ref",
            !sameSubjects && "artifact digests",
          ]
            .filter(Boolean)
            .join(", "),
        );
      }
    }

    const key = parseKeyRef(project.signingKey!);
    const signer = key ? this.#o.signers[key.backend] : undefined;
    if (!key || !signer) return deny("no_backend");
    // A key named outside the org namespace (a KMS key) must belong to this org alone.
    if (
      key.backend !== "builtin" &&
      (await signingKeyUsedByOtherOrg(db, scope.orgId, project.signingKey!))
    ) {
      return deny("key_shared", "another org names the same signing key");
    }
    const keyRef = key.backend === "builtin" ? builtinKeyRef(scope.orgId, key.keyRef) : key.keyRef;

    // Everything has checked out: spend the approvals this signature rests on, all or none, so one
    // approval authorises one signature of these bytes and a racing second request is refused.
    if (approval?.approved && subject) {
      // Fail closed: a verifier that cannot spend would let one approval sign again and again.
      // The type requires `spend`; this guards a wiring that got past it (a cast, untyped JS).
      if (typeof this.#o.approvals.spend !== "function") return deny("approval_unspendable");
      const spent = await this.#o.approvals.spend(subject, approval.approvals);
      if (!spent) return deny("approval_spent", undefined, { manifest_sha256: manifest });
    }

    const subjects: Artifact[] = req.verified?.archives?.length
      ? req.verified.subjects.map((a) => ({ name: a.name, sha256: a.sha256 }))
      : recorded.map((a) => ({ name: a.name, sha256: a.sha256 }));
    const chosen = new Set(subjects.map((s) => s.name));
    const cosigned: Artifact[] = (req.verified?.cosignatures ?? []).map((c) => ({
      name: c.name,
      sha256: c.sha256,
      annotations: { cosign_key_id: c.keyId, cosign_key: c.key },
    }));
    // A statement signed for a caller that verified the facts itself (the release lane) carries
    // only what that caller verified. The other recorded artifacts and the pinned actions are
    // plain reads of rows nobody re-checked, so they are left out, not vouched for.
    const byproducts = req.verified
      ? []
      : (await listRunArtifacts(db, scope, run.id))
          // A statement vouches only for what a release-class attempt wrote: a lower-class
          // artifact of the same run is left out, not listed next to the signed ones.
          .filter((a) => !chosen.has(a.name) && a.klass === "release")
          .map((a) => ({ name: a.name, sha256: a.sha256 }));
    const actions = req.verified ? [] : await this.#actions(scope, run.id);

    const statement = buildStatement({
      builderId: this.#o.builderId,
      invocationId: run.id,
      repo: run.repo!,
      workflowPath: run.workflowPath,
      ref: run.ref,
      sha: run.sha ?? "",
      event: run.event,
      inputs: {},
      environment,
      actions,
      subjects: [...subjects, ...cosigned],
      byproducts,
      startedOn: run.startedAt === null ? undefined : new Date(run.startedAt).toISOString(),
      finishedOn: run.finishedAt === null ? undefined : new Date(run.finishedAt).toISOString(),
    });
    // One co-signed statement per first statement, also against a racing second call.
    if (afterKey !== undefined) {
      if (this.#cosigned.has(afterKey))
        return deny("verification_mismatch", "this statement was already co-signed");
      this.#cosigned.add(afterKey);
    }
    const envelope = await signEnvelope(PAYLOAD_TYPE, statementBytes(statement), signer, keyRef);
    const keyid = envelope.signatures[0]!.keyid;
    // The signature is returned only after the record of it is written.
    await this.#audit(scope, after ? "ok:cosigned" : "ok", {
      runId: run.id,
      environment,
      keyid,
      artifacts: subjects,
      ...(cosigned.length > 0
        ? {
            cosignatures: cosigned.map((c) => ({
              name: c.name,
              sha256: c.sha256,
              key_id: c.annotations!.cosign_key_id,
            })),
          }
        : {}),
      approvers: approval?.approved ? approval.approvals.map((a) => a.person) : [],
      manifest_sha256: manifest,
      ...(afterKey !== undefined ? { first_statement_sha256: afterKey } : {}),
    });
    return {
      ok: true,
      envelope,
      keyid,
      subjects,
      ...(cosigned.length > 0 ? { cosignatures: cosigned } : {}),
    };
  }

  /** Name, digest and pinned key of each co-signature: the same on every path that binds them. */
  #checkCosignatures(
    scope: Required<Scope>,
    v: NonNullable<SignRequest["verified"]>,
  ): string | undefined {
    const files = new Set(v.subjects.map((s) => s.name));
    const pinned = new Set(this.#o.cosignKeyIds?.(scope) ?? []);
    for (const c of v.cosignatures ?? []) {
      if (!c.name.endsWith(".sig") || !files.has(c.name.slice(0, -4)))
        return "co-signature name is not <file subject>.sig";
      if (!/^[0-9a-f]{64}$/.test(c.sha256)) return "co-signature digest is not sha256";
      if (!pinned.has(c.keyId)) return "co-signature key is not pinned";
    }
    return undefined;
  }

  /**
   * The checks of a statement made after co-signing, from what the service itself can prove:
   * the co-signatures are a non-empty list of `<file subject>.sig` with sha256 digests, made by a
   * key the lane has pinned, and the first statement carries this service's own signature, names
   * this run and has exactly these file subjects. Returns the problem, or the first signature's
   * digest.
   */
  async #checkAfterCosign(
    scope: Required<Scope>,
    project: { signingKey: string | null },
    runId: string,
    v: NonNullable<SignRequest["verified"]>,
  ): Promise<string | { sig: string }> {
    if ((v.cosignatures ?? []).length === 0) return "no co-signatures";
    const bad = this.#checkCosignatures(scope, v);
    if (bad) return bad;
    const key = project.signingKey ? parseKeyRef(project.signingKey) : undefined;
    const signer = key ? this.#o.signers[key.backend] : undefined;
    if (!key || !signer) return "no signing backend to check the first statement";
    const keyRef = key.backend === "builtin" ? builtinKeyRef(scope.orgId, key.keyRef) : key.keyRef;
    let first;
    try {
      first = verifyEnvelope(v.firstEnvelope, (await signer.publicKey(keyRef)).publicKeyPem);
    } catch {
      return "the first statement cannot be verified";
    }
    if (!first.ok) return "the first statement is not signed by the project's key";
    let stmt: {
      subject?: { name?: string; digest?: { sha256?: string } }[];
      predicate?: { runDetails?: { metadata?: { invocationId?: string } } };
    };
    try {
      stmt = JSON.parse(first.payload.toString("utf8"));
    } catch {
      return "the first statement is not readable";
    }
    if (stmt.predicate?.runDetails?.metadata?.invocationId !== runId)
      return "the first statement is for another run";
    const got = (stmt.subject ?? []).map((s) => `${s.name}:${s.digest?.sha256}`).toSorted();
    const want = v.subjects.map((s) => `${s.name}:${s.sha256}`).toSorted();
    if (JSON.stringify(got) !== JSON.stringify(want))
      return "the first statement names other subjects";
    // Keyed by the verified statement's own bytes, never by a signature of the envelope: extra
    // signatures added to an envelope change nothing about what was signed.
    return { sig: sha256Hex(first.payload) };
  }

  /** The actions every attempt of the run pinned, from the plans stored when they started. */
  async #actions(scope: Required<Scope>, runId: string): Promise<ResolvedAction[]> {
    const out: ResolvedAction[] = [];
    for (const attempt of await listRunAttempts(this.#o.db, scope, runId)) {
      if (!attempt.plan) continue;
      let plan: { actions?: { uses?: string; repo?: string; ref?: string; sha?: string }[] };
      try {
        plan = JSON.parse(attempt.plan);
      } catch {
        continue;
      }
      for (const a of plan.actions ?? []) {
        if (a.uses && a.repo && a.ref && a.sha) {
          out.push({ uses: a.uses, repo: a.repo, ref: a.ref, sha: a.sha });
        }
      }
    }
    return out;
  }

  #audit(scope: Required<Scope>, outcome: string, input: Record<string, unknown>): Promise<void> {
    return appendAudit(this.#o.db, scope, {
      principalKind: "system",
      principalId: "signing-service",
      op: "sign_release",
      effect: "write",
      outcome,
      input,
    });
  }
}
