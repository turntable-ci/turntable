// Instance administration from a GitHub web session (#902): a login on `instance_admin_logins`
// opens the instance settings and providers with the session alone, writes need a passkey
// step-up, everyone else is refused, and an org's own read of the inherited providers shows no
// operator detail. A software passkey signs the step-up; everything else is the real thing.
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import type { WebSessions } from "../src/auth/web-sessions";
import {
  addMember,
  createOrg,
  createUser,
  insertApprover,
  openDatabase,
  schema,
  type Db,
} from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { INSTANCE_SESSION_READ_OPS, INSTANCE_SESSION_STEP_UP_OPS } from "../src/ops/step-up";
import { createProvider } from "../src/scheduler/providers";
import { providerFacts } from "../src/scheduler/provider-inventory";
import { parseSandboxSizes } from "../src/scheduler/sandbox-size";
import { settingsRegistry } from "../src/settings/definitions";
import { createSettingsRuntime } from "../src/settings/resolve";

const RP = { rpId: "ci.example.test", origins: ["https://ci.example.test"] };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
// Built at runtime: a fake key that must never show up in an org's response.
const FAKE_KEY = ["dtn", "fake", "key", "0123456789abcdef"].join("_");

function passkey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = randomBytes(32);
  let counter = 0;
  return {
    credentialId: credentialId.toString("base64url"),
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    assert(challenge: string) {
      counter += 1;
      const clientData = Buffer.from(
        JSON.stringify({ type: "webauthn.get", challenge, origin: RP.origins[0] }),
      );
      const c = Buffer.alloc(4);
      c.writeUInt32BE(counter);
      const authData = Buffer.concat([sha256(RP.rpId), Buffer.from([0x05]), c]);
      const sig = createSign("sha256")
        .update(Buffer.concat([authData, sha256(clientData)]))
        .sign(privateKey as KeyObject);
      return {
        credential_id: credentialId.toString("base64url"),
        client_data_json: clientData.toString("base64url"),
        authenticator_data: authData.toString("base64url"),
        signature: sig.toString("base64url"),
      };
    },
  };
}

const opened: Db[] = [];
afterAll(() => {
  for (const db of opened) db.close();
});

const ALICE = "cookie-alice-aaaaaaaaaaaaaaaaaaa";
const ALICE2 = "cookie-alice2-aaaaaaaaaaaaaaaaaa";
const BOB = "cookie-bob-aaaaaaaaaaaaaaaaaaaaa";

async function harness(adminLogins: string | null = "alice") {
  const db = openDatabase(":memory:");
  opened.push(db);
  const tenant = await createOrg(db, { slug: "tenant", name: "Tenant" });
  const other = await createOrg(db, { slug: "other", name: "Other" });
  const alice = await createUser(db, { displayName: "Alice" });
  const bob = await createUser(db, { displayName: "Bob" });
  for (const [u, id, login] of [
    [alice, "1001", "Alice"],
    [bob, "1002", "bob"],
  ] as const) {
    await db.run((h) =>
      h.orm.insert(schema.githubIdentities).values({ githubUserId: id, userId: u.id, login }),
    );
  }
  await addMember(db, { orgId: tenant.id }, { userId: alice.id, role: "owner" });
  await addMember(db, { orgId: other.id }, { userId: bob.id, role: "viewer" });
  const dev = passkey();
  await insertApprover(
    db,
    tenant.id,
    {
      person: "Alice",
      forgeLogin: "alice",
      githubUserId: "1001",
      kind: "webauthn",
      credentialId: dev.credentialId,
      publicKey: dev.spki,
      alg: "ES256",
      createdBy: "test",
    },
    Date.now(),
  );
  const live: Record<string, { userId: string; hash: string }> = {
    [ALICE]: { userId: alice.id, hash: "hash-one" },
    [ALICE2]: { userId: alice.id, hash: "hash-two" },
    [BOB]: { userId: bob.id, hash: "hash-bob" },
  };
  const config = { snapshot: "base-snap", apiKeyEnv: "TT_TEST_KEY" };
  const facts = providerFacts({
    provider: createProvider("daytona", config),
    config,
    configSource: "env",
    sizes: parseSandboxSizes(JSON.stringify({ classes: {} }), "test"),
    env: { TT_TEST_KEY: FAKE_KEY },
    health: { state: "ok", at: 1_700_000_000_000 },
    live: 7,
  });
  const env: DispatchEnv = {
    registry,
    db,
    sessions: { resolve: async (c: string) => live[c] } as unknown as WebSessions,
    webauthn: RP,
    settings: createSettingsRuntime(
      settingsRegistry,
      adminLogins === null ? {} : { TURNTABLE_INSTANCE_ADMIN_LOGINS: adminLogins },
    ),
    providerInventory: async () => [facts],
  };
  const as = (cookie: string, op: string, input: Record<string, unknown> = {}) =>
    dispatch(env, { kind: "session", cookie }, op, input);
  async function stepUp(input: Record<string, unknown>, cookie = ALICE) {
    const r = await as(cookie, "instance_step_up_challenge", {
      action: "instance_set_setting",
      input,
      passkey_org: "tenant",
    });
    if (!r.ok) throw new Error(`challenge refused: ${r.error.message}`);
    const out = r.output as {
      step_up_id: string;
      challenge: string;
      passkeys: { approver: string }[];
    };
    return {
      id: out.step_up_id,
      approver: out.passkeys[0]!.approver,
      signature: dev.assert(out.challenge),
    };
  }
  return { db, tenant, env, as, stepUp };
}

const reasonOf = (r: Awaited<ReturnType<typeof dispatch>>): unknown =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;
const SET = { key: "backup_keep", value: 5 };

describe("instance admin by GitHub login", () => {
  test("the session-eligible ops exist", () => {
    for (const n of [...INSTANCE_SESSION_READ_OPS, ...INSTANCE_SESSION_STEP_UP_OPS]) {
      expect(registry.get(n)?.auth.type, n).toBe("instance");
    }
  });

  test("a listed login (any case) reads settings, providers and whoami with the session alone", async () => {
    const h = await harness("ALICE, someone");
    for (const op of [
      "instance_list_providers",
      "instance_list_settings",
      "instance_sandbox_limits",
    ]) {
      expect((await h.as(ALICE, op)).ok, op).toBe(true);
    }
    expect((await h.as(ALICE, "instance_get_setting", { key: "backup_keep" })).ok).toBe(true);
    const who = await h.as(ALICE, "instance_whoami");
    expect(who.ok && (who.output as { name: string }).name).toBe("Alice");
  });

  test("any other session gets a 403 (forbidden), never an authentication prompt", async () => {
    const h = await harness();
    const r = await h.as(BOB, "instance_list_providers");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("forbidden");
    expect(reasonOf(r)).toBe("not_instance_admin");
    const w = await h.as(BOB, "instance_set_setting", SET);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.error.code).toBe("forbidden");
  });

  test("an empty list admits no session (the token holder bootstraps it)", async () => {
    for (const v of [null, ""]) {
      const h = await harness(v);
      const r = await h.as(ALICE, "instance_list_settings");
      expect(r.ok).toBe(false);
      expect(reasonOf(r)).toBe("not_instance_admin");
    }
  });

  test("an instance op outside settings and providers still needs the token", async () => {
    const h = await harness();
    for (const op of ["db_backup", "rotate_instance_token", "set_quotas", "create_org_token"]) {
      const r = await h.as(ALICE, op, {});
      expect(r.ok, op).toBe(false);
      if (!r.ok) expect(r.error.code, op).toBe("forbidden");
      expect(reasonOf(r), op).toBe("instance_token_required");
    }
  });

  test("a write without a step-up is refused with the step-up reason", async () => {
    const h = await harness();
    const r = await h.as(ALICE, "instance_set_setting", SET);
    expect(r.ok).toBe(false);
    expect(reasonOf(r)).toBe("step_up_required");
  });

  test("a write with a fresh step-up for exactly that input works once", async () => {
    const h = await harness();
    const su = await h.stepUp(SET);
    const ok = await h.as(ALICE, "instance_set_setting", { ...SET, step_up: su });
    expect(ok.ok).toBe(true);
    const again = await h.as(ALICE, "instance_set_setting", { ...SET, step_up: su });
    expect(again.ok).toBe(false);
    expect(reasonOf(again)).toBe("step_up_reused");
  });

  test("a step-up does not carry to other input or to another session", async () => {
    const h = await harness();
    const su = await h.stepUp(SET);
    const other = await h.as(ALICE, "instance_set_setting", {
      key: "backup_keep",
      value: 6,
      step_up: su,
    });
    expect(other.ok).toBe(false);
    expect(reasonOf(other)).toBe("step_up_wrong_action");
    const su2 = await h.stepUp(SET);
    const wrongSession = await h.as(ALICE2, "instance_set_setting", { ...SET, step_up: su2 });
    expect(wrongSession.ok).toBe(false);
  });

  test("the challenge is refused to a non-admin and for a foreign org", async () => {
    const h = await harness();
    const r = await h.as(BOB, "instance_step_up_challenge", {
      action: "instance_set_setting",
      input: SET,
      passkey_org: "other",
    });
    expect(r.ok).toBe(false);
    const f = await h.as(ALICE, "instance_step_up_challenge", {
      action: "instance_set_setting",
      input: SET,
      passkey_org: "other",
    });
    expect(f.ok).toBe(false);
    if (!f.ok) expect(f.error.code).toBe("not_found");
  });
});

describe("list_providers (org)", () => {
  test("an org member sees the inherited providers with no operator detail or credential", async () => {
    const h = await harness();
    for (const cookie of [ALICE, BOB]) {
      const r = await h.as(cookie, "get_org_providers");
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const text = JSON.stringify(r.output);
      expect(text).not.toContain(FAKE_KEY);
      for (const k of ["live_sandboxes", "auth_methods", "setting_key", "config_source"]) {
        expect(text).not.toContain(k);
      }
      const p = (r.output as { providers: Record<string, unknown>[] }).providers;
      expect(p).toHaveLength(1);
      expect(p[0]!.inherited).toBe(true);
      expect(p[0]!.auth_state).toBe("set");
    }
  });
});
