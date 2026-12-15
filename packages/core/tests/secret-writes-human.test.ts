// Secret writes are a human act (#660). A web session of an owner or admin sets, rotates and
// deletes a secret with a passkey step-up bound to the op, the name and scope, and the value's
// digest. An agent token is refused for all three writes over REST and MCP, whatever its role. A
// person's token keeps the REST path (the M5 decision, documented in docs/secrets-vault.mdx). Only
// the authenticator is software: the rows, the vault, the dispatcher and the adapters are real.
// Runs on SQLite and, with TURNTABLE_TEST_DB set, on Postgres (CI's pg job).
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { WebSessions } from "../src/auth/web-sessions";
import { addMember, createUser, type Db, insertApprover, listAudit, schema } from "../src/db";
import { createMcpHttp } from "../src/mcp/http";
import { type Credential, dispatch, type DispatchEnv, registry } from "../src/ops";
import { secretDigest } from "../src/ops/lane-target";
import { mcpTools } from "../src/ops/mcp";
import { createRestApi } from "../src/ops/rest";
import { SecretVault } from "../src/secrets/vault";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";
import { passkey, RP } from "./release-config-helpers";

// Built at runtime: a secret-looking literal never goes in a file.
const VALUE = `v1-${randomBytes(12).toString("hex")}`;
const OTHER = `v2-${randomBytes(12).toString("hex")}`;
const WRITES = ["set_secret", "rotate_secret", "delete_secret"] as const;

let db: Db;
let a: Tenant;
let b: Tenant;
let env: DispatchEnv;
let vault: SecretVault;
let live: Record<string, { userId: string; hash: string }>;
let devices: Record<string, ReturnType<typeof passkey>>;
const opened: Db[] = [];
afterAll(() => {
  for (const d of opened) d.close();
});

let nextGh = 5001;
/** A person in org A with a web session and an enrolled passkey. */
async function person(role: "owner" | "admin" | "member" | "viewer"): Promise<string> {
  const login = `p${nextGh}`;
  const githubUserId = String(nextGh++);
  const user = await createUser(db, { displayName: login });
  await db.run((h) =>
    h.orm.insert(schema.githubIdentities).values({ githubUserId, userId: user.id, login }),
  );
  await addMember(db, { orgId: a.orgId }, { userId: user.id, role });
  const dev = passkey();
  await insertApprover(
    db,
    a.orgId,
    {
      person: login,
      forgeLogin: login,
      githubUserId,
      kind: "webauthn",
      credentialId: dev.credentialId,
      publicKey: dev.spki,
      alg: "ES256",
      createdBy: "test",
    },
    Date.now(),
  );
  const cookie = `cookie-${login}-${randomBytes(12).toString("hex")}`;
  live[cookie] = { userId: user.id, hash: `hash-${login}` };
  devices[cookie] = dev;
  return cookie;
}

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  opened.push(db);
  vault = new SecretVault({ db, masterKey: randomBytes(32) });
  live = {};
  devices = {};
  env = {
    registry,
    db,
    vault,
    webauthn: RP,
    sessions: { resolve: async (c: string) => live[c] } as unknown as WebSessions,
  };
});

const session = (cookie: string): Credential => ({ kind: "session", cookie });
const bearer = (token: string): Credential => ({ kind: "bearer", token });
const code = (r: Awaited<ReturnType<typeof dispatch>>) => (r.ok ? "ok" : r.error.code);
const reason = (r: Awaited<ReturnType<typeof dispatch>>) =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;

/** What a browser sends for the challenge: the value's digest in place of the value. */
function asked(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { org: a.slug, ...input };
  if (typeof out.value === "string") {
    out.value_sha256 = secretDigest("value", out.value);
    delete out.value;
  }
  return out;
}

/** A step-up for `action` with `input`, signed by the session's own passkey. */
async function stepUpFor(cookie: string, action: string, input: Record<string, unknown>) {
  const c = await dispatch(env, session(cookie), "session_step_up_challenge", {
    org: a.slug,
    action,
    input: asked(input),
  });
  if (!c.ok) throw new Error(`challenge refused: ${c.error.message}`);
  const out = c.output as {
    step_up_id: string;
    challenge: string;
    passkeys: { approver: string }[];
  };
  return {
    id: out.step_up_id,
    approver: out.passkeys[0]!.approver,
    signature: devices[cookie]!.assert(out.challenge),
  };
}

/** Steps up for `input`, then calls the op with `sent` (default: the same input). */
async function stepped(
  cookie: string,
  op: string,
  input: Record<string, unknown>,
  sent: Record<string, unknown> = input,
  action: string = op,
) {
  const step_up = await stepUpFor(cookie, action, input);
  return dispatch(env, session(cookie), op, { org: a.slug, ...sent, step_up });
}

describe("a web session with a passkey step-up", () => {
  test("an owner sets, rotates and deletes; the value is never returned or audited", async () => {
    const owner = await person("owner");
    const set = await stepped(owner, "set_secret", {
      name: "DEPLOY_TOKEN",
      value: VALUE,
      environment: "production",
      destinations: ["api.example.com"],
    });
    expect(code(set)).toBe("ok");
    expect(await vault.list(a.orgId)).toHaveLength(1);
    const rot = await stepped(owner, "rotate_secret", {
      name: "DEPLOY_TOKEN",
      value: OTHER,
      environment: "production",
      overlap_seconds: 60,
    });
    expect(code(rot)).toBe("ok");
    expect(rot.ok && (rot.output as { current_version: number }).current_version).toBe(2);
    const del = await stepped(owner, "delete_secret", {
      name: "DEPLOY_TOKEN",
      environment: "production",
    });
    expect(code(del)).toBe("ok");
    expect(del.ok && del.output).toEqual({ name: "DEPLOY_TOKEN", versions_removed: 2 });
    expect(await vault.list(a.orgId)).toEqual([]);
    const all = JSON.stringify([set, rot, del, await listAudit(db, { orgId: a.orgId })]);
    expect(all).not.toContain(VALUE);
    expect(all).not.toContain(OTHER);
    // Nor the digest the challenge was bound to: the challenge input is omitted from the audit.
    expect(all).not.toContain(secretDigest("value", VALUE));
    const ops = (await listAudit(db, { orgId: a.orgId }))
      .filter((e) => e.outcome === "ok")
      .map((e) => e.op);
    for (const op of WRITES) expect(ops).toContain(op);
  });

  test("an admin sets a project secret with the project in the step-up", async () => {
    const admin = await person("admin");
    const r = await stepped(admin, "set_secret", {
      project: a.projectSlug,
      name: "SENTRY_DSN",
      value: VALUE,
    });
    expect(code(r)).toBe("ok");
    expect(r.ok && (r.output as { entry: { project_id: string } }).entry.project_id).toBe(
      a.projectId,
    );
  });

  test("with no step-up, every write is refused and nothing changes", async () => {
    const owner = await person("owner");
    for (const op of WRITES) {
      const r = await dispatch(env, session(owner), op, {
        org: a.slug,
        name: "X",
        value: VALUE,
      });
      expect(code(r)).toBe("forbidden");
      expect(reason(r)).toBe("step_up_required");
    }
    expect(await vault.list(a.orgId)).toEqual([]);
  });

  test("a member or viewer session is refused even with a step-up", async () => {
    for (const role of ["member", "viewer"] as const) {
      const p = await person(role);
      const r = await stepped(p, "set_secret", { name: "X", value: VALUE });
      expect(code(r)).toBe("forbidden");
    }
    expect(await vault.list(a.orgId)).toEqual([]);
  });

  test("the challenge takes the value's digest, never the value", async () => {
    const owner = await person("owner");
    const plain = await dispatch(env, session(owner), "session_step_up_challenge", {
      org: a.slug,
      action: "set_secret",
      input: { org: a.slug, name: "X", value: VALUE },
    });
    expect(code(plain)).toBe("invalid_input");
    expect(JSON.stringify(plain)).not.toContain(VALUE);
    const bad = await dispatch(env, session(owner), "session_step_up_challenge", {
      org: a.slug,
      action: "rotate_secret",
      input: { org: a.slug, name: "X", value_sha256: "not-hex" },
    });
    expect(code(bad)).toBe("invalid_input");
  });
});

describe("a step-up authorizes one request only", () => {
  test("a step-up for one value does not authorize another", async () => {
    const owner = await person("owner");
    const r = await stepped(
      owner,
      "set_secret",
      { name: "DEPLOY_TOKEN", value: VALUE },
      { name: "DEPLOY_TOKEN", value: OTHER },
    );
    expect(reason(r)).toBe("step_up_wrong_action");
    expect(await vault.list(a.orgId)).toEqual([]);
    // The same for a rotation of an existing secret.
    expect(code(await stepped(owner, "set_secret", { name: "K", value: VALUE }))).toBe("ok");
    const rot = await stepped(
      owner,
      "rotate_secret",
      { name: "K", value: VALUE },
      { name: "K", value: OTHER },
    );
    expect(reason(rot)).toBe("step_up_wrong_action");
    expect((await vault.list(a.orgId))[0]!.current_version).toBe(1);
  });

  test("nor another name, scope, op or policy", async () => {
    const owner = await person("owner");
    const base = { name: "K", value: VALUE };
    for (const [sent, op, action] of [
      [{ ...base, name: "L" }, "set_secret", "set_secret"],
      [{ ...base, environment: "production" }, "set_secret", "set_secret"],
      [{ ...base, project: a.projectSlug }, "set_secret", "set_secret"],
      [{ ...base, destinations: ["evil.example.com"] }, "set_secret", "set_secret"],
      [{ ...base, trust_classes: ["protected", "trusted_push"] }, "set_secret", "set_secret"],
      [base, "rotate_secret", "set_secret"],
    ] as const) {
      const r = await stepped(owner, op, base, sent, action);
      expect(code(r)).toBe("forbidden");
    }
    expect(await vault.list(a.orgId)).toEqual([]);
    // A delete step-up for one name does not delete another.
    expect(code(await stepped(owner, "set_secret", { name: "K", value: VALUE }))).toBe("ok");
    expect(code(await stepped(owner, "set_secret", { name: "L", value: VALUE }))).toBe("ok");
    const del = await stepped(owner, "delete_secret", { name: "K" }, { name: "L" });
    expect(reason(del)).toBe("step_up_wrong_action");
    expect((await vault.list(a.orgId)).map((s) => s.name).sort()).toEqual(["K", "L"]);
  });

  test("a step-up is spent by its call", async () => {
    const owner = await person("owner");
    const input = { name: "K", value: VALUE };
    const step_up = await stepUpFor(owner, "set_secret", input);
    const call = () =>
      dispatch(env, session(owner), "set_secret", { org: a.slug, ...input, step_up });
    expect(code(await call())).toBe("ok");
    expect(reason(await call())).toBe("step_up_reused");
  });
});

describe("agent tokens are refused for every secret write", () => {
  const inputs: Record<(typeof WRITES)[number], Record<string, unknown>> = {
    set_secret: { name: "K", value: VALUE },
    rotate_secret: { name: "K", value: OTHER },
    delete_secret: { name: "K" },
  };

  test("in dispatch, at every role and scope; a person's token of the same role may", async () => {
    // An existing secret, so a rotation or delete would otherwise succeed.
    const person_ = await mintToken(db, a.scope, "release_operator", { kind: "person" });
    const pOrg = await mintToken(db, { orgId: a.orgId }, "release_operator", { kind: "person" });
    expect(code(await dispatch(env, bearer(pOrg.secret), "set_secret", inputs.set_secret))).toBe(
      "ok",
    );
    for (const scope of [{ orgId: a.orgId }, a.scope]) {
      for (const kind of ["agent", undefined] as const) {
        const t = await mintToken(db, scope, "release_operator", kind ? { kind } : {});
        for (const op of WRITES) {
          const r = await dispatch(env, bearer(t.secret), op, inputs[op]);
          expect(code(r)).toBe("forbidden");
          expect(reason(r)).toBe("agent_token_refused");
        }
      }
    }
    const left = await vault.list(a.orgId);
    expect(left.map((s) => [s.name, s.current_version])).toEqual([["K", 1]]);
    // The person's project token writes in its project.
    expect(
      code(await dispatch(env, bearer(person_.secret), "set_secret", { name: "P", value: VALUE })),
    ).toBe("ok");
    for (const op of ["rotate_secret", "delete_secret"] as const) {
      expect(code(await dispatch(env, bearer(pOrg.secret), op, inputs[op]))).toBe("ok");
    }
  });

  test("over REST", async () => {
    const api = createRestApi(env);
    const agent = await mintToken(db, { orgId: a.orgId }, "release_operator");
    const human = await mintToken(db, { orgId: a.orgId }, "release_operator", { kind: "person" });
    const rest = async (method: string, path: string, body: unknown, token: string) => {
      const res = await api(
        new Request(`https://ci.example.test/api/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return { status: res!.status, text: await res!.text() };
    };
    const calls = [
      ["POST", "/secrets", inputs.set_secret],
      ["POST", "/secrets/rotate", inputs.rotate_secret],
      ["DELETE", "/secrets", inputs.delete_secret],
    ] as const;
    expect((await rest("POST", "/secrets", inputs.set_secret, human.secret)).status).toBe(200);
    for (const [method, path, body] of calls) {
      const r = await rest(method, path, body, agent.secret);
      expect(r.status).toBe(403);
      expect(r.text).toContain("agent_token_refused");
      expect(r.text).not.toContain(VALUE);
      expect(r.text).not.toContain(OTHER);
    }
    expect((await vault.list(a.orgId)).map((s) => s.current_version)).toEqual([1]);
    for (const [method, path, body] of calls.slice(1)) {
      expect((await rest(method, path, body, human.secret)).status).toBe(200);
    }
    expect(await vault.list(a.orgId)).toEqual([]);
  });

  test("over MCP: no write is a tool, and the handler refuses a call that still arrives", async () => {
    const names = mcpTools(registry).map((t) => t.name);
    for (const op of WRITES) expect(names).not.toContain(op);
    expect(names).toContain("list_secrets");
    const mcp = createMcpHttp(env);
    for (const kind of ["agent", "person"] as const) {
      const t = await mintToken(db, { orgId: a.orgId }, "release_operator", { kind });
      for (const [i, op] of WRITES.entries()) {
        const res = await mcp(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              authorization: `Bearer ${t.secret}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: op, arguments: inputs[op] },
            }),
          }),
        );
        const text = res ? await res.text() : "";
        expect(text).toContain(`unknown tool: ${op}`);
        // The adapter's own dispatch, had the tool been listed: refused by the handler.
        const direct = await dispatch(
          { ...env, viaMcp: true, transport: "mcp" },
          bearer(t.secret),
          op,
          inputs[op],
        );
        expect(code(direct)).toBe("forbidden");
      }
    }
    expect(await vault.list(a.orgId)).toEqual([]);
  });

  test("a refusal is audited without the value", async () => {
    const agent = await mintToken(db, { orgId: a.orgId }, "release_operator");
    await dispatch(env, bearer(agent.secret), "set_secret", inputs.set_secret);
    const rows = await listAudit(db, { orgId: a.orgId });
    const row = rows.find((e) => e.op === "set_secret");
    expect(row?.outcome).toBe("error:forbidden");
    expect(JSON.stringify(rows)).not.toContain(VALUE);
    // Org B's chain is untouched.
    expect((await listAudit(db, { orgId: b.orgId })).some((e) => e.op === "set_secret")).toBe(
      false,
    );
  });
});
