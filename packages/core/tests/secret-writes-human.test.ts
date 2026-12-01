// Secret writes are a human act (#660). set_secret, rotate_secret and delete_secret take a person's
// token, or an owner or admin web session with a fresh passkey step-up bound to the op, the name and
// scope, and the value's digest. Every agent token is refused, over REST and MCP. A software WebAuthn
// authenticator signs; everything else (rows, dispatch, REST, the MCP server, the audit) is real.
// Runs on SQLite and, with TURNTABLE_TEST_DB set, on Postgres (scripts/run-tests-pg.ts).
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { WebSessions } from "../src/auth/web-sessions";
import {
  addMember,
  createOrg,
  createProject,
  createUser,
  insertApprover,
  openDatabase,
  schema,
} from "../src/db";
import type { Db } from "../src/db";
import { createMcpServer } from "../src/mcp/server";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { secretDigest } from "../src/ops/lane-target";
import { mcpTools } from "../src/ops/mcp";
import { createRestApi } from "../src/ops/rest";
import { SESSION_STEP_UP_OPS } from "../src/ops/step-up";
import { SecretVault } from "../src/secrets/vault";
import { mintToken } from "./ops-helpers";

const RP = { rpId: "ci.example.test", origins: ["https://ci.example.test"] };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
// Built at runtime: a secret-looking literal never goes in a file.
const VALUE = `v1-${randomBytes(12).toString("hex")}`;
const OTHER = `v2-${randomBytes(12).toString("hex")}`;
const WRITES = ["set_secret", "rotate_secret", "delete_secret"] as const;

/** A software passkey: ES256, user-verified, with a counter that advances. */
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

/** One person with a passkey, signed in on the web as `role`, in an org with a project. */
async function harness(role: "owner" | "admin" | "member" = "owner") {
  const db = openDatabase(":memory:");
  opened.push(db);
  const org = await createOrg(db, { slug: "tenant", name: "Tenant" });
  await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  const user = await createUser(db, { displayName: "Alice" });
  await db.run((h) =>
    h.orm
      .insert(schema.githubIdentities)
      .values({ githubUserId: "1001", userId: user.id, login: "Alice" }),
  );
  await addMember(db, { orgId: org.id }, { userId: user.id, role });
  const dev = passkey();
  await insertApprover(
    db,
    org.id,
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
  const COOKIE = "cookie-one-aaaaaaaaaaaaaaaaaaaa";
  const live: Record<string, { userId: string; hash: string }> = {
    [COOKIE]: { userId: user.id, hash: "hash-one" },
  };
  const sessions = {
    resolve: async (c: string) => live[c],
    sameOrigin: () => true,
  } as unknown as WebSessions;
  const env: DispatchEnv = {
    registry,
    db,
    sessions,
    webauthn: RP,
    vault: new SecretVault({ db, masterKey: randomBytes(32) }),
  };
  const as = (op: string, input: Record<string, unknown> = {}) =>
    dispatch(env, { kind: "session", cookie: COOKIE }, op, input);
  /** Challenges `action` for `input` (as the web form sends it) and signs it with the passkey. */
  async function stepUp(action: string, input: Record<string, unknown>) {
    const r = await as("session_step_up_challenge", { action, input });
    if (!r.ok) throw new Error(`challenge refused: ${r.error.code} ${r.error.message}`);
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
  /** What the web form puts in a challenge: the value replaced by its digest. */
  const bound = (input: Record<string, unknown>) => {
    const { value, ...rest } = input;
    return typeof value === "string"
      ? { ...rest, value_sha256: secretDigest("value", value) }
      : rest;
  };
  const token = async (kind: "agent" | "person", projectId?: string) =>
    (
      await mintToken(
        db,
        projectId ? { orgId: org.id, projectId } : { orgId: org.id },
        "release_operator",
        {
          kind,
        },
      )
    ).secret;
  /** Every audit row and every console line so far, as one string, to search for a value. */
  const everywhere = async () => JSON.stringify(await db.orm.select().from(schema.auditLog));
  return { db, org, env, as, stepUp, bound, token, everywhere, COOKIE };
}

const reasonOf = (r: Awaited<ReturnType<typeof dispatch>>): unknown =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;
const codeOf = (r: Awaited<ReturnType<typeof dispatch>>): unknown => (r.ok ? "ok" : r.error.code);

describe("secret writes from the web: passkey step-up, digest-bound (#660)", () => {
  test("the three writes take a step-up and none is an MCP tool", () => {
    const tools = new Set(mcpTools(registry).map((t) => t.name));
    for (const op of WRITES) {
      expect(SESSION_STEP_UP_OPS.has(op)).toBe(true);
      expect(registry.get(op)!.mcp).toBe(false);
      expect(tools.has(op)).toBe(false);
    }
    expect(tools.has("list_secrets")).toBe(true);
  });

  test("an owner session with a fresh step-up sets, rotates and deletes; the value is nowhere", async () => {
    const h = await harness("owner");
    const set = {
      name: "DEPLOY_HOOK",
      value: VALUE,
      project: "app",
      destinations: ["hooks.example.com"],
    };
    const s = await h.as("set_secret", {
      ...set,
      step_up: await h.stepUp("set_secret", h.bound(set)),
    });
    expect(codeOf(s)).toBe("ok");
    expect((s as { output: { created: boolean } }).output.created).toBe(true);

    const rot = { name: "DEPLOY_HOOK", value: OTHER, project: "app", overlap_seconds: 60 };
    const r = await h.as("rotate_secret", {
      ...rot,
      step_up: await h.stepUp("rotate_secret", h.bound(rot)),
    });
    expect(codeOf(r)).toBe("ok");
    expect((r as { output: { current_version: number } }).output.current_version).toBe(2);

    const del = { name: "DEPLOY_HOOK", project: "app" };
    const d = await h.as("delete_secret", {
      ...del,
      step_up: await h.stepUp("delete_secret", del),
    });
    expect(codeOf(d)).toBe("ok");
    expect((d as { output: { versions_removed: number } }).output.versions_removed).toBe(2);

    // Audited as today, under the session, by name; never a value (nor its digest).
    const rows = await h.db.orm.select().from(schema.auditLog);
    const ok = rows.filter((x) => WRITES.includes(x.op as never) && x.outcome === "ok");
    expect(ok.map((x) => x.op)).toEqual(["set_secret", "rotate_secret", "delete_secret"]);
    for (const x of ok) expect(x.principalKind).toBe("session");
    const all = await h.everywhere();
    for (const v of [VALUE, OTHER]) {
      expect(all).not.toContain(v);
      expect(all).not.toContain(secretDigest("value", v));
      expect(JSON.stringify([s, r, d])).not.toContain(v);
    }
  });

  test("an admin session may too", async () => {
    const h = await harness("admin");
    const set = { name: "ORG_WIDE", value: VALUE };
    const s = await h.as("set_secret", {
      ...set,
      step_up: await h.stepUp("set_secret", h.bound(set)),
    });
    expect(codeOf(s)).toBe("ok");
  });

  test("without a step-up a session is refused all three, audited without the value", async () => {
    const h = await harness("owner");
    for (const [op, input] of [
      ["set_secret", { name: "X", value: VALUE }],
      ["rotate_secret", { name: "X", value: VALUE }],
      ["delete_secret", { name: "X" }],
    ] as const) {
      const r = await h.as(op, input);
      expect(codeOf(r), op).toBe("forbidden");
      expect(reasonOf(r), op).toBe("step_up_required");
    }
    expect(await h.everywhere()).not.toContain(VALUE);
  });

  test("a member session is refused even with a valid step-up", async () => {
    const h = await harness("member");
    const set = { name: "X", value: VALUE };
    const r = await h.as("set_secret", {
      ...set,
      step_up: await h.stepUp("set_secret", h.bound(set)),
    });
    expect(codeOf(r)).toBe("forbidden");
  });

  test("the step-up for one value does not authorize another", async () => {
    const h = await harness("owner");
    const signed = { name: "API_KEY", value: VALUE };
    const su = await h.stepUp("set_secret", h.bound(signed));
    const swapped = await h.as("set_secret", { name: "API_KEY", value: OTHER, step_up: su });
    expect(codeOf(swapped)).toBe("forbidden");
    expect(reasonOf(swapped)).toBe("step_up_wrong_action");
    // Nor another name, another scope, or another op with the same value.
    for (const [op, input] of [
      ["set_secret", { name: "OTHER_KEY", value: VALUE }],
      ["set_secret", { name: "API_KEY", value: VALUE, project: "app" }],
      ["set_secret", { name: "API_KEY", value: VALUE, environment: "production" }],
      ["rotate_secret", { name: "API_KEY", value: VALUE }],
    ] as const) {
      const fresh = await h.stepUp("set_secret", h.bound(signed));
      const r = await h.as(op, { ...input, step_up: fresh });
      expect(codeOf(r), JSON.stringify(input)).toBe("forbidden");
      expect(reasonOf(r)).toBe("step_up_wrong_action");
    }
    // A delete step-up for one scope deletes nothing else.
    const okSet = await h.as("set_secret", {
      ...signed,
      step_up: await h.stepUp("set_secret", h.bound(signed)),
    });
    expect(codeOf(okSet)).toBe("ok");
    const delSu = await h.stepUp("delete_secret", { name: "API_KEY", environment: "staging" });
    const del = await h.as("delete_secret", { name: "API_KEY", step_up: delSu });
    expect(reasonOf(del)).toBe("step_up_wrong_action");
    // And a step-up is spent once.
    const once = await h.stepUp("set_secret", h.bound(signed));
    expect(codeOf(await h.as("set_secret", { ...signed, step_up: once }))).toBe("ok");
    const again = await h.as("set_secret", { ...signed, step_up: once });
    expect(reasonOf(again)).toBe("step_up_reused");
    expect(await h.everywhere()).not.toContain(VALUE);
  });

  test("the challenge never takes the value itself, only its digest", async () => {
    const h = await harness("owner");
    const r = await h.as("session_step_up_challenge", {
      action: "set_secret",
      input: { name: "X", value: VALUE },
    });
    expect(codeOf(r)).toBe("invalid_input");
    expect(JSON.stringify(r)).not.toContain(VALUE);
    const bad = await h.as("session_step_up_challenge", {
      action: "rotate_secret",
      input: { name: "X", value_sha256: "not-hex" },
    });
    expect(codeOf(bad)).toBe("invalid_input");
    expect(await h.everywhere()).not.toContain(VALUE);
  });
});

describe("agent tokens are refused every secret write (#660)", () => {
  test("REST: an agent token of any scope is refused all three; a person's token is not", async () => {
    const h = await harness("owner");
    const project = (await h.db.orm.select().from(schema.projects))[0]!.id;
    const api = createRestApi(h.env);
    const req = (token: string, method: string, path: string, body: unknown) =>
      api(
        new Request(`https://x/api/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const person = await h.token("person");
    // A person's token keeps the REST path (the narrowed org-token path).
    const made = await req(person, "POST", "/secrets", { name: "KEEP", value: VALUE });
    expect(made!.status).toBe(200);
    for (const agent of [await h.token("agent"), await h.token("agent", project)]) {
      for (const [method, path, body] of [
        ["POST", "/secrets", { name: "NEW", value: VALUE }],
        ["POST", "/secrets/rotate", { name: "KEEP", value: OTHER }],
        ["DELETE", "/secrets", { name: "KEEP" }],
      ] as const) {
        const res = await req(agent, method, path, body);
        expect(res!.status, `${method} ${path}`).toBe(403);
        const text = await res!.text();
        expect(JSON.parse(text).error.details.reason).toBe("agent_token_refused");
        expect(text).not.toContain(VALUE);
        expect(text).not.toContain(OTHER);
      }
    }
    // Nothing changed: the person's secret is still at version 1.
    const list = await req(person, "GET", "/secrets", undefined);
    const entries = (
      JSON.parse(await list!.text()) as { entries: { name: string; current_version: number }[] }
    ).entries;
    expect(entries.map((e) => [e.name, e.current_version])).toEqual([["KEEP", 1]]);
    // The refusals are audited, without a value.
    const rows = await h.db.orm.select().from(schema.auditLog);
    expect(rows.filter((x) => x.outcome === "error:forbidden").length).toBeGreaterThanOrEqual(6);
    const all = await h.everywhere();
    expect(all).not.toContain(VALUE);
    expect(all).not.toContain(OTHER);
  });

  test("MCP: no write is listed, a call is refused, and the dispatcher refuses an MCP call anyway", async () => {
    const h = await harness("owner");
    const agent = await h.token("agent");
    const person = await h.token("person");
    // The real MCP server, over an in-memory transport.
    const server = createMcpServer(h.env, agent);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(ct);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    for (const op of WRITES) {
      expect(listed).not.toContain(op);
      await expect(
        client.callTool({ name: op, arguments: { name: "X", value: VALUE } }),
      ).rejects.toThrow(/unknown tool/);
    }
    await client.close();
    // Below the adapter: an MCP-carried call is refused for an agent and a person alike.
    const mcpEnv: DispatchEnv = { ...h.env, transport: "mcp", viaMcp: true };
    for (const token of [agent, person]) {
      for (const [op, input] of [
        ["set_secret", { name: "X", value: VALUE }],
        ["rotate_secret", { name: "X", value: VALUE }],
        ["delete_secret", { name: "X" }],
      ] as const) {
        const r = await dispatch(mcpEnv, { kind: "bearer", token }, op, input);
        expect(codeOf(r), op).toBe("forbidden");
      }
    }
    expect(await h.everywhere()).not.toContain(VALUE);
  });
});
