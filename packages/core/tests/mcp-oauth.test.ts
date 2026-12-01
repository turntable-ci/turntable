// MCP OAuth (#795): discovery, registration, PKCE, consent, token, refresh rotation, replay and
// revocation, against the real handler and database (SQLite and Postgres).
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import {
  createMcpOAuth,
  pkceChallenge,
  redirectUriAllowed,
  validRedirectUri,
} from "../src/auth/mcp-oauth";
import { sanitizeReturnTarget } from "../src/auth/return-target";
import {
  csrfToken,
  newSessionId,
  SESSION_COOKIE,
  sessionHash,
  WebSessions,
} from "../src/auth/web-sessions";
import {
  addMember,
  createOrg,
  createProject,
  createUser,
  type Db,
  openDatabase,
  schema,
} from "../src/db";
import { registrationKey } from "../src/auth/mcp-oauth";
import { MAX_OAUTH_CLIENTS, rotateOauthRefresh, UNUSED_CLIENT_MS } from "../src/db/repos/oauth";
import { testDb } from "../src/db/dialect";
import { openPostgres } from "../src/db/pg";
import { createMcpHttp } from "../src/mcp/http";
import { authenticate, dispatch, registry, type DispatchEnv } from "../src/ops";
import type { MemberRole } from "../src/db/schema";

const ORIGIN = "https://ci.example.test";
const REDIRECT = "http://127.0.0.1:41234/callback";
const T0 = Date.now();

const pgTarget = (): Parameters<typeof openPostgres>[0] => {
  const t = testDb();
  return t && t !== "pglite" ? { url: t, schema: `lstest_oauth_${process.pid}` } : { pglite: true };
};
const opened: Db[] = [];
const dialects: [string, () => Db][] = [
  ["sqlite", () => openDatabase(":memory:")],
  ["postgres", () => openPostgres(pgTarget(), { fresh: true })],
];
afterAll(() => {
  for (const db of opened) db.close();
});

describe("redirect URI rules", () => {
  test("only https or loopback http, no fragment, no userinfo", () => {
    expect(validRedirectUri("https://app.example.com/cb")).toBeDefined();
    expect(validRedirectUri("http://127.0.0.1:9/cb")).toBeDefined();
    expect(validRedirectUri("http://localhost:9/cb")).toBeDefined();
    expect(validRedirectUri("http://[::1]:9/cb")).toBeDefined();
    for (const bad of [
      "http://evil.example.com/cb",
      "javascript:alert(1)",
      "https://app.example.com/cb#frag",
      "https://user:pw@app.example.com/cb",
      "http://127.0.0.1.evil.com/cb",
      "//evil.example.com",
      "https://app.example.com/a b",
      "",
    ]) {
      expect(validRedirectUri(bad)).toBeUndefined();
    }
  });
  test("exact match, except a loopback port", () => {
    const reg = ["https://app.example.com/cb", "http://127.0.0.1:1/cb"];
    expect(redirectUriAllowed(reg, "https://app.example.com/cb")).toBe(true);
    expect(redirectUriAllowed(reg, "https://app.example.com/cb2")).toBe(false);
    expect(redirectUriAllowed(reg, "https://app.example.com:8443/cb")).toBe(false);
    expect(redirectUriAllowed(reg, "http://127.0.0.1:55555/cb")).toBe(true);
    expect(redirectUriAllowed(reg, "http://127.0.0.1:55555/other")).toBe(false);
    expect(redirectUriAllowed(reg, "http://localhost:55555/cb")).toBe(false);
  });
  test("sign-in resumes an authorization request, and nothing else off-site", () => {
    const ok = `/oauth/authorize?client_id=c&redirect_uri=${encodeURIComponent(REDIRECT)}&state=s`;
    expect(sanitizeReturnTarget(ok)).toBe(ok.replace("%3A", "%3A"));
    expect(sanitizeReturnTarget("/oauth/authorize?evil=1")).toBeUndefined();
    expect(sanitizeReturnTarget("//evil.example.com/oauth/authorize")).toBeUndefined();
    expect(sanitizeReturnTarget("/oauth/token")).toBeUndefined();
  });
});

describe.each(dialects)("MCP OAuth (%s)", (_name, open) => {
  async function harness() {
    const db = open();
    opened.push(db);
    let now = T0;
    const sessions = new WebSessions({ db, publicUrl: ORIGIN, now: () => now });
    const oauth = createMcpOAuth({ db, sessions });
    const env: DispatchEnv = { registry, db, sessions, now: () => now };
    const org = await createOrg(db, { slug: "acme", name: "Acme" });
    const other = await createOrg(db, { slug: "other", name: "Other" });
    const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
    const person = async (role: MemberRole, orgId = org.id) => {
      const user = await createUser(db, { displayName: role });
      await addMember(db, { orgId }, { userId: user.id, role });
      const id = newSessionId();
      await db.run(async (h) => {
        await h.orm.insert(schema.webSessions).values({
          id: sessionHash(id),
          userId: user.id,
          createdAt: now,
          lastSeenAt: now,
          expiresAt: now + 86_400_000,
        });
      });
      return { user, cookie: id };
    };
    const call = async (path: string, init?: RequestInit, peer?: string): Promise<Response> =>
      (await oauth.handle(new Request(`${ORIGIN}${path}`, init), peer))!;
    const register = async (uris: unknown = [REDIRECT], extra: object = {}, peer?: string) => {
      const res = (await call(
        "/oauth/register",
        {
          method: "POST",
          body: JSON.stringify({ client_name: "Claude Code", redirect_uris: uris, ...extra }),
        },
        peer,
      ))!;
      return { res, body: (await res.json()) as Record<string, unknown> };
    };
    const verifier = () => randomBytes(32).toString("base64url");
    const authzQuery = (clientId: string, v: string, over: Record<string, string> = {}) =>
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: pkceChallenge(v),
        code_challenge_method: "S256",
        state: "st-123",
        ...over,
      });
    const consent = (cookie: string | undefined, q: URLSearchParams) =>
      call(
        `/oauth/authorize?${q}`,
        cookie ? { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } } : {},
      );
    const allow = (
      cookie: string,
      q: URLSearchParams,
      form: Record<string, string>,
      opts: { origin?: string | null; csrf?: string } = {},
    ) => {
      const body = new URLSearchParams(q);
      body.set("csrf", opts.csrf ?? csrfToken(cookie));
      for (const [k, v] of Object.entries(form)) body.set(k, v);
      return call("/oauth/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${SESSION_COOKIE}=${cookie}`,
          ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
        },
        body,
      });
    };
    const token = (form: Record<string, string>) =>
      call("/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form),
      });
    /** Registers, consents and returns the code. */
    async function getCode(
      p: { cookie: string },
      form: Record<string, string> = {
        decision: "allow",
        role: "reader",
        scope: `org:${org.id}`,
      },
    ) {
      const reg = await register();
      const clientId = reg.body.client_id as string;
      const v = verifier();
      const q = authzQuery(clientId, v);
      const res = await allow(p.cookie, q, form);
      const loc = res.headers.get("location") ? new URL(res.headers.get("location")!) : undefined;
      return { clientId, v, q, res, loc, code: loc?.searchParams.get("code") ?? undefined };
    }
    const exchange = (g: { clientId: string; v: string; code?: string | undefined }, over = {}) =>
      token({
        grant_type: "authorization_code",
        client_id: g.clientId,
        code: g.code ?? "",
        redirect_uri: REDIRECT,
        code_verifier: g.v,
        ...over,
      });
    const refresh = (clientId: string, refreshToken: string) =>
      token({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken });
    const usable = async (access: string) =>
      authenticate(env, { kind: "bearer", token: access }).then(
        () => true,
        () => false,
      );
    return {
      db,
      env,
      org,
      other,
      project,
      person,
      call,
      register,
      verifier,
      authzQuery,
      consent,
      allow,
      token,
      getCode,
      exchange,
      refresh,
      usable,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  test("discovery documents conform: S256 only, public clients, this origin", async () => {
    const h = await harness();
    const prm = (await (await h.call("/.well-known/oauth-protected-resource")).json()) as Record<
      string,
      unknown
    >;
    expect(prm.resource).toBe(`${ORIGIN}/mcp`);
    expect(prm.authorization_servers).toEqual([ORIGIN]);
    expect((await h.call("/.well-known/oauth-protected-resource/mcp")).status).toBe(200);
    const as = (await (await h.call("/.well-known/oauth-authorization-server")).json()) as Record<
      string,
      unknown
    >;
    expect(as.issuer).toBe(ORIGIN);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(as.response_types_supported).toEqual(["code"]);
    expect(as.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(as.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
    expect(as.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
  });

  test("an MCP 401 points at the protected-resource metadata", async () => {
    const h = await harness();
    const oauth = createMcpOAuth({
      db: h.db,
      sessions: new WebSessions({ db: h.db, publicUrl: ORIGIN }),
    });
    const mcp = createMcpHttp(h.env, oauth);
    const res = (await mcp(new Request(`${ORIGIN}/mcp`, { method: "POST", body: "{}" })))!;
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
    );
  });

  test("registration: loopback and https accepted; hostile URIs and secret methods refused", async () => {
    const h = await harness();
    const ok = await h.register([REDIRECT, "https://app.example.com/cb"]);
    expect(ok.res.status).toBe(201);
    expect(ok.body.token_endpoint_auth_method).toBe("none");
    expect(String(ok.body.client_id)).toStartWith("ttc_");
    for (const uris of [
      ["http://evil.example.com/cb"],
      ["javascript:alert(1)"],
      ["https://a.example.com/cb#x"],
      [],
      "https://a.example.com/cb",
    ]) {
      const r = await h.register(uris);
      expect(r.res.status).toBe(400);
      expect(r.body.error).toBe("invalid_redirect_uri");
    }
    const secret = await h.register([REDIRECT], {
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect(secret.res.status).toBe(400);
  });

  test("authorize never redirects to an unregistered redirect URI", async () => {
    const h = await harness();
    const { body } = await h.register();
    const v = h.verifier();
    for (const uri of ["https://evil.example.com/cb", "http://127.0.0.1:1/other", ""]) {
      const res = await h.consent(
        undefined,
        h.authzQuery(body.client_id as string, v, { redirect_uri: uri }),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    const unknown = await h.consent(undefined, h.authzQuery("ttc_nope", v));
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get("location")).toBeNull();
  });

  test("authorize needs state and PKCE S256, and refuses plain or none", async () => {
    const h = await harness();
    const { body } = await h.register();
    const id = body.client_id as string;
    const v = h.verifier();
    const refused = async (over: Record<string, string>, drop?: string) => {
      const q = h.authzQuery(id, v, over);
      if (drop) q.delete(drop);
      const res = await h.consent(undefined, q);
      expect(res.status).toBe(303);
      const loc = new URL(res.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe("http://127.0.0.1:41234/callback");
      expect(loc.searchParams.get("error")).toBeTruthy();
      expect(loc.searchParams.get("code")).toBeNull();
    };
    await refused({ code_challenge_method: "plain" });
    await refused({}, "code_challenge_method");
    await refused({}, "code_challenge");
    await refused({ code_challenge: "short" });
    await refused({ response_type: "token" });
    await refused({ state: "" });
    await refused({}, "state");
    await refused({ resource: "https://other.example.com/mcp" });
  });

  test("not signed in: sent to sign-in, then back to the same request", async () => {
    const h = await harness();
    const { body } = await h.register();
    const q = h.authzQuery(body.client_id as string, h.verifier());
    const res = await h.consent(undefined, q);
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!, ORIGIN);
    expect(loc.pathname).toBe("/auth/github/login");
    const next = loc.searchParams.get("next")!;
    expect(sanitizeReturnTarget(next)).toBe(next);
    expect(new URL(next, ORIGIN).searchParams.get("state")).toBe("st-123");
  });

  test("full flow: consent, code, token, MCP tools/list with no manual token", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const reg = await h.register();
    const clientId = reg.body.client_id as string;
    const v = h.verifier();
    const q = h.authzQuery(clientId, v);
    const page = await h.consent(p.cookie, q);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Claude Code");
    expect(html).toContain(`org:${h.org.id}`);
    expect(page.headers.get("content-security-policy")).toContain(
      "form-action 'self' http://127.0.0.1:41234",
    );
    const res = await h.allow(p.cookie, q, {
      decision: "allow",
      role: "reader",
      scope: `org:${h.org.id}`,
    });
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("st-123");
    expect(loc.searchParams.get("iss")).toBe(ORIGIN);
    const tok = await h.exchange({ clientId, v, code: loc.searchParams.get("code")! });
    expect(tok.status).toBe(200);
    expect(tok.headers.get("cache-control")).toBe("no-store");
    const t = (await tok.json()) as Record<string, string | number>;
    expect(t.token_type).toBe("Bearer");
    expect(t.expires_in).toBe(3600);
    expect(String(t.access_token)).toStartWith("tt_");
    expect(String(t.refresh_token)).toStartWith("ttr_");
    const mcp = createMcpHttp(h.env);
    const list = (await mcp(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${t.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    ))!;
    expect(list.status).toBe(200);
    const tools = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.length).toBeGreaterThan(5);
    // The token is an agent token bound to the person, in their org, and it is listed.
    const who = await authenticate(h.env, { kind: "bearer", token: String(t.access_token) });
    expect(who).toMatchObject({
      kind: "token",
      orgId: h.org.id,
      role: "reader",
      tokenKind: "agent",
    });
    // The consent page offers reader only.
    expect(html).not.toContain('value="operator"');
  });

  test("an owner cannot grant operator either: OAuth grants are reader only until step-up", async () => {
    const h = await harness();
    const viewer = await h.person("viewer");
    const reg = await h.register();
    const q = h.authzQuery(reg.body.client_id as string, h.verifier());
    const denied = await h.allow(viewer.cookie, q, {
      decision: "allow",
      role: "operator",
      scope: `org:${h.org.id}`,
    });
    expect(denied.status).toBe(400);
    expect(denied.headers.get("location")).toBeNull();
    const reader = await h.allow(viewer.cookie, q, {
      decision: "allow",
      role: "reader",
      scope: `org:${h.org.id}`,
    });
    expect(reader.status).toBe(303);
    for (const role of ["operator", "release_operator", "admin", "owner"]) {
      const owner = await h.person("owner");
      const r = await h.allow(owner.cookie, q, {
        decision: "allow",
        role,
        scope: `org:${h.org.id}`,
      });
      expect(r.status).toBe(400);
    }
    // An org the person does not belong to, or a project of another org.
    const none = await h.allow(viewer.cookie, q, {
      decision: "allow",
      role: "reader",
      scope: `org:${h.other.id}`,
    });
    expect(none.status).toBe(400);
    const otherProject = await createProject(h.db, { orgId: h.other.id }, { slug: "x", name: "X" });
    const cross = await h.allow(viewer.cookie, q, {
      decision: "allow",
      role: "reader",
      scope: `project:${h.org.id}:${otherProject.id}`,
    });
    expect(cross.status).toBe(400);
  });

  test("a removed member cannot refresh", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t = (await (await h.exchange(g)).json()) as Record<string, string>;
    await h.db.run(async (h2) => {
      const { and, eq } = await import("drizzle-orm");
      await h2.orm
        .delete(schema.orgMembers)
        .where(and(eq(schema.orgMembers.orgId, h.org.id), eq(schema.orgMembers.userId, p.user.id)));
    });
    const r = await h.refresh(g.clientId, t.refresh_token!);
    expect(r.status).toBe(400);
  });

  test("a project-scoped consent gives a project-scoped token", async () => {
    const h = await harness();
    const p = await h.person("member");
    const g = await h.getCode(p, {
      decision: "allow",
      role: "reader",
      scope: `project:${h.org.id}:${h.project.id}`,
    });
    const t = (await (await h.exchange(g)).json()) as Record<string, string>;
    const who = await authenticate(h.env, { kind: "bearer", token: t.access_token! });
    expect(who).toMatchObject({ kind: "token", projectId: h.project.id, role: "reader" });
  });

  test("consent CSRF: Origin, token and session are all required", async () => {
    const h = await harness();
    const a = await h.person("admin");
    const b = await h.person("admin");
    const reg = await h.register();
    const q = h.authzQuery(reg.body.client_id as string, h.verifier());
    const form = { decision: "allow", role: "reader", scope: `org:${h.org.id}` };
    expect((await h.allow(a.cookie, q, form, { origin: null })).status).toBe(400);
    expect((await h.allow(a.cookie, q, form, { origin: "https://evil.example.com" })).status).toBe(
      400,
    );
    expect((await h.allow(a.cookie, q, form, { csrf: "x" })).status).toBe(400);
    // Another person's CSRF token does not work for this session.
    expect((await h.allow(a.cookie, q, form, { csrf: csrfToken(b.cookie) })).status).toBe(400);
    // No session at all.
    const anon = await h.call("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: new URLSearchParams({ ...Object.fromEntries(q), ...form }),
    });
    expect(anon.status).toBe(400);
    expect((await h.allow(a.cookie, q, form)).status).toBe(303);
  });

  test("deny returns access_denied with the state", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p, { decision: "deny", role: "reader", scope: `org:${h.org.id}` });
    expect(g.loc?.searchParams.get("error")).toBe("access_denied");
    expect(g.loc?.searchParams.get("state")).toBe("st-123");
    expect(g.code).toBeUndefined();
  });

  test("PKCE: a wrong verifier fails and burns the code", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const bad = await h.exchange(g, { code_verifier: h.verifier() });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_grant");
    // The right verifier no longer works: the code was spent.
    expect((await h.exchange(g)).status).toBe(400);
    // A verifier shorter than RFC 7636 allows is refused up front.
    const g2 = await h.getCode(p);
    expect((await h.exchange(g2, { code_verifier: "short" })).status).toBe(400);
    // The challenge is S256 of the verifier, nothing weaker.
    expect(pkceChallenge("a".repeat(43))).toBe(
      createHash("sha256").update("a".repeat(43)).digest("base64url"),
    );
  });

  test("a code is bound to its client and redirect URI", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const other = await h.register();
    expect((await h.exchange({ ...g, clientId: other.body.client_id as string })).status).toBe(400);
    const g2 = await h.getCode(p);
    expect(
      (await h.exchange(g2, { redirect_uri: "http://127.0.0.1:41234/elsewhere" })).status,
    ).toBe(400);
    const g3 = await h.getCode(p);
    expect((await h.exchange(g3)).status).toBe(200);
  });

  test("a code expires", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    h.advance(6 * 60_000);
    expect((await h.exchange(g)).status).toBe(400);
  });

  test("a code replayed revokes the tokens it produced", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t = (await (await h.exchange(g)).json()) as Record<string, string>;
    expect(await h.usable(t.access_token!)).toBe(true);
    expect((await h.exchange(g)).status).toBe(400);
    expect(await h.usable(t.access_token!)).toBe(false);
    expect((await h.refresh(g.clientId, t.refresh_token!)).status).toBe(400);
  });

  test("refresh rotates both tokens; the old access token stops at once", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    const r = await h.refresh(g.clientId, t1.refresh_token!);
    expect(r.status).toBe(200);
    const t2 = (await r.json()) as Record<string, string>;
    expect(t2.access_token).not.toBe(t1.access_token);
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    expect(await h.usable(t1.access_token!)).toBe(false);
    expect(await h.usable(t2.access_token!)).toBe(true);
    // Another client cannot use it.
    const other = await h.register();
    expect((await h.refresh(other.body.client_id as string, t2.refresh_token!)).status).toBe(400);
    expect(await h.usable(t2.access_token!)).toBe(true);
  });

  test("refresh replay: the stolen, already-used token ends the whole grant", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    const t2 = (await (await h.refresh(g.clientId, t1.refresh_token!)).json()) as Record<
      string,
      string
    >;
    // The thief (or the client) presents the used one again.
    expect((await h.refresh(g.clientId, t1.refresh_token!)).status).toBe(400);
    expect(await h.usable(t2.access_token!)).toBe(false);
    expect((await h.refresh(g.clientId, t2.refresh_token!)).status).toBe(400);
  });

  test("refresh replay of a token two rotations back ends the grant and the newest token", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    const t2 = (await (await h.refresh(g.clientId, t1.refresh_token!)).json()) as Record<
      string,
      string
    >;
    const t3 = (await (await h.refresh(g.clientId, t2.refresh_token!)).json()) as Record<
      string,
      string
    >;
    expect(await h.usable(t3.access_token!)).toBe(true);
    expect((await h.refresh(g.clientId, t1.refresh_token!)).status).toBe(400);
    expect(await h.usable(t3.access_token!)).toBe(false);
    expect((await h.refresh(g.clientId, t3.refresh_token!)).status).toBe(400);
  });

  test("two parallel refreshes with the same token end the grant", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    const [a, b] = await Promise.all([
      h.refresh(g.clientId, t1.refresh_token!),
      h.refresh(g.clientId, t1.refresh_token!),
    ]);
    const winner = a.status === 200 ? a : b;
    expect([a.status, b.status].filter((x) => x === 200).length).toBeLessThanOrEqual(1);
    if (winner.status === 200) {
      const t2 = (await winner.json()) as Record<string, string>;
      // Whichever way the race fell, the loser was a replay and ended the grant.
      expect(await h.usable(t2.access_token!)).toBe(false);
      expect((await h.refresh(g.clientId, t2.refresh_token!)).status).toBe(400);
    }
  });

  test("revoking a stale access token in the UI still ends the grant after a refresh", async () => {
    const h = await harness();
    const admin = await h.person("admin");
    const g = await h.getCode(admin);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    const who1 = await authenticate(h.env, { kind: "bearer", token: t1.access_token! });
    const t2 = (await (await h.refresh(g.clientId, t1.refresh_token!)).json()) as Record<
      string,
      string
    >;
    expect(await h.usable(t2.access_token!)).toBe(true);
    const done = await dispatch(
      h.env,
      { kind: "session", cookie: admin.cookie },
      "revoke_api_token",
      { token_id: who1.id, reason: "ui revoke" },
    );
    expect(done.ok).toBe(true);
    expect(await h.usable(t2.access_token!)).toBe(false);
    expect((await h.refresh(g.clientId, t2.refresh_token!)).status).toBe(400);
  });

  test("the grant ends at its absolute limit, and a refresh never extends it", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    h.advance(29 * 86_400_000);
    const t2 = (await (await h.refresh(g.clientId, t1.refresh_token!)).json()) as Record<
      string,
      string
    >;
    expect(t2.refresh_token).toBeDefined();
    h.advance(2 * 86_400_000);
    expect((await h.refresh(g.clientId, t2.refresh_token!)).status).toBe(400);
  });

  test("revoking in the UI (revoke_api_token) stops MCP access and the refresh at once", async () => {
    const h = await harness();
    const admin = await h.person("admin");
    const g = await h.getCode(admin);
    const t = (await (await h.exchange(g)).json()) as Record<string, string>;
    const who = await authenticate(h.env, { kind: "bearer", token: t.access_token! });
    expect(await h.usable(t.access_token!)).toBe(true);
    const listed = await dispatch(
      h.env,
      { kind: "session", cookie: admin.cookie },
      "list_api_tokens",
      {},
    );
    expect(
      listed.ok &&
        (listed.output as { tokens: { id: string }[] }).tokens.map((x: { id: string }) => x.id),
    ).toContain(who.id);
    // A viewer of the org cannot revoke it.
    const viewer = await h.person("viewer");
    const no = await dispatch(
      h.env,
      { kind: "session", cookie: viewer.cookie },
      "revoke_api_token",
      {
        token_id: who.id,
        reason: "no",
        confirm_lockout: true,
      },
    );
    expect(no.ok).toBe(false);
    expect(await h.usable(t.access_token!)).toBe(true);
    const done = await dispatch(
      h.env,
      { kind: "session", cookie: admin.cookie },
      "revoke_api_token",
      {
        token_id: who.id,
        reason: "ui revoke",
        confirm_lockout: true,
      },
    );
    expect(done.ok).toBe(true);
    expect(await h.usable(t.access_token!)).toBe(false);
    const mcp = createMcpHttp(h.env);
    const res = (await mcp(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" },
        body: "{}",
      }),
    ))!;
    expect(res.status).toBe(401);
    expect((await h.refresh(g.clientId, t.refresh_token!)).status).toBe(400);
  });

  test("a member revokes their own OAuth token, not someone else's", async () => {
    const h = await harness();
    const mine = await h.person("member");
    const theirs = await h.person("member");
    const g = await h.getCode(mine, {
      decision: "allow",
      role: "reader",
      scope: `org:${h.org.id}`,
    });
    const t = (await (await h.exchange(g)).json()) as Record<string, string>;
    const who = await authenticate(h.env, { kind: "bearer", token: t.access_token! });
    const input = { token_id: who.id, reason: "mine", confirm_lockout: true };
    const other = await dispatch(
      h.env,
      { kind: "session", cookie: theirs.cookie },
      "revoke_api_token",
      input,
    );
    expect(other.ok).toBe(false);
    const own = await dispatch(
      h.env,
      { kind: "session", cookie: mine.cookie },
      "revoke_api_token",
      input,
    );
    expect(own.ok).toBe(true);
    expect(await h.usable(t.access_token!)).toBe(false);
  });

  test("an OAuth token cannot mint tokens", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t = (await (await h.exchange(g)).json()) as Record<string, string>;
    const r = await dispatch(
      h.env,
      { kind: "bearer", token: t.access_token! },
      "create_api_token",
      {
        name: "child",
        role: "reader",
      },
    );
    expect(r.ok).toBe(false);
  });

  test("token endpoint: form only, unknown client and unknown grant type refused", async () => {
    const h = await harness();
    const json = await h.call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(json.status).toBe(400);
    expect(
      (await h.token({ grant_type: "authorization_code", client_id: "ttc_nope" })).status,
    ).toBe(401);
    const reg = await h.register();
    const odd = await h.token({ grant_type: "password", client_id: reg.body.client_id as string });
    expect(((await odd.json()) as { error: string }).error).toBe("unsupported_grant_type");
    expect((await h.call("/oauth/token")).status).toBe(405);
  });

  test("registration is limited per client address, so one caller cannot lock it for everyone", async () => {
    const h = await harness();
    let refused = 0;
    for (let i = 0; i < 40; i += 1) {
      if ((await h.register([REDIRECT], {}, "198.51.100.7")).res.status === 429) refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
    // The refused calls did not use up the instance's allowance: another address still registers.
    expect((await h.register([REDIRECT], {}, "203.0.113.9")).res.status).toBe(201);
    // And the window moves on.
    h.advance(61_000);
    expect((await h.register([REDIRECT], {}, "198.51.100.7")).res.status).toBe(201);
  });

  test("a client that never completes a code exchange expires within 24 h", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const idle = (await h.register()).body.client_id as string;
    // One that got as far as a code, never exchanged it.
    const coded = await h.getCode(p);
    const used = await h.getCode(p);
    expect((await h.exchange(used)).status).toBe(200);
    h.advance(UNUSED_CLIENT_MS + 1000);
    await h.register();
    const left = (
      await h.db.run((d) => d.orm.select({ id: schema.oauthClients.id }).from(schema.oauthClients))
    ).map((r) => r.id);
    expect(left).not.toContain(idle);
    expect(left).not.toContain(coded.clientId);
    expect(left).toContain(used.clientId);
  });

  test("idle clients are pruned even when more than a batch of old clients hold a grant", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const used = await h.getCode(p);
    expect((await h.exchange(used)).status).toBe(200);
    const [grant] = await h.db.run((d) => d.orm.select().from(schema.oauthGrants));
    const old = 1;
    // 250 old clients with a grant each (more than the prune batch), registered before the idle one.
    await h.db.run(async (d) => {
      for (let i = 0; i < 250; i += 1) {
        const id = `ttc_granted${i}`;
        await d.orm
          .insert(schema.oauthClients)
          .values({ id, name: "g", redirectUris: "[]", createdAt: old - 10_000 });
        await d.orm.insert(schema.oauthGrants).values({
          ...grant!,
          id: `grant_x${i}`,
          clientId: id,
          codeId: `code_x${i}`,
          refreshHash: `refresh_x${i}`,
        });
      }
    });
    const idle = (await h.register()).body.client_id as string;
    h.advance(UNUSED_CLIENT_MS + 1000);
    await h.register();
    const left = (
      await h.db.run((d) => d.orm.select({ id: schema.oauthClients.id }).from(schema.oauthClients))
    ).map((r) => r.id);
    expect(left).not.toContain(idle);
    expect(left).toContain("ttc_granted0");
  });

  test("a full registry evicts the oldest idle client instead of locking out other callers", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const used = await h.getCode(p);
    expect((await h.exchange(used)).status).toBe(200);
    // One address has filled the rest of the registry with fresh idle clients.
    const fill = MAX_OAUTH_CLIENTS - 1;
    await h.db.run(async (d) => {
      for (let i = 0; i < fill; i += 50) {
        const rows = Array.from({ length: Math.min(50, fill - i) }, (_, j) => ({
          id: `ttc_flood${String(i + j).padStart(5, "0")}`,
          name: "flood",
          redirectUris: "[]",
          createdAt: T0 + i + j,
        }));
        await d.orm.insert(schema.oauthClients).values(rows);
      }
    });
    const res = await h.register(undefined, {}, "198.51.100.9");
    expect(res.res.status).toBe(201);
    const left = (
      await h.db.run((d) => d.orm.select({ id: schema.oauthClients.id }).from(schema.oauthClients))
    ).map((r) => r.id);
    expect(left.length).toBe(MAX_OAUTH_CLIENTS);
    expect(left).toContain(used.clientId);
    expect(left).toContain(res.body.client_id as string);
    expect(left).not.toContain("ttc_flood00000");
    expect(left).toContain(`ttc_flood${String(fill - 1).padStart(5, "0")}`);
  });

  test("a client whose grants all ended is idle: pruned 24 h after the last one ends", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const live = await h.getCode(p);
    const revoked = await h.getCode(p);
    const expired = await h.getCode(p);
    for (const g of [live, revoked, expired]) expect((await h.exchange(g)).status).toBe(200);
    const grantOf = async (clientId: string) =>
      (
        await h.db.run((d) =>
          d.orm.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.clientId, clientId)),
        )
      )[0]!;
    const end = T0 + 10 * UNUSED_CLIENT_MS;
    await h.db.run(async (d) => {
      await d.orm
        .update(schema.oauthGrants)
        .set({ revokedAt: T0 + 1000 })
        .where(eq(schema.oauthGrants.clientId, revoked.clientId));
      await d.orm
        .update(schema.oauthGrants)
        .set({ expiresAt: T0 + 2000 })
        .where(eq(schema.oauthGrants.clientId, expired.clientId));
      await d.orm
        .update(schema.oauthGrants)
        .set({ expiresAt: end })
        .where(eq(schema.oauthGrants.clientId, live.clientId));
    });
    const ids = async () =>
      (
        await h.db.run((d) =>
          d.orm.select({ id: schema.oauthClients.id }).from(schema.oauthClients),
        )
      ).map((r) => r.id);
    // Inside the window after the grants ended: still held.
    h.advance(UNUSED_CLIENT_MS - 5000);
    await h.register();
    expect(await ids()).toContain(revoked.clientId);
    expect(await ids()).toContain(expired.clientId);
    h.advance(10_000);
    await h.register();
    const left = await ids();
    expect(left).not.toContain(revoked.clientId);
    expect(left).not.toContain(expired.clientId);
    expect(left).toContain(live.clientId);
    // Its grant rows went with it.
    expect(await grantOf(live.clientId)).toBeDefined();
    const grants = await h.db.run((d) => d.orm.select().from(schema.oauthGrants));
    expect(grants.map((g) => g.clientId)).toEqual([live.clientId]);
  });

  test("a full registry evicts a client whose grants ended, and keeps one with a live grant", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const live = await h.getCode(p);
    const ended = await h.getCode(p);
    for (const g of [live, ended]) expect((await h.exchange(g)).status).toBe(200);
    await h.db.run(async (d) => {
      await d.orm
        .update(schema.oauthGrants)
        .set({ revokedAt: T0 + 1 })
        .where(eq(schema.oauthGrants.clientId, ended.clientId));
      // Make both the oldest clients, so only the grant state decides.
      await d.orm
        .update(schema.oauthClients)
        .set({ createdAt: T0 - 2 })
        .where(eq(schema.oauthClients.id, live.clientId));
      await d.orm
        .update(schema.oauthClients)
        .set({ createdAt: T0 - 1 })
        .where(eq(schema.oauthClients.id, ended.clientId));
      const fill = MAX_OAUTH_CLIENTS - 2;
      for (let i = 0; i < fill; i += 50) {
        const rows = Array.from({ length: Math.min(50, fill - i) }, (_, j) => ({
          id: `ttc_flood${String(i + j).padStart(5, "0")}`,
          name: "flood",
          redirectUris: "[]",
          createdAt: T0 + i + j,
        }));
        await d.orm.insert(schema.oauthClients).values(rows);
      }
    });
    const res = await h.register(undefined, {}, "198.51.100.9");
    expect(res.res.status).toBe(201);
    const left = (
      await h.db.run((d) => d.orm.select({ id: schema.oauthClients.id }).from(schema.oauthClients))
    ).map((r) => r.id);
    expect(left.length).toBe(MAX_OAUTH_CLIENTS);
    expect(left).toContain(live.clientId);
    expect(left).not.toContain(ended.clientId);
    expect(left).toContain("ttc_flood00000");
  });

  /** Helpers for the idle-client tests: clients created long ago, grants that end later. */
  async function idleHarness() {
    const h = await harness();
    const p = await h.person("admin");
    const old = T0 - 100 * UNUSED_CLIENT_MS;
    const clientIds = async () =>
      (
        await h.db.run((d) =>
          d.orm.select({ id: schema.oauthClients.id }).from(schema.oauthClients),
        )
      ).map((r) => r.id);
    const grant = async (over: { expiresAt?: number; revokedAt?: number }) => {
      const g = await h.getCode(p);
      const t = (await (await h.exchange(g)).json()) as Record<string, string>;
      await h.db.run(async (d) => {
        await d.orm
          .update(schema.oauthClients)
          .set({ createdAt: old })
          .where(eq(schema.oauthClients.id, g.clientId));
        if (Object.keys(over).length > 0)
          await d.orm
            .update(schema.oauthGrants)
            .set(over)
            .where(eq(schema.oauthGrants.clientId, g.clientId));
      });
      return { ...g, t };
    };
    const mapRows = (clientId: string) =>
      h.db.run((d) =>
        d.orm
          .select({ tokenId: schema.oauthGrantTokens.tokenId })
          .from(schema.oauthGrantTokens)
          .innerJoin(schema.oauthGrants, eq(schema.oauthGrants.id, schema.oauthGrantTokens.grantId))
          .where(eq(schema.oauthGrants.clientId, clientId)),
      );
    return { h, p, old, clientIds, grant, mapRows };
  }

  test("the 24 h window runs from the last grant's end, not from the client's creation", async () => {
    const { h, clientIds, grant, mapRows } = await idleHarness();
    // All three clients were created 100 windows ago, so only the grants' end times can hold them.
    const revoked = await grant({ revokedAt: T0 + 1000 });
    const expired = await grant({ expiresAt: T0 + 2000 });
    const live = await grant({});
    const before = (await mapRows(live.clientId)).map((r) => r.tokenId).sort();
    expect(before.length).toBeGreaterThan(0);
    h.advance(UNUSED_CLIENT_MS - 5000);
    await h.register();
    expect(await clientIds()).toContain(revoked.clientId);
    expect(await clientIds()).toContain(expired.clientId);
    h.advance(10_000);
    await h.register();
    const left = await clientIds();
    expect(left).not.toContain(revoked.clientId);
    expect(left).not.toContain(expired.clientId);
    expect(left).toContain(live.clientId);
    // The live grant's bookkeeping is untouched and it still refreshes.
    expect((await mapRows(live.clientId)).map((r) => r.tokenId).sort()).toEqual(before);
    const r = await h.refresh(live.clientId, live.t.refresh_token!);
    expect(r.status).toBe(200);
    expect(await h.usable(((await r.json()) as Record<string, string>).access_token!)).toBe(true);
  });

  test("deleting a client's ended grants also deletes their revoked access tokens", async () => {
    const { h, clientIds, grant, mapRows } = await idleHarness();
    const g = await grant({});
    const r = await h.refresh(g.clientId, g.t.refresh_token!);
    expect(r.status).toBe(200);
    const ids = (await mapRows(g.clientId)).map((m) => m.tokenId);
    expect(ids.length).toBe(2);
    await h.db.run(async (d) => {
      await d.orm
        .update(schema.oauthGrants)
        .set({ revokedAt: T0 + 1000 })
        .where(eq(schema.oauthGrants.clientId, g.clientId));
      await d.orm
        .update(schema.apiTokens)
        .set({ revokedAt: T0 + 1000 })
        .where(inArray(schema.apiTokens.id, ids));
    });
    const tokenRows = () =>
      h.db.run((d) =>
        d.orm
          .select({ id: schema.apiTokens.id })
          .from(schema.apiTokens)
          .where(inArray(schema.apiTokens.id, ids)),
      );
    expect((await tokenRows()).length).toBe(2);
    h.advance(UNUSED_CLIENT_MS + 10_000);
    await h.register();
    expect(await clientIds()).not.toContain(g.clientId);
    expect(await tokenRows()).toEqual([]);
  });

  test("pruning a client whose grant has more than 65535 token rows still works", async () => {
    // Postgres binds at most 65535 parameters: a materialised id list for such a grant used to
    // fail the registration transaction, and the same stale client was picked again each time.
    const { h, clientIds, grant } = await idleHarness();
    const g = await grant({});
    const [row] = await h.db.run((d) =>
      d.orm
        .select({ id: schema.oauthGrants.id, orgId: schema.oauthGrants.orgId })
        .from(schema.oauthGrants)
        .where(eq(schema.oauthGrants.clientId, g.clientId)),
    );
    const N = 70_000;
    await h.db.run(async (d) => {
      for (let i = 0; i < N; i += 1000) {
        const n = Math.min(1000, N - i);
        const ids = Array.from({ length: n }, (_, j) => `ttbulk${String(i + j).padStart(6, "0")}`);
        await d.orm.insert(schema.apiTokens).values(
          ids.map((id) => ({
            id,
            orgId: row!.orgId,
            name: "bulk",
            role: "reader" as const,
            kind: "agent" as const,
            tokenHash: `hash-${id}`,
            createdBy: "oauth:test",
            createdAt: T0,
            revokedAt: T0,
          })),
        );
        await d.orm
          .insert(schema.oauthGrantTokens)
          .values(ids.map((tokenId) => ({ tokenId, grantId: row!.id, orgId: row!.orgId })));
      }
      await d.orm
        .update(schema.oauthGrants)
        .set({ revokedAt: T0 + 1000 })
        .where(eq(schema.oauthGrants.id, row!.id));
    });
    h.advance(UNUSED_CLIENT_MS + 10_000);
    expect((await h.register()).res.status).toBe(201);
    expect(await clientIds()).not.toContain(g.clientId);
    const left = await h.db.run((d) =>
      d.orm
        .select({ id: schema.apiTokens.id })
        .from(schema.apiTokens)
        .where(eq(schema.apiTokens.name, "bulk")),
    );
    expect(left).toEqual([]);
  }, 120_000);

  test("pruning keeps the spent hashes of a live grant and the revoked tokens of other orgs", async () => {
    const { h, p, clientIds, grant } = await idleHarness();
    const live = await grant({});
    const dead = await grant({ revokedAt: T0 + 1000 });
    // Refresh once so the live grant has a spent hash that must survive the prune.
    const t2 = (await (await h.refresh(live.clientId, live.t.refresh_token!)).json()) as Record<
      string,
      string
    >;
    const [row] = await h.db.run((d) =>
      d.orm
        .select({ orgId: schema.oauthGrants.orgId })
        .from(schema.oauthGrants)
        .where(eq(schema.oauthGrants.clientId, dead.clientId)),
    );
    const orgs = await h.db.run((d) => d.orm.select({ id: schema.orgs.id }).from(schema.orgs));
    const otherOrg = orgs.find((o) => o.id !== row!.orgId)!.id;
    await h.db.run((d) =>
      d.orm.insert(schema.apiTokens).values({
        id: "ttrevokedother",
        orgId: otherOrg,
        name: "unrelated",
        role: "reader",
        kind: "agent",
        tokenHash: "hash-unrelated",
        createdBy: p.user.id,
        createdAt: T0,
        revokedAt: T0,
      }),
    );
    h.advance(UNUSED_CLIENT_MS + 10_000);
    await h.register();
    const left = await clientIds();
    expect(left).not.toContain(dead.clientId);
    expect(left).toContain(live.clientId);
    // The unrelated revoked token is not an OAuth grant's: it stays.
    const kept = await h.db.run((d) =>
      d.orm
        .select({ id: schema.apiTokens.id })
        .from(schema.apiTokens)
        .where(eq(schema.apiTokens.id, "ttrevokedother")),
    );
    expect(kept.length).toBe(1);
    // Replaying the spent refresh token of the live grant still ends it.
    expect((await h.refresh(live.clientId, live.t.refresh_token!)).status).toBe(400);
    expect(await h.usable(t2.access_token!)).toBe(false);
  });

  test("a full registry evicts a client whose grant expired, and keeps one with a live grant", async () => {
    const { h, clientIds, grant, mapRows } = await idleHarness();
    const live = await grant({ expiresAt: T0 + 50 * UNUSED_CLIENT_MS });
    const expired = await grant({ expiresAt: T0 - 1 });
    const before = (await mapRows(live.clientId)).map((r) => r.tokenId).sort();
    await h.db.run(async (d) => {
      await d.orm
        .update(schema.oauthClients)
        .set({ createdAt: T0 - 2 })
        .where(eq(schema.oauthClients.id, live.clientId));
      await d.orm
        .update(schema.oauthClients)
        .set({ createdAt: T0 - 1 })
        .where(eq(schema.oauthClients.id, expired.clientId));
      const fill = MAX_OAUTH_CLIENTS - 2;
      for (let i = 0; i < fill; i += 50) {
        const rows = Array.from({ length: Math.min(50, fill - i) }, (_, j) => ({
          id: `ttc_flood${String(i + j).padStart(5, "0")}`,
          name: "flood",
          redirectUris: "[]",
          createdAt: T0 + i + j,
        }));
        await d.orm.insert(schema.oauthClients).values(rows);
      }
    });
    expect((await h.register(undefined, {}, "198.51.100.9")).res.status).toBe(201);
    const left = await clientIds();
    expect(left.length).toBe(MAX_OAUTH_CLIENTS);
    expect(left).toContain(live.clientId);
    expect(left).not.toContain(expired.clientId);
    expect((await mapRows(live.clientId)).map((r) => r.tokenId).sort()).toEqual(before);
    expect((await h.refresh(live.clientId, live.t.refresh_token!)).status).toBe(200);
  });

  test("an unexpired authorization code holds an otherwise idle client", async () => {
    const { h, p, old, clientIds } = await idleHarness();
    const g = await h.getCode(p);
    await h.db.run((d) =>
      d.orm
        .update(schema.oauthClients)
        .set({ createdAt: old })
        .where(eq(schema.oauthClients.id, g.clientId)),
    );
    await h.register();
    expect(await clientIds()).toContain(g.clientId);
    expect((await h.exchange(g)).status).toBe(200);
  });

  test("an IPv6 host counts by its /64, not by address", async () => {
    expect(registrationKey("2001:db8:1:2::1")).toBe(registrationKey("2001:DB8:1:2:ffff::9"));
    expect(registrationKey("2001:db8:1:3::1")).not.toBe(registrationKey("2001:db8:1:2::1"));
    expect(registrationKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(registrationKey("203.0.113.9")).toBe("203.0.113.9");
    const h = await harness();
    let ok = 0;
    for (let i = 1; i <= 20; i += 1) {
      if (
        (await h.register([REDIRECT], {}, `2001:db8:1:2::${i.toString(16)}`)).res.status === 201
      ) {
        ok += 1;
      }
    }
    expect(ok).toBe(10);
    expect((await h.register([REDIRECT], {}, "203.0.113.9")).res.status).toBe(201);
  });

  test("a code exchange re-checks org membership: a removed member gets no token", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    expect(g.code).toBeDefined();
    await h.db.run(async (d) => {
      await d.orm.delete(schema.orgMembers).where(eq(schema.orgMembers.userId, p.user.id));
    });
    const r = await h.exchange(g);
    expect(r.status).toBe(400);
    const tokens = await h.db.run((d) =>
      d.orm.select({ id: schema.oauthGrants.id }).from(schema.oauthGrants),
    );
    expect(tokens).toHaveLength(0);
  });

  test("expired grants lose their spent hashes, token map and revoked tokens", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    const t2 = (await (await h.refresh(g.clientId, t1.refresh_token!)).json()) as Record<
      string,
      string
    >;
    const count = async () => ({
      spent: (await h.db.run((d) => d.orm.select().from(schema.oauthSpentRefresh))).length,
      map: (await h.db.run((d) => d.orm.select().from(schema.oauthGrantTokens))).length,
    });
    expect(await count()).toEqual({ spent: 1, map: 2 });
    const mapped = (await h.db.run((d) => d.orm.select().from(schema.oauthGrantTokens))).map(
      (r) => r.tokenId,
    );
    h.advance(31 * 86_400_000);
    // The next exchange or refresh by anyone prunes.
    const g2 = await h.getCode(await h.person("admin"));
    expect((await h.exchange(g2)).status).toBe(200);
    expect(await count()).toEqual({ spent: 0, map: 1 });
    const rows = await h.db.run((d) =>
      d.orm.select().from(schema.apiTokens).where(inArray(schema.apiTokens.id, mapped)),
    );
    // The revoked token from the rotation is gone.
    expect(rows.filter((r) => r.revokedAt !== null)).toHaveLength(0);
    // The expired grant stays unusable.
    expect((await h.refresh(g.clientId, t2.refresh_token!)).status).toBe(400);
  });

  test("a lost refresh claim is a replay: the grant ends and no token is minted", async () => {
    const h = await harness();
    const p = await h.person("admin");
    const g = await h.getCode(p);
    const t1 = (await (await h.exchange(g)).json()) as Record<string, string>;
    // Simulate the concurrent winner: just before this call's claim, another call moves the
    // grant's refresh hash on.
    let sabotaged = false;
    const wrap = (d: Db): Db => ({
      ...d,
      orm: new Proxy(d.orm, {
        get(t, k, r) {
          if (k !== "update") return Reflect.get(t, k, r);
          return (table: unknown) => {
            const b = (t as Db["orm"]).update(table as typeof schema.oauthGrants);
            if (table !== schema.oauthGrants || sabotaged) return b;
            return {
              set: (v: Record<string, unknown>) => {
                const b2 = b.set(v as never);
                if (!("refreshHash" in v)) return b2;
                return {
                  where: (c: never) => ({
                    returning: async (...a: unknown[]) => {
                      sabotaged = true;
                      await (t as Db["orm"])
                        .update(schema.oauthGrants)
                        .set({ refreshHash: "someone-else" });
                      return (b2.where(c) as { returning: (...x: unknown[]) => unknown }).returning(
                        ...a,
                      );
                    },
                  }),
                };
              },
            };
          };
        },
      }),
      run: (fn) => d.run((x) => fn(wrap(x))),
      transaction: (fn, o) => d.transaction((tx) => fn(wrap(tx)), o),
    });
    const r = await rotateOauthRefresh(wrap(h.db), {
      refreshHash: createHash("sha256").update(t1.refresh_token!).digest("hex"),
      clientId: g.clientId,
      now: T0,
      newRefreshHash: "new-hash",
      roleOk: () => true,
      accessHash: "access-hash",
      accessExpiresAt: T0 + 1000,
      tokenName: "x",
    });
    expect(sabotaged).toBe(true);
    expect(r).toEqual({ ok: false, reason: "invalid_grant" });
    const [grant] = await h.db.run((d) => d.orm.select().from(schema.oauthGrants));
    expect(grant!.revokedAt).not.toBeNull();
    expect(await h.usable(t1.access_token!)).toBe(false);
    const spent = await h.db.run((d) => d.orm.select().from(schema.oauthSpentRefresh));
    expect(spent).toHaveLength(0);
  });
});
