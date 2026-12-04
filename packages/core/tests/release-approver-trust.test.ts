// The release lane trusts only the approver keys and the policy it pinned itself (#352). Whatever
// the main database role can write (approver rows, policy settings, approval records) is not trust:
// a leaked main credential that enrols a key, loosens the policy and signs an approval gets nothing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { generateEd25519 } from "../src/approvals/keys";
import { createApprovalVerifier, type ApprovalSubject } from "../src/approvals/verifier";
import { type Db, insertApprover, openDatabase, setEnvPolicy } from "../src/db";
import { AttestationStore } from "../src/release/attest";
import { pinnedApprovalTrust } from "../src/release/approver-trust";
import { LaneConfig, LaneConfigError } from "../src/release/config";
import { manifestSha256 } from "../src/release/manifest";
import { seedSplitWorld, SPLIT_ARTIFACT, SPLIT_BYTES, SPLIT_SHA } from "./helpers/split-seed";
import type { SplitWorld } from "./helpers/split-seed";
import { dbTrust } from "./helpers/db-trust";

describe("the lane's pinned approver trust", () => {
  let db: Db;
  let attest: AttestationStore;
  let world: SplitWorld;
  let subject: ApprovalSubject;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    attest = new AttestationStore(":memory:");
    world = await seedSplitWorld(db, attest);
    subject = {
      orgId: world.orgId,
      projectId: world.projectId,
      runId: world.runId,
      headSha: SPLIT_SHA,
      workflowHash: "ab".repeat(32),
      manifestSha256: manifestSha256([
        {
          name: SPLIT_ARTIFACT,
          sha256: createHash("sha256").update(SPLIT_BYTES).digest("hex"),
          size: SPLIT_BYTES.length,
        },
      ]),
      laneConfigVersion: attest.configVersion(),
    };
  });
  afterEach(() => {
    attest.close();
    db.close();
  });

  const verdict = (trust: ReturnType<typeof pinnedApprovalTrust>, s = subject) =>
    createApprovalVerifier(db, { trust }).verify(s, "release");

  test("an approval by a pinned approver, under the pinned policy, counts", async () => {
    expect(await verdict(pinnedApprovalTrust(attest))).toMatchObject({ approved: true });
  });

  test("what the main role can write is not trust: the same rows approve only through the database", async () => {
    // control: the database's own approver, policy and signed record approve under the old wiring
    expect(
      await createApprovalVerifier(db, { trust: dbTrust(db) }).verify(subject, "release"),
    ).toMatchObject({ approved: true });
    // a lane with nothing pinned refuses the same approval
    const empty = new AttestationStore(":memory:");
    expect(await verdict(pinnedApprovalTrust(empty))).toMatchObject({
      approved: false,
      reason: "insufficient_approvals",
    });
    empty.close();
  });

  test("a main-role approver, a loosened policy and a fresh signed approval do not move the lane", async () => {
    // the lane requires two people
    const cfg = new LaneConfig({ attest });
    cfg.setApprovalPolicy(world.orgId, {
      environments: { release: { required: 2, allow_author_approval: false, key_policy: "any" } },
      keyPolicy: { mode: "any", presets: [], aaguids: [] },
    });
    // the main role loosens its own copy, enrols a second key and signs with it
    await setEnvPolicy(db, world.orgId, {
      environment: "release",
      required: 1,
      allowAuthorApproval: true,
      by: "attacker",
      now: Date.now(),
    });
    const key = generateEd25519();
    const rogue = await insertApprover(
      db,
      world.orgId,
      {
        person: "rogue",
        forgeLogin: "rogue1",
        kind: "ed25519",
        publicKey: key.publicSpki,
        alg: "EdDSA",
        createdBy: "attacker",
      },
      Date.now(),
    );
    expect(rogue.id).toBeTruthy();
    // the old wiring approves (the database's policy now asks for one); the lane does not: its own
    // policy needs two pinned approvers and it has one (the version check is left out here, the
    // policy change having bumped it)
    const same = { ...subject, laneConfigVersion: undefined as never };
    expect(
      await createApprovalVerifier(db, { trust: dbTrust(db) }).verify(same, "release"),
    ).toMatchObject({ approved: true });
    expect(await verdict(pinnedApprovalTrust(attest), same)).toMatchObject({
      approved: false,
      have: 1,
      required: 2,
    });
  });

  test("an environment the lane has no pin for gets the strictest pinned policy, not the unprotected default", async () => {
    const cfg = new LaneConfig({ attest });
    cfg.setApprovalPolicy(world.orgId, {
      environments: {
        production: { required: 3, allow_author_approval: false, key_policy: "hardware" },
      },
      keyPolicy: { mode: "any", presets: [], aaguids: [] },
    });
    const trust = pinnedApprovalTrust(attest);
    // main renames a project's environment to a name nothing pins
    const renamed = await trust.envPolicy(world.orgId, "anything-else");
    expect(renamed).toMatchObject({
      required: 3,
      allowAuthorApproval: false,
      keyPolicy: "hardware",
      gated: true,
    });
    // with nothing pinned the floor is two people, the author excluded
    const empty = new AttestationStore(":memory:");
    expect(await pinnedApprovalTrust(empty).envPolicy(world.orgId, "anything-else")).toMatchObject({
      required: 2,
      allowAuthorApproval: false,
      gated: true,
    });
    empty.close();
  });

  test("main cannot pick the weaker of several pinned environments by renaming the project's", async () => {
    const cfg = new LaneConfig({ attest });
    cfg.setApprovalPolicy(world.orgId, {
      environments: {
        production: { required: 3, allow_author_approval: false, key_policy: "hardware" },
        staging: { required: 1, allow_author_approval: true, key_policy: "any" },
      },
      keyPolicy: { mode: "any", presets: [], aaguids: [] },
    });
    const trust = pinnedApprovalTrust(attest);
    expect(await trust.envPolicy(world.orgId, "staging")).toMatchObject({
      required: 3,
      allowAuthorApproval: false,
      keyPolicy: "hardware",
    });
  });

  test("a revoked pin stops counting, and a pin needs the key's fingerprint", async () => {
    const cfg = new LaneConfig({ attest });
    expect(cfg.revokeApprover(world.orgId, cfg.listApprovers(world.orgId)[0]!.id)).toBe(true);
    expect(
      await verdict(pinnedApprovalTrust(attest), {
        ...subject,
        laneConfigVersion: undefined as never,
      }),
    ).toMatchObject({ approved: false });
    const [a] = cfg.listApprovers(world.orgId);
    expect(() =>
      cfg.pinApprover(
        world.orgId,
        {
          id: a!.id,
          kind: "ed25519",
          publicKey: "x",
          alg: "EdDSA",
          person: "p",
          forgeLogin: null,
          credentialId: null,
          aaguid: null,
          attested: false,
        },
        "0".repeat(64),
      ),
    ).toThrow(LaneConfigError);
  });
});
