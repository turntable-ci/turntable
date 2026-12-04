// The seed for the split-deploy tests (#352): a project with a release policy, a finished tag
// run that built one artifact, and one human approval of the release, all made the way a
// deployment makes them (the ops, not row inserts), by the owner of the database.
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { generateEd25519, signEd25519 } from "../../src/approvals/keys";
import {
  createAttempt,
  createOrg,
  createPolledRun,
  createProject,
  insertApprover,
  recordArtifact,
  schema,
  setEnvPolicy,
  setProjectSigning,
  setRunStatus,
  type Db,
} from "../../src/db";
import { dispatch, registry } from "../../src/ops";
import { LaneConfig } from "../../src/release/config";
import type { AttestationStore } from "../../src/release/attest";
import type { LaneConfigClient } from "../../src/release/channel-client";
import { decideRun } from "../../src/trust";
import { mintToken } from "../ops-helpers";

export const SPLIT_SHA = "a".repeat(40);
export const SPLIT_TAG = "v1.0.0";
export const SPLIT_BYTES = "the binary, built from the tag";
export const SPLIT_ARTIFACT = "cli-linux";
export const sha256 = (t: string): string => createHash("sha256").update(t).digest("hex");

/** What the lane's configuration channel answers: the version a release approval binds. */
export const laneVersionOf = (attest: AttestationStore): LaneConfigClient => ({
  async call() {
    return { ok: true, result: { config_version: attest.configVersion() } };
  },
});

export interface SplitWorld {
  orgId: string;
  orgSlug: string;
  projectId: string;
  scope: { orgId: string; projectId: string };
  runId: string;
  /** A release_operator token: what a pipeline holds to ask for a release. */
  releaseToken: string;
  repo: string;
  laneVersion: LaneConfigClient;
}

/**
 * `lane` is the lane's own file, or a client of its config channel. The approval binds the lane's configuration version (its repo
 * pin), so the lane's pin for the project is made here, before anyone approves.
 */
export async function seedSplitWorld(
  owner: Db,
  lane: AttestationStore | LaneConfigClient,
  /** The lane's own file, for what the channel refuses to carry: approver keys and policy. */
  laneFile?: AttestationStore,
): Promise<SplitWorld> {
  // Given the lane's file, the lane is read in-process; given a config client, every pin and the
  // version an approval binds travel over the lane's real channel.
  const laneClient: LaneConfigClient = "call" in lane ? lane : laneVersionOf(lane);
  const suffix = randomBytes(3).toString("hex");
  const org = await createOrg(owner, { slug: `acme-${suffix}`, name: "Acme" });
  const project = await createProject(owner, { orgId: org.id }, { slug: "web", name: "Web" });
  const scope = { orgId: org.id, projectId: project.id };
  await setProjectSigning(owner, scope, { signingKey: "builtin:release", environment: "release" });
  await setEnvPolicy(owner, org.id, {
    environment: "release",
    required: 1,
    allowAuthorApproval: false,
    by: "test",
    now: Date.now(),
  });
  if ("call" in lane) {
    const pinned = await lane.call("pin_repo", {
      orgId: org.id,
      projectId: project.id,
      repo: "acme/web",
    });
    if (!pinned.ok) throw new Error(`pin_repo over the channel: ${pinned.reason}`);
  } else {
    lane.pinRepo(org.id, project.id, "acme/web", Date.now());
  }
  const releaseToken = (
    await mintToken(owner, { orgId: org.id }, "release_operator", { kind: "person" })
  ).secret;

  const trust = decideRun({
    event: "push",
    ref: `refs/tags/${SPLIT_TAG}`,
    sameRepo: true,
    actor: "pusher",
    permission: "write",
    workflowHash: "ab".repeat(32),
    now: Date.now(),
  });
  const created = await createPolledRun(owner, scope, {
    repo: "acme/web",
    provider: "test",
    run: {
      workflowPath: ".github/workflows/release.yml",
      event: "push",
      ref: `refs/tags/${SPLIT_TAG}`,
      sha: SPLIT_SHA,
      actor: "pusher",
      trust: JSON.stringify(trust),
    },
    jobs: [
      {
        key: "release",
        name: "release",
        needs: [],
        planned: {
          key: "release",
          id: "release",
          name: "release",
          needs: [],
          needsIds: [],
          environment: "release",
          continueOnError: false,
          outputs: {},
          failFast: true,
        },
      },
    ],
  });
  const runId = created!.run.id;
  const job = (await owner.orm.query.jobs.findFirst({
    where: (j, { eq: e }) => e(j.runId, runId),
  }))!;
  const attempt = (await createAttempt(owner, scope, { jobId: job.id, provider: "test" }))!;
  await owner.orm
    .update(schema.jobAttempts)
    .set({ trustClass: "release" })
    .where(eq(schema.jobAttempts.id, attempt.id));
  await recordArtifact(owner, scope, {
    runId,
    attemptId: attempt.id,
    name: SPLIT_ARTIFACT,
    sha256: sha256(SPLIT_BYTES),
    size: SPLIT_BYTES.length,
  });

  // One human approval, signed with an enrolled ed25519 key (the real challenge and approve ops).
  const key = generateEd25519();
  const approver = await insertApprover(
    owner,
    org.id,
    {
      person: "rel0",
      forgeLogin: "releaser0",
      kind: "ed25519",
      publicKey: key.publicSpki,
      alg: "EdDSA",
      createdBy: "test",
    },
    Date.now(),
  );
  // The lane trusts only what it pinned itself, so the approver and the policy are pinned in it
  // (over its channel, or in its file) before the approval, which binds the version they bump.
  const pinnedApprover = {
    id: approver.id,
    kind: "ed25519",
    publicKey: key.publicSpki,
    alg: "EdDSA",
    person: "rel0",
    forgeLogin: "releaser0",
    credentialId: null,
    aaguid: null,
    attested: false,
  };
  const pinnedPolicy = {
    environments: { release: { required: 1, allow_author_approval: false, key_policy: "any" } },
    keyPolicy: { mode: "any", presets: [], aaguids: [] },
  };
  // Approver keys and the policy are the lane's own: the channel refuses them (lane_cli_only),
  // so they are written through the lane's file, as its CLI does.
  const file = "call" in lane ? laneFile : lane;
  if (!file) throw new Error("seedSplitWorld over a channel needs the lane's file for pins");
  const cfg = new LaneConfig({ attest: file });
  cfg.pinApprover(org.id, pinnedApprover);
  cfg.setApprovalPolicy(org.id, pinnedPolicy);
  const operatorToken = (await mintToken(owner, { orgId: org.id }, "operator", { kind: "person" }))
    .secret;
  const env = { registry, db: owner, releaseConfig: laneClient };
  const challenge = await dispatch(
    env,
    { kind: "bearer", token: operatorToken },
    "release_approval_challenge",
    {
      run_id: runId,
      approver: approver.id,
      project: "web",
    },
  );
  if (!challenge.ok) throw new Error(`challenge: ${challenge.error.message}`);
  const ch = challenge.output as { statement: unknown; canonical: string };
  const approved = await dispatch(env, { kind: "signed" }, "approve_release", {
    statement: ch.statement,
    signature: { kind: "ed25519", signature: signEd25519(key.privatePem, ch.canonical) },
  });
  if (!approved.ok) throw new Error(`approve: ${approved.error.message}`);

  await setRunStatus(owner, scope, runId, "running");
  await setRunStatus(owner, scope, runId, "success");
  return {
    laneVersion: laneClient,
    orgId: org.id,
    orgSlug: org.slug,
    projectId: project.id,
    scope,
    runId,
    releaseToken,
    repo: "acme/web",
  };
}
