// Org owners set pr_approval_label from the web (#684): setting needs a passkey step-up bound to
// the exact input, clearing needs only the session, tokens and agents are refused, MCP does not
// list the ops, the value is validated and an env or toml lock holds.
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
  createProject,
  createUser,
  insertApprover,
  listAudit,
  openDatabase,
  schema,
} from "../src/db";
import type { Db } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { loadSettingsRuntime } from "../src/settings/boot";
import { settingsRegistry } from "../src/settings/definitions";
import { resolveSetting } from "../src/settings/resolve";
import { mcpTools } from "../src/ops/mcp";
import { mintToken } from "./ops-helpers";

const RP = { rpId: "ci.example.test", origins: ["https://ci.example.test"] };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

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
afterAll(async () => {
  for (const db of opened) await db.close();
});

const rt = (toml?: string) =>
  loadSettingsRuntime({
    registry: settingsRegistry,
    env: {},
    config: toml === undefined ? undefined : "turntable.toml",
    read: () => toml ?? "",
  });

async function harness(settings = rt()) {
  const db = openDatabase(":memory:");
  opened.push(db);
  const org = await createOrg(db, { slug: "tenant", name: "Tenant" });
  const dev = passkey();
  const user = await createUser(db, { displayName: "owner" });
  await db.run((h) =>
    h.orm
      .insert(schema.githubIdentities)
      .values({ githubUserId: "1001", userId: user.id, login: "owner" }),
  );
  await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  await addMember(db, { orgId: org.id }, { userId: user.id, role: "owner" });
  const ownerApprover = await insertApprover(
    db,
    org.id,
    {
      person: "owner",
      forgeLogin: "owner",
      githubUserId: "1001",
      kind: "webauthn",
      credentialId: dev.credentialId,
      publicKey: dev.spki,
      alg: "ES256",
      createdBy: "test",
    },
    Date.now(),
  );
  const adminDev = passkey();
  const adminUser = await createUser(db, { displayName: "admin" });
  await db.run((h) =>
    h.orm
      .insert(schema.githubIdentities)
      .values({ githubUserId: "1002", userId: adminUser.id, login: "admin" }),
  );
  await addMember(db, { orgId: org.id }, { userId: adminUser.id, role: "admin" });
  await insertApprover(
    db,
    org.id,
    {
      person: "admin",
      forgeLogin: "admin",
      githubUserId: "1002",
      kind: "webauthn",
      credentialId: adminDev.credentialId,
      publicKey: adminDev.spki,
      alg: "ES256",
      createdBy: "test",
    },
    Date.now(),
  );
  const sessions = {
    resolve: async (c: string) =>
      c === "cookie-owner-aaaaaaaaaaaaaaaaaaaa"
        ? { userId: user.id, hash: "hash-owner" }
        : c === "cookie-admin-aaaaaaaaaaaaaaaaaaaa"
          ? { userId: adminUser.id, hash: "hash-admin" }
          : undefined,
  } as unknown as WebSessions;
  const env = {
    registry,
    db,
    sessions,
    webauthn: RP,
    settings,
    allowInstance: true,
    githubUsers: { idOfLogin: async (l: string) => `gh-${l.toLowerCase()}` },
  } as DispatchEnv;
  const instance = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
  const owner = (op: string, input: Record<string, unknown> = {}) =>
    dispatch(env, { kind: "session", cookie: "cookie-owner-aaaaaaaaaaaaaaaaaaaa" }, op, {
      org: "tenant",
      project: "app",
      ...input,
    });
  const asInstance = (op: string, input: Record<string, unknown> = {}) =>
    dispatch(env, { kind: "bearer", token: instance }, op, input);
  const admin = (op: string, input: Record<string, unknown> = {}) =>
    dispatch(env, { kind: "session", cookie: "cookie-admin-aaaaaaaaaaaaaaaaaaaa" }, op, {
      org: "tenant",
      project: "app",
      ...input,
    });
  const token = async (
    role: "release_operator" | "operator" | "reader",
    kind?: "agent" | "person",
  ) => (await mintToken(db, { orgId: org.id }, role, kind ? { kind } : {})).secret;
  const asToken = (secret: string, op: string, input: Record<string, unknown> = {}) =>
    dispatch(env, { kind: "bearer", token: secret }, op, { project: "app", ...input });
  async function stepUp(input: Record<string, unknown>) {
    const r = await owner("session_step_up_challenge", {
      action: "set_pr_approval_label",
      input: { org: "tenant", project: "app", ...input },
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
  // The admin holds a registered passkey and a valid step-up bound to the exact input, so only the
  // owner-only role check can refuse the set.
  async function adminStepUp(input: Record<string, unknown>) {
    const r = await admin("session_step_up_challenge", {
      action: "set_pr_approval_label",
      input: { org: "tenant", project: "app", ...input },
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
      signature: adminDev.assert(out.challenge),
    };
  }
  const project = async () =>
    (await db.run((h) => h.orm.select().from(schema.projects))).find((p) => p.slug === "app")!;
  const effective = async () =>
    (
      await resolveSetting(settings, db, "pr_approval_label", {
        orgId: org.id,
        orgSlug: "tenant",
        projectId: (await project()).id,
        projectSlug: "app",
      })
    ).value;
  return {
    db,
    org,
    owner,
    admin,
    adminStepUp,
    asInstance,
    token,
    asToken,
    stepUp,
    effective,
    dev,
    ownerApprover,
  };
}

const reasonOf = (r: Awaited<ReturnType<typeof dispatch>>): unknown =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;

const LABEL = { label: "ci:approved" };

describe("set_pr_approval_label", () => {
  test("an owner session with a step-up sets the label, audited", async () => {
    const h = await harness();
    const su = await h.stepUp(LABEL);
    const r = await h.owner("set_pr_approval_label", { ...LABEL, step_up: su });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(r.ok && r.output).toMatchObject({ label: "ci:approved", source: "db", locked: false });
    expect(await h.effective()).toBe("ci:approved");
    const audit = await listAudit(h.db, { orgId: h.org.id }, { limit: 20 });
    expect(audit.map((a) => a.op)).toContain("pr_approval_label.set");
    expect(audit.map((a) => a.op)).toContain("setting_changed");
    const g = await h.owner("get_pr_approval_label");
    expect(g.ok && g.output).toMatchObject({ label: "ci:approved", source: "db" });
  });

  test("setting without a step-up is refused", async () => {
    const h = await harness();
    const r = await h.owner("set_pr_approval_label", LABEL);
    expect(!r.ok && r.error.code).toBe("forbidden");
    expect(reasonOf(r)).toBe("step_up_required");
    expect(await h.effective()).toBe("");
  });

  test("a step-up for another label does not carry over", async () => {
    const h = await harness();
    const su = await h.stepUp({ label: "other" });
    const r = await h.owner("set_pr_approval_label", { ...LABEL, step_up: su });
    expect(reasonOf(r)).toBe("step_up_wrong_action");
    expect(await h.effective()).toBe("");
  });

  test("clearing needs only the session and turns label approval off", async () => {
    const h = await harness();
    const su = await h.stepUp(LABEL);
    expect((await h.owner("set_pr_approval_label", { ...LABEL, step_up: su })).ok).toBe(true);
    const r = await h.owner("set_pr_approval_label", { label: "" });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(await h.effective()).toBe("");
  });

  test("an org token of any role is refused", async () => {
    const h = await harness();
    for (const role of ["release_operator", "operator", "reader"] as const) {
      const t = await h.token(role);
      for (const op of ["set_pr_approval_label", "get_pr_approval_label"]) {
        const r = await h.asToken(t, op, LABEL);
        expect(!r.ok && r.error.code, `${role} ${op}`).toBe("forbidden");
      }
    }
    expect(await h.effective()).toBe("");
  });

  test("agent-kind tokens of any role are refused on both ops", async () => {
    const h = await harness();
    for (const role of ["release_operator", "operator", "reader"] as const) {
      const t = await h.token(role, "agent");
      for (const op of ["set_pr_approval_label", "get_pr_approval_label"]) {
        const r = await h.asToken(t, op, LABEL);
        expect(!r.ok && r.error.code, `agent ${role} ${op}`).toBe("forbidden");
      }
    }
    expect(await h.effective()).toBe("");
  });

  test("an instance token is refused on both ops", async () => {
    const h = await harness();
    for (const op of ["set_pr_approval_label", "get_pr_approval_label"]) {
      const r = await h.asInstance(op, { org: "tenant", project: "app", ...LABEL });
      expect(!r.ok && r.error.code, op).toBe("forbidden");
    }
    expect(await h.effective()).toBe("");
  });

  test("a non-owner session is refused even with a valid step-up", async () => {
    const h = await harness();
    const su = await h.adminStepUp(LABEL);
    const r = await h.admin("set_pr_approval_label", { ...LABEL, step_up: su });
    expect(!r.ok && r.error.code).toBe("forbidden");
    expect(!r.ok && r.error.message).toMatch(/requires role owner/);
    const g = await h.admin("get_pr_approval_label");
    expect(!g.ok && g.error.code).toBe("forbidden");
    expect(await h.effective()).toBe("");
  });

  test("neither op is an MCP tool", () => {
    const names = mcpTools(registry).map((t) => t.name);
    expect(names).not.toContain("set_pr_approval_label");
    expect(names).not.toContain("get_pr_approval_label");
  });

  test("the value is validated and the step-up cannot launder a bad one", async () => {
    const h = await harness();
    for (const bad of [" lead", "a,b", "tab\there", "x".repeat(51)]) {
      const r = await h.owner("set_pr_approval_label", { label: bad });
      expect(!r.ok && r.error.code, JSON.stringify(bad)).toBe("invalid_input");
    }
    expect(await h.effective()).toBe("");
  });

  test("an env lock is read-only and named", async () => {
    const h = await harness(
      loadSettingsRuntime({
        registry: settingsRegistry,
        env: { TURNTABLE_PR_APPROVAL_LABEL: "from-env" },
      }),
    );
    const r = await h.owner("set_pr_approval_label", { label: "" });
    expect(!r.ok && r.error.message).toMatch(/locked: it is set by the environment/);
    const g = await h.owner("get_pr_approval_label");
    expect(g.ok && g.output).toMatchObject({
      label: "from-env",
      source: "env",
      locked: true,
      locked_by: "TURNTABLE_PR_APPROVAL_LABEL",
    });
  });

  test("a toml lock is read-only", async () => {
    const h = await harness(rt(`[orgs.tenant.projects.app]\npr_approval_label = "from-toml"\n`));
    const r = await h.owner("set_pr_approval_label", { label: "" });
    expect(!r.ok && r.error.message).toMatch(/locked: it is set by turntable.toml/);
  });
});
