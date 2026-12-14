// Operator pins from the release service's own variables (#352): approver keys, the approval
// policy and repository pins, for a host with no shell. They verify an approval with nothing
// pinned in the lane's file, a wrong fingerprint stops the boot, the channel still cannot pin,
// and a changed pin moves the config version.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519 } from "../src/approvals/keys";
import { createApprovalVerifier, type ApprovalSubject } from "../src/approvals/verifier";
import { type Db, openDatabase } from "../src/db";
import { releaseConfigFromEnv } from "../src/roles";
import { pinnedApprovalTrust } from "../src/release/approver-trust";
import { AttestationStore } from "../src/release/attest";
import { assertPinFacts, LaneConfig, LaneConfigError } from "../src/release/config";
import { parseEnvPins, sha256Hex } from "../src/release/env-pins";
import { applyEnvPins } from "../src/release/env-pins-apply";
import { manifestSha256 } from "../src/release/manifest";
import { seedSplitWorld, SPLIT_ARTIFACT, SPLIT_BYTES, SPLIT_SHA } from "./helpers/split-seed";
import type { SplitWorld } from "./helpers/split-seed";

const MAIN = join(import.meta.dir, "../src/main.ts");

describe("approver, policy and repository pins from the release service's variables", () => {
  let db: Db;
  let seeded: AttestationStore;
  let empty: AttestationStore;
  let world: SplitWorld;
  let subject: ApprovalSubject;
  let entry: Record<string, unknown>;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    seeded = new AttestationStore(":memory:");
    empty = new AttestationStore(":memory:");
    world = await seedSplitWorld(db, seeded);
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
      // the approval was signed under the seeded lane's version: this one is a different file
      laneConfigVersion: undefined as never,
    };
    // the approver's entry, as `release approver export` prints it
    const [a] = new LaneConfig({ attest: seeded }).listApprovers(world.orgId);
    const facts = seeded.pinnedApprover(world.orgId, a!.id)!;
    entry = {
      name: "rel0",
      id: facts.id,
      forge_login: "releaser0",
      kind: "ed25519",
      public_key: facts.publicKey,
      public_key_sha256: sha256Hex(facts.publicKey),
    };
  });
  afterEach(() => {
    seeded.close();
    empty.close();
    db.close();
  });

  const verdict = (attest: AttestationStore, env: Record<string, string>) =>
    createApprovalVerifier(db, {
      trust: pinnedApprovalTrust(attest, parseEnvPins(env)),
    }).verify(subject, "release");

  test("an approval by an environment-pinned key counts with nothing pinned in the file", async () => {
    // control: the file knows no approver, so nothing counts
    expect(await verdict(empty, {})).toMatchObject({ approved: false });
    expect(
      await verdict(empty, {
        TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]),
        TURNTABLE_RELEASE_APPROVAL_POLICY: JSON.stringify({ required: 1 }),
      }),
    ).toMatchObject({ approved: true });
    // with no policy variable the built-in strict policy asks for two people
    expect(
      await verdict(empty, { TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]) }),
    ).toMatchObject({ approved: false, required: 2 });
  });

  test("the policy variable sets how many approvals count, and takes author_may_approve", async () => {
    const env = { TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]) };
    const strict = JSON.stringify({ required: 2 });
    expect(
      await verdict(empty, { ...env, TURNTABLE_RELEASE_APPROVAL_POLICY: strict }),
    ).toMatchObject({ approved: false, required: 2 });
    const author = JSON.stringify({ required: 1, author_may_approve: true, key_policy: "any" });
    expect(
      await verdict(empty, { ...env, TURNTABLE_RELEASE_APPROVAL_POLICY: author }),
    ).toMatchObject({ approved: true });
  });

  test("a fingerprint that is not the key's stops the boot with a clear error", () => {
    const bad = { ...entry, public_key_sha256: "0".repeat(64) };
    const env = { TURNTABLE_RELEASE_APPROVERS: JSON.stringify([bad]) };
    expect(() => parseEnvPins(env)).toThrow(
      /public_key_sha256 is not the sha256 of its public_key/,
    );
    // and the lane's own config reader refuses it, before anything starts
    expect(() =>
      releaseConfigFromEnv({
        TURNTABLE_RELEASE_MASTER_KEY_FILE: "/nonexistent",
        TURNTABLE_RELEASE_DATA_DIR: "/tmp/lane",
        TURNTABLE_RELEASE_GITHUB_TOKEN: "x",
        TURNTABLE_RELEASE_ARTIFACT_DIR: "/tmp/a",
        TURNTABLE_RELEASE_BUILDER_ID: "https://ci.example.test",
        ...env,
      }),
    ).toThrow(/public_key_sha256/);
    // the error never carries the key
    try {
      parseEnvPins(env);
    } catch (e) {
      expect(String(e)).not.toContain(String(entry.public_key));
    }
    for (const [name, value] of [
      ["TURNTABLE_RELEASE_APPROVERS", "not json"],
      ["TURNTABLE_RELEASE_APPROVAL_POLICY", JSON.stringify({ required: 11 })],
      ["TURNTABLE_RELEASE_REPO_PINS", JSON.stringify({ "a/b": "not a repo" })],
    ] as const)
      expect(() => parseEnvPins({ [name]: value })).toThrow(name);
  });

  test("a change to the variables bumps the config version, and a restart does not", async () => {
    const env = parseEnvPins({ TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]) });
    const v0 = empty.configVersion();
    expect(await applyEnvPins({ pins: parseEnvPins({}), attest: empty, db })).toMatchObject({
      changed: false,
    });
    expect(empty.configVersion()).toBe(v0);
    expect(await applyEnvPins({ pins: env, attest: empty, db })).toMatchObject({ changed: true });
    const v1 = empty.configVersion();
    expect(v1).toBeGreaterThan(v0);
    expect(await applyEnvPins({ pins: env, attest: empty, db })).toMatchObject({ changed: false });
    expect(empty.configVersion()).toBe(v1);
    const policy = parseEnvPins({
      TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]),
      TURNTABLE_RELEASE_APPROVAL_POLICY: JSON.stringify({ required: 1 }),
    });
    expect((await applyEnvPins({ pins: policy, attest: empty, db })).changed).toBe(true);
    expect(empty.configVersion()).toBeGreaterThan(v1);
  });

  test("a repository pin is written at boot, and an unknown project stops it", async () => {
    const pins = parseEnvPins({
      TURNTABLE_RELEASE_REPO_PINS: JSON.stringify({ [`${world.orgSlug}/web`]: "Acme/Web" }),
    });
    await applyEnvPins({ pins, attest: empty, db });
    expect(empty.pinnedRepo(world.orgId, world.projectId)).toBe("acme/web");
    const unknown = parseEnvPins({ TURNTABLE_RELEASE_REPO_PINS: JSON.stringify({ "x/y": "a/b" }) });
    await expect(applyEnvPins({ pins: unknown, attest: empty, db })).rejects.toThrow(/project/);
  });

  test("a revoke over the channel denies an environment key, and it stays revoked", async () => {
    const pins = parseEnvPins({ TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]) });
    const cfg = new LaneConfig({ attest: empty, envApprovers: () => pins.approvers });
    expect(cfg.listApprovers(world.orgId)).toMatchObject([{ source: "env", revoked: false }]);
    expect(cfg.revokeApprover(world.orgId, String(entry.id))).toBe(true);
    expect(cfg.listApprovers(world.orgId)).toMatchObject([{ source: "env", revoked: true }]);
    const trust = pinnedApprovalTrust(empty, pins);
    expect(await createApprovalVerifier(db, { trust }).verify(subject, "release")).toMatchObject({
      approved: false,
    });
  });

  test("a pin from the main database is refused when its facts are not the ones confirmed", () => {
    const row = { forgeLogin: "releaser0", attested: false, aaguid: null };
    expect(() => assertPinFacts(row, { forgeLogin: "Releaser0", attested: false })).not.toThrow();
    expect(() =>
      assertPinFacts({ ...row, forgeLogin: "bob" }, { forgeLogin: "releaser0", attested: false }),
    ).toThrow(LaneConfigError);
    expect(() =>
      assertPinFacts({ ...row, attested: true }, { forgeLogin: "releaser0", attested: false }),
    ).toThrow(LaneConfigError);
    expect(() =>
      assertPinFacts(
        { ...row, aaguid: "2fc0579f-8113-47ea-b116-bb5a8db9202a" },
        { forgeLogin: "releaser0", attested: false },
      ),
    ).toThrow(LaneConfigError);
  });

  test("`release approver export` prints an entry the lane accepts, from the key itself", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-export-"));
    try {
      const k = generateEd25519();
      writeFileSync(join(dir, "k.pem"), k.privatePem, { mode: 0o600 });
      const p = Bun.spawn(
        [
          "bun",
          "run",
          MAIN,
          "release",
          "approver",
          "export",
          "--name",
          "solo",
          "--key",
          join(dir, "k.pem"),
        ],
        { env: { PATH: process.env.PATH ?? "", HOME: dir }, stdout: "pipe", stderr: "pipe" },
      );
      const out = (await new Response(p.stdout).text()).trim();
      const err = await new Response(p.stderr).text();
      expect(await p.exited, err).toBe(0);
      const printed = JSON.parse(out) as Record<string, string>;
      expect(printed.public_key).toBe(k.publicSpki);
      expect(printed.public_key_sha256).toBe(sha256Hex(k.publicSpki));
      expect(out).not.toContain("PRIVATE");
      const pins = parseEnvPins({ TURNTABLE_RELEASE_APPROVERS: JSON.stringify([printed]) });
      expect(pins.approvers).toMatchObject([{ id: "solo", person: "solo", kind: "ed25519" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
