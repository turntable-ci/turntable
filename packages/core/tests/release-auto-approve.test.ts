// The lane-side auto-approve policy (#1070): TURNTABLE_RELEASE_APPROVAL_POLICY with required 0 (or
// level auto) for an org lets that org's release sign with no human approval. Only the lane's own
// environment can say so: the database policy, the lane's file and the channel cannot.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSigner } from "@turntable/signer";
import { envPolicyEntry } from "../src/approvals/policy-setting";
import { createApprovalVerifier } from "../src/approvals/verifier";
import { schema, type Db, openDatabase, getReleaseRequest, setEnvPolicy } from "../src/db";
import { checkReleaseAutoApprove } from "../src/release/doctor";
import { releaseAutoGates } from "../src/release/auto-gate";
import { pinnedApprovalTrust } from "../src/release/approver-trust";
import { AttestationStore } from "../src/release/attest";
import { dirArtifacts } from "../src/release/artifacts";
import { LaneConfig } from "../src/release/config";
import { EnvPinError, parseEnvPins, RELEASE_APPROVAL_POLICY_ENV } from "../src/release/env-pins";
import { fileKeyVault } from "../src/release/key-vault";
import { ReleaseLane } from "../src/release/lane";
import { keysDir, signingWiring } from "../src/release/serve";
import { builtinKeyRef } from "../src/signing";
import { dispatch, registry } from "../src/ops";
import { dbTrust } from "./helpers/db-trust";
import {
  seedSplitWorld,
  SPLIT_ARTIFACT,
  SPLIT_BYTES,
  SPLIT_SHA,
  SPLIT_TAG,
} from "./helpers/split-seed";
import type { SplitWorld } from "./helpers/split-seed";
import type { DoctorInputs } from "../src/doctor/types";

const pins = (policy: unknown) =>
  parseEnvPins({ [RELEASE_APPROVAL_POLICY_ENV]: JSON.stringify(policy) });

describe("the lane-side auto-approve policy", () => {
  let db: Db;
  let attest: AttestationStore;
  let world: SplitWorld;
  let tmp: string;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    attest = new AttestationStore(":memory:");
    tmp = mkdtempSync(join(tmpdir(), "tt-auto-"));
    world = await seedSplitWorld(db, attest);
    // No human approval exists: the one the seed made is gone, and the lane's file pins nothing.
    await db.orm.delete(schema.approvalRecords);
  });
  afterEach(() => {
    attest.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const signWith = async (trust: ReturnType<typeof pinnedApprovalTrust>) => {
    const masterKey = randomBytes(32);
    const local = new LocalSigner(fileKeyVault(keysDir(tmp), masterKey));
    await local.ensureKey(builtinKeyRef(world.orgId, "release"));
    await Bun.write(join(tmp, "artifacts", world.runId, SPLIT_ARTIFACT), SPLIT_BYTES);
    const requested = await dispatch(
      { registry, db, releaseConfig: world.laneVersion },
      { kind: "bearer", token: world.releaseToken },
      "request_release",
      { run_id: world.runId, tag: SPLIT_TAG, artifacts: [SPLIT_ARTIFACT], project: "web" },
    );
    if (!requested.ok) throw new Error(requested.error.message);
    const id = (requested.output as { id: string }).id;
    const wired = await signingWiring({
      db,
      approvalTrust: trust,
      masterKey,
      dataDir: tmp,
      builderId: "https://ci.example.test",
    });
    const lane = new ReleaseLane({
      db,
      forge: {
        async tagCommit() {
          return { found: true, sha: SPLIT_SHA };
        },
      },
      bytes: dirArtifacts(join(tmp, "artifacts")),
      records: wired.records,
      attest,
      signer: wired.signer,
      owner: "auto-lane",
    });
    await lane.processNext();
    return getReleaseRequest(db, world.scope, id);
  };

  const orgIds = () => new Map([[world.orgSlug, world.orgId]]);
  const auditOps = async () =>
    (await db.orm.select().from(schema.auditLog)).map((r) => `${r.op}:${r.outcome}`);

  test("an org with required 0 signs with zero approvals, audited as auto, with a notification", async () => {
    const p = pins({ [world.orgSlug]: { required: 0 } });
    const row = await signWith(pinnedApprovalTrust(attest, p, orgIds()));
    expect(row).toMatchObject({ status: "signed" });
    expect(await auditOps()).toContain("sign_release:auto_approved");
    const audit = (await db.orm.select().from(schema.auditLog)).find(
      (r) => r.outcome === "auto_approved",
    );
    expect(audit?.input).toContain('"approval":"auto"');
    expect(audit?.input).toContain('"policy_source":"lane_env"');
    const events = await db.orm.select().from(schema.events);
    expect(events.some((e) => e.type === "release.auto_approved")).toBe(true);
    // nothing was spent: there was nothing to spend
    expect(await db.orm.select().from(schema.approvalRecords)).toHaveLength(0);
  });

  test("level auto is the same as required 0", async () => {
    const p = pins({ [world.orgSlug]: { level: "auto" } });
    expect(p.orgPolicies[world.orgSlug]?.auto).toBe(true);
    expect(await signWith(pinnedApprovalTrust(attest, p, orgIds()))).toMatchObject({
      status: "signed",
    });
  });

  test("another org's auto pin does not help this org: it is refused with zero approvals", async () => {
    const p = pins({ other: { required: 0 } });
    const row = await signWith(pinnedApprovalTrust(attest, p, new Map([["other", "other-id"]])));
    expect(row).toMatchObject({ status: "refused", reason: "signer:no_approval" });
    expect(await auditOps()).not.toContain("sign_release:auto_approved");
  });

  test("with no pin at all, zero approvals are refused", async () => {
    expect(await signWith(pinnedApprovalTrust(attest))).toMatchObject({
      status: "refused",
      reason: "signer:no_approval",
    });
  });

  test("the database policy cannot be 0 and never produces auto", async () => {
    expect(envPolicyEntry.safeParse({ required: 0 }).success).toBe(false);
    await expect(
      setEnvPolicy(db, world.orgId, {
        environment: "release",
        required: 0,
        allowAuthorApproval: true,
        by: "attacker",
        now: Date.now(),
      }),
    ).rejects.toThrow();
    // even a forced 0 row is not auto: the database's trust has no auto marker, and the verifier
    // counts approvals (none) against the policy it was given
    await db.orm.update(schema.approvalPolicies).set({ required: 0 });
    const subject = {
      orgId: world.orgId,
      projectId: world.projectId,
      runId: world.runId,
      headSha: SPLIT_SHA,
      workflowHash: "ab".repeat(32),
      manifestSha256: createHash("sha256").update("x").digest("hex"),
    };
    const v = await createApprovalVerifier(db, { trust: dbTrust(db) }).verify(subject, "release");
    expect(v.approved && v.auto).toBeFalsy();
  });

  test("the lane's file and channel cannot set zero", () => {
    const cfg = new LaneConfig({ attest });
    expect(() =>
      cfg.setApprovalPolicy(world.orgId, {
        environments: { release: { required: 0, allow_author_approval: true, key_policy: "any" } },
        keyPolicy: { mode: "any", presets: [], aaguids: [] },
      }),
    ).toThrow();
  });

  test("zero must name an org: an unscoped required 0 or level auto stops the boot", () => {
    expect(() => pins({ required: 0 })).toThrow(EnvPinError);
    expect(() => pins({ level: "auto" })).toThrow(EnvPinError);
    expect(() => pins({ [world.orgSlug]: { level: "auto", required: 2 } })).toThrow(EnvPinError);
    expect(() => pins({ [world.orgSlug]: { required: 11 } })).toThrow(EnvPinError);
    expect(pins({ [world.orgSlug]: { required: 1 } }).orgPolicies[world.orgSlug]?.auto).toBe(false);
  });

  test("doctor warns release_auto_approve naming the orgs, and is silent otherwise", () => {
    const i = (env: Record<string, string>) => ({ env }) as unknown as DoctorInputs;
    const w = checkReleaseAutoApprove(
      i({
        [RELEASE_APPROVAL_POLICY_ENV]: JSON.stringify({
          zeta: { required: 0 },
          acme: { level: "auto" },
          safe: { required: 2 },
        }),
      }),
    );
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ id: "release_auto_approve", status: "warn" });
    expect(w[0]!.summary).toContain("acme, zeta");
    expect(w[0]!.summary).not.toContain("safe");
    expect(checkReleaseAutoApprove(i({}))).toEqual([]);
  });

  test("the release gate job of the auto org is released and audited; other orgs' stay held", async () => {
    const job = (await db.orm.select().from(schema.jobs))[0]!;
    await db.orm
      .update(schema.jobs)
      .set({ state: "awaiting_approval", approvalKind: "environment" })
      .where((await import("drizzle-orm")).eq(schema.jobs.id, job.id));
    expect(await releaseAutoGates({ db, orgs: new Map([["other", "other-id"]]) })).toBe(0);
    expect((await db.orm.select().from(schema.jobs))[0]!.state).toBe("awaiting_approval");
    expect(await releaseAutoGates({ db, orgs: orgIds() })).toBe(1);
    expect((await db.orm.select().from(schema.jobs))[0]!.state).toBe("queued");
    expect(await auditOps()).toContain("release_gate_auto:ok");
  });
});
