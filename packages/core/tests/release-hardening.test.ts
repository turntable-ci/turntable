// Release lane hardening (#1020): the channel cannot change or remove a co-signing key or add a
// repository pin when the environment owns them, lane publish secrets can come from the release
// service's own variables, and approver pins and policies can be scoped to one org.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519 } from "../src/approvals/keys";
import { createApprovalVerifier, type ApprovalSubject } from "../src/approvals/verifier";
import { type Db, openDatabase } from "../src/db";
import { checkReleaseSplit } from "../src/release/doctor";
import { pinnedApprovalTrust } from "../src/release/approver-trust";
import { AttestationStore } from "../src/release/attest";
import { startChannel, type RunningChannel } from "../src/release/channel";
import { createLaneConfigClient } from "../src/release/channel-client";
import { LaneConfig, LaneConfigError } from "../src/release/config";
import { cosignKeyId } from "../src/release/cosign";
import { listAudit } from "../src/db/repos";
import { parseEnvPins, sha256Hex, EnvPinError } from "../src/release/env-pins";
import { applyEnvPins } from "../src/release/env-pins-apply";
import {
  envSecretNames,
  EnvSecrets,
  publishCredentials,
  takeEnvSecrets,
} from "../src/release/env-secrets";
import { manifestSha256 } from "../src/release/manifest";
import type { ReleaseProxy } from "../src/release/proxy";
import { SecretVault } from "../src/secrets/vault";
import { seedWorld, type Tenant } from "./ops-helpers";
import { seedSplitWorld, SPLIT_ARTIFACT, SPLIT_BYTES, SPLIT_SHA } from "./helpers/split-seed";
import type { SplitWorld } from "./helpers/split-seed";

const pem = (): string =>
  generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .publicKey.export({ type: "spki", format: "pem" })
    .toString();
const cosign = (name: string, signs = "manifest.json", over: Record<string, unknown> = {}) => ({
  name,
  public_key_pem: pem(),
  signs,
  output_name: `${signs}.sig`,
  format: "detached-der-p256-sha256",
  ...over,
});
// built at runtime so no secret-like literal sits in the repository
const NPM_VALUE = ["npm", randomBytes(12).toString("hex")].join("_");

describe("the config channel and the lane's pins", () => {
  let db: Db;
  let a: Tenant;
  let b: Tenant;
  let attest: AttestationStore;
  let channel: RunningChannel;
  let dir: string;
  let client: ReturnType<typeof createLaneConfigClient>;
  let lane: LaneConfig;

  async function start(o: { repoPinsFromEnv?: boolean } = {}): Promise<void> {
    const configKey = randomBytes(32).toString("hex");
    lane = new LaneConfig({
      attest,
      db,
      vault: new SecretVault({ db, masterKey: randomBytes(32), lane: "release" }),
      ...o,
    });
    const sock = join(dir, "c.sock");
    channel = await startChannel({
      db,
      proxy: {} as ReleaseProxy,
      key: randomBytes(32).toString("hex"),
      config: { key: configKey, lane },
      listen: { unix: sock },
    });
    client = createLaneConfigClient({ target: { unix: sock }, key: configKey });
  }
  const scope = (t: Tenant) => ({ orgId: t.orgId, projectId: t.projectId });

  beforeEach(async () => {
    ({ db, a, b } = await seedWorld());
    attest = new AttestationStore(":memory:");
    dir = mkdtempSync(join(tmpdir(), "tt-hard-"));
  });
  afterEach(() => {
    channel?.stop();
    attest.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("main with the config key cannot overwrite or remove a pinned co-sign key", async () => {
    await start();
    const first = cosign("release");
    // adding a key that does not exist yet is allowed
    expect(await client.call("cosign_set", { ...scope(a), key: first })).toMatchObject({
      ok: true,
    });
    const before = attest.cosignKeys(a.orgId, a.projectId);
    // overwriting it, with another key or the same one, is the lane's own CLI
    for (const key of [cosign("release"), first]) {
      expect(await client.call("cosign_set", { ...scope(a), key })).toMatchObject({
        ok: false,
        reason: "lane_cli_only",
      });
    }
    expect(await client.call("cosign_remove", { ...scope(a), name: "release" })).toMatchObject({
      ok: false,
      reason: "lane_cli_only",
    });
    expect(attest.cosignKeys(a.orgId, a.projectId)).toEqual(before);
    // a name that does not exist can still be added, and removing nothing removes nothing
    expect(
      await client.call("cosign_set", { ...scope(a), key: cosign("second", "other.json") }),
    ).toMatchObject({ ok: true });
    expect(await client.call("cosign_remove", { ...scope(a), name: "nothing" })).toMatchObject({
      ok: true,
      result: { removed: false },
    });
  });

  test("a key pinned from the environment wins and neither the channel nor the CLI changes it", async () => {
    const pinned = cosign("release");
    // the lane's file has an older key of that name, which the environment replaces
    attest.setCosignKey(a.orgId, a.projectId, cosign("release"), 0);
    const pins = parseEnvPins({
      TURNTABLE_RELEASE_COSIGN_KEYS: JSON.stringify({
        [a.slug]: {
          [a.projectSlug]: [{ ...pinned, key_id: cosignKeyId(pinned.public_key_pem) }],
        },
      }),
    });
    await applyEnvPins({ pins, attest, db });
    await start();
    expect(attest.cosignKeys(a.orgId, a.projectId)).toMatchObject([
      { name: "release", public_key_pem: pinned.public_key_pem.trim() },
    ]);
    expect(await client.call("cosign_set", { ...scope(a), key: cosign("release") })).toMatchObject({
      ok: false,
      reason: "lane_cli_only",
    });
    expect(lane.listCosignKeys(a.orgId, a.projectId)).toHaveLength(1);
    expect(() => lane.setCosignKey(a.orgId, a.projectId, cosign("release"))).toThrow(
      LaneConfigError,
    );
    expect(() => lane.removeCosignKey(a.orgId, a.projectId, "release")).toThrow(LaneConfigError);
    // another project of another org is not affected
    expect(attest.cosignKeys(b.orgId, b.projectId)).toEqual([]);
  });

  test("a wrong key_id, an unknown project and a duplicate name stop the boot", async () => {
    const k = cosign("release");
    const env = (v: unknown) => ({ TURNTABLE_RELEASE_COSIGN_KEYS: JSON.stringify(v) });
    expect(() =>
      parseEnvPins(env({ [a.slug]: { [a.projectSlug]: [{ ...k, key_id: "0".repeat(16) }] } })),
    ).toThrow(/key_id/);
    expect(() => parseEnvPins(env({ [a.slug]: { [a.projectSlug]: [k, k] } }))).toThrow(/duplicate/);
    const unknown = parseEnvPins(env({ [a.slug]: { nope: [k] } }));
    await expect(applyEnvPins({ pins: unknown, attest, db })).rejects.toThrow(EnvPinError);
  });

  test("the first repo pin over the channel is refused when the environment pins repositories", async () => {
    await start({ repoPinsFromEnv: true });
    expect(await client.call("pin_repo", { ...scope(a), repo: "acme/web" })).toMatchObject({
      ok: false,
      reason: "lane_cli_only",
    });
    expect(attest.pinnedRepo(a.orgId, a.projectId)).toBeUndefined();
    // the environment's own pin is written by the boot, and the lane CLI still works
    const pins = parseEnvPins({
      TURNTABLE_RELEASE_REPO_PINS: JSON.stringify({ [`${a.slug}/${a.projectSlug}`]: "acme/web" }),
    });
    await applyEnvPins({ pins, attest, db });
    expect(attest.pinnedRepo(a.orgId, a.projectId)).toBe("acme/web");
  });

  test("without the environment pins, the first repo pin over the channel still works", async () => {
    await start();
    expect(await client.call("pin_repo", { ...scope(a), repo: "acme/web" })).toMatchObject({
      ok: true,
    });
  });

  test("a lane secret from the environment wins, and the channel cannot overwrite it", async () => {
    const target = {
      kind: "npm",
      mode: "strict",
      package: "@acme/web",
      artifact: "web-1.0.0.tgz",
      secret: "NPM_TOKEN",
      accept_long_lived_token: true,
    };
    const parsed = takeEnvSecrets({
      TURNTABLE_RELEASE_SECRETS: JSON.stringify({
        [a.slug]: {
          [a.projectSlug]: { NPM_TOKEN: { value: NPM_VALUE, hosts: ["registry.npmjs.org"] } },
        },
      }),
    });
    const envSecrets = await EnvSecrets.resolve(db, parsed);
    lane = new LaneConfig({
      attest,
      db,
      vault: new SecretVault({ db, masterKey: randomBytes(32), lane: "release" }),
      envSecrets,
    });
    lane.setTarget(a.orgId, a.projectId, "npm", target as never);
    await expect(lane.setSecret(a.orgId, a.projectId, "NPM_TOKEN", "x", "a")).rejects.toThrow(
      /own variables/,
    );
    expect((await lane.snapshot(a.orgId, a.projectId)).targets[0]).toMatchObject({
      has_credential: true,
    });
    // org b has no such secret
    expect(envSecrets.has(b.orgId, b.projectId, "NPM_TOKEN")).toBe(false);
  });
});

describe("lane secrets from the release service's variables", () => {
  const single = (name: string, extra: Record<string, string> = {}): Record<string, string> => ({
    [`TURNTABLE_RELEASE_SECRET_${name}`]: NPM_VALUE,
    [`TURNTABLE_RELEASE_SECRET_${name}_HOSTS`]: "registry.npmjs.org, GHCR.io",
    [`TURNTABLE_RELEASE_SECRET_${name}_SCOPE`]: "acme",
    ...extra,
  });

  test("both forms are read and removed from the environment, and errors never echo a value", () => {
    const env: Record<string, string | undefined> = {
      TURNTABLE_RELEASE_SECRETS: JSON.stringify({
        acme: { web: { NPM_TOKEN: { value: NPM_VALUE, hosts: ["registry.npmjs.org"] } } },
      }),
      ...single("REGISTRY_TOKEN"),
      OTHER: "kept",
    };
    expect(envSecretNames(env)).toEqual([
      "TURNTABLE_RELEASE_SECRET_REGISTRY_TOKEN",
      "acme/web/NPM_TOKEN",
    ]);
    const p = takeEnvSecrets(env);
    expect(env).toEqual({ OTHER: "kept" });
    expect([...p.scoped.keys()]).toEqual(["acme/web/NPM_TOKEN"]);
    expect(p.single.get("REGISTRY_TOKEN")).toMatchObject({
      hosts: ["registry.npmjs.org", "ghcr.io"],
      scope: "acme",
    });
    try {
      takeEnvSecrets({ TURNTABLE_RELEASE_SECRETS: `{"a":${NPM_VALUE}` });
      throw new Error("expected");
    } catch (e) {
      expect(String(e)).not.toContain(NPM_VALUE);
    }
  });

  test("a secret without hosts, or the per-secret form without hosts or a scope, stops the boot", () => {
    const bad = (env: Record<string, string>): string => {
      try {
        takeEnvSecrets({ ...env });
      } catch (e) {
        return String(e);
      }
      return "";
    };
    const noHosts = JSON.stringify({
      acme: { web: { NPM_TOKEN: { value: NPM_VALUE, hosts: [] } } },
    });
    expect(bad({ TURNTABLE_RELEASE_SECRETS: noHosts })).toContain("at least one host");
    const plain = JSON.stringify({ acme: { web: { NPM_TOKEN: NPM_VALUE } } });
    expect(bad({ TURNTABLE_RELEASE_SECRETS: plain })).toContain("{value, hosts}");
    const e1 = single("NPM_TOKEN");
    delete e1.TURNTABLE_RELEASE_SECRET_NPM_TOKEN_HOSTS;
    expect(bad(e1)).toContain("_HOSTS");
    const e2 = single("NPM_TOKEN");
    delete e2.TURNTABLE_RELEASE_SECRET_NPM_TOKEN_SCOPE;
    expect(bad(e2)).toContain("_SCOPE");
    for (const m of [bad(e1), bad(e2), bad({ TURNTABLE_RELEASE_SECRETS: noHosts })])
      expect(m).not.toContain(NPM_VALUE);
  });

  test("a lower-case per-secret name is read as the same name; both spellings together stop the boot", () => {
    const p = takeEnvSecrets(single("npm_token"));
    expect([...p.single.keys()]).toEqual(["NPM_TOKEN"]);
    expect(() => takeEnvSecrets({ ...single("NPM_TOKEN"), ...single("npm_token") })).toThrow(
      /twice/,
    );
  });

  test("the secret goes only to the hosts the environment pinned; the vault serves the rest", async () => {
    const { db, a } = await seedWorld();
    const vault = new SecretVault({ db, masterKey: randomBytes(32), lane: "release" });
    const env = new EnvSecrets(
      new Map([
        [
          `${a.orgId}/${a.projectId}/NPM_TOKEN`,
          { value: NPM_VALUE, hosts: ["registry.npmjs.org"] },
        ],
      ]),
    );
    const src = publishCredentials({ vault, env, db });
    const req = {
      orgId: a.orgId,
      projectId: a.projectId,
      name: "NPM_TOKEN",
      tag: "v1",
      requestId: "r1",
    };
    expect(
      await src.usePublishCredential({ ...req, destination: "registry.npmjs.org" }),
    ).toMatchObject({ ok: true, value: NPM_VALUE });
    expect(await src.usePublishCredential({ ...req, destination: "evil.example" })).toEqual({
      ok: false,
      reason: "destination_not_allowed",
    });
    // a name the environment does not hold falls through to the vault, which has nothing
    expect(
      await src.usePublishCredential({ ...req, name: "OTHER", destination: "registry.npmjs.org" }),
    ).toMatchObject({ ok: false, reason: "no_match" });
    db.close();
  });

  test("main adds a target on its own host naming the secret: the lane refuses and audits the name", async () => {
    const { db, a } = await seedWorld();
    const attest = new AttestationStore(":memory:");
    // what a compromised main can do over the channel: a target on its own host naming the secret
    attest.setPublishTarget(
      a.orgId,
      a.projectId,
      "img",
      {
        kind: "oci-image",
        mode: "strict",
        registry: "evil.example",
        image: "evil.example/x",
        secret: "NPM_TOKEN",
      } as never,
      0,
    );
    const src = publishCredentials({
      vault: new SecretVault({ db, masterKey: randomBytes(32), lane: "release" }),
      db,
      env: new EnvSecrets(
        new Map([
          [`${a.orgId}/${a.projectId}/NPM_TOKEN`, { value: NPM_VALUE, hosts: ["ghcr.io"] }],
        ]),
      ),
    });
    const r = await src.usePublishCredential({
      orgId: a.orgId,
      projectId: a.projectId,
      name: "NPM_TOKEN",
      tag: "v1",
      requestId: "r1",
      destination: "evil.example",
    });
    expect(r).toEqual({ ok: false, reason: "destination_not_allowed" });
    const audit = JSON.stringify(await listAudit(db, { orgId: a.orgId, projectId: a.projectId }));
    expect(audit).toContain("destination_not_allowed");
    expect(audit).toContain("NPM_TOKEN");
    expect(audit).not.toContain(NPM_VALUE);
    attest.close();
    db.close();
  });

  test("a per-secret value is scoped: another org, and another project of a project scope, get nothing", async () => {
    const { db, a, b } = await seedWorld();
    const parsed = takeEnvSecrets(
      single("NPM_TOKEN", { TURNTABLE_RELEASE_SECRET_NPM_TOKEN_SCOPE: a.slug }),
    );
    const env = await EnvSecrets.resolve(db, parsed);
    expect(env.has(a.orgId, a.projectId, "NPM_TOKEN")).toBe(true);
    expect(env.has(b.orgId, b.projectId, "NPM_TOKEN")).toBe(false);
    const proj = await EnvSecrets.resolve(
      db,
      takeEnvSecrets(
        single("NPM_TOKEN", {
          TURNTABLE_RELEASE_SECRET_NPM_TOKEN_SCOPE: `${a.slug}/${a.projectSlug}`,
        }),
      ),
    );
    expect(proj.has(a.orgId, a.projectId, "NPM_TOKEN")).toBe(true);
    expect(proj.has(a.orgId, "another-project", "NPM_TOKEN")).toBe(false);
    await expect(
      EnvSecrets.resolve(
        db,
        takeEnvSecrets(single("NPM_TOKEN", { TURNTABLE_RELEASE_SECRET_NPM_TOKEN_SCOPE: "nope" })),
      ),
    ).rejects.toThrow(/_SCOPE/);
    db.close();
  });

  test("an empty repo pin variable still counts as set", () => {
    expect(parseEnvPins({ TURNTABLE_RELEASE_REPO_PINS: "{}" }).repoPinsSet).toBe(true);
    expect(parseEnvPins({}).repoPinsSet).toBe(false);
  });

  test("the release doctor names the secrets that come from the environment, never a value", async () => {
    const mkI = (env: Record<string, string>) =>
      ({
        env: { TURNTABLE_RELEASE_DATA_DIR: "/nope", ...env },
        fs: { stat: () => undefined, writable: () => false },
      }) as never;
    const find = async (env: Record<string, string>) =>
      (await checkReleaseSplit(mkI(env))).find((x) => x.id === "release_secrets_env");
    const c = await find(single("NPM_TOKEN"));
    expect(c).toMatchObject({ status: "pass" });
    expect(JSON.stringify(c)).toContain("TURNTABLE_RELEASE_SECRET_NPM_TOKEN");
    expect(JSON.stringify(c)).not.toContain(NPM_VALUE);
    // a secret without hosts fails, and sharing the main service's key environment warns
    const e = single("NPM_TOKEN");
    delete e.TURNTABLE_RELEASE_SECRET_NPM_TOKEN_HOSTS;
    expect(await find(e)).toMatchObject({ status: "fail" });
    expect(await find({ ...single("NPM_TOKEN"), TURNTABLE_MASTER_KEY: "x" })).toMatchObject({
      status: "warn",
    });
  });
});

describe("approver pins and policies scoped per org", () => {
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
      laneConfigVersion: undefined as never,
    };
    const [x] = new LaneConfig({ attest: seeded }).listApprovers(world.orgId);
    const facts = seeded.pinnedApprover(world.orgId, x!.id)!;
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

  const verdict = (env: Record<string, string>, orgIds: [string, string][]) =>
    createApprovalVerifier(db, {
      trust: pinnedApprovalTrust(empty, parseEnvPins(env), new Map(orgIds)),
    }).verify(subject, "release");

  test("an approver pinned for one org cannot approve another org's release", async () => {
    const policy = JSON.stringify({ required: 1 });
    const own = {
      TURNTABLE_RELEASE_APPROVERS: JSON.stringify({ mine: [entry] }),
      TURNTABLE_RELEASE_APPROVAL_POLICY: policy,
    };
    expect(await verdict(own, [["mine", world.orgId]])).toMatchObject({ approved: true });
    // the same key pinned for another org does not count here
    expect(
      await verdict({ ...own, TURNTABLE_RELEASE_APPROVERS: JSON.stringify({ theirs: [entry] }) }, [
        ["theirs", "org_other"],
        ["mine", world.orgId],
      ]),
    ).toMatchObject({ approved: false });
    // an unscoped list still applies to every org
    expect(
      await verdict(
        {
          TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]),
          TURNTABLE_RELEASE_APPROVAL_POLICY: policy,
        },
        [],
      ),
    ).toMatchObject({ approved: true });
  });

  test("a policy scoped to another org does not relax this org's policy", async () => {
    const keys = JSON.stringify([entry]);
    const scoped = JSON.stringify({ theirs: { required: 1 } });
    expect(
      await verdict(
        { TURNTABLE_RELEASE_APPROVERS: keys, TURNTABLE_RELEASE_APPROVAL_POLICY: scoped },
        [["theirs", "org_other"]],
      ),
    ).toMatchObject({ approved: false, required: 2 });
    expect(
      await verdict(
        { TURNTABLE_RELEASE_APPROVERS: keys, TURNTABLE_RELEASE_APPROVAL_POLICY: scoped },
        [["theirs", world.orgId]],
      ),
    ).toMatchObject({ approved: true });
  });

  test("a scoped org that does not exist stops the boot, and scoping moves the digest", async () => {
    const pins = parseEnvPins({ TURNTABLE_RELEASE_APPROVERS: JSON.stringify({ ghost: [entry] }) });
    await expect(applyEnvPins({ pins, attest: empty, db })).rejects.toThrow(/org slug/);
    const real = parseEnvPins({
      TURNTABLE_RELEASE_APPROVERS: JSON.stringify({ [world.orgSlug]: [entry] }),
    });
    const res = await applyEnvPins({ pins: real, attest: empty, db });
    expect(res.orgIds.get(world.orgSlug)).toBe(world.orgId);
    expect(real.digest).not.toBe(parseEnvPins({}).digest);
    void generateEd25519;
  });
});
