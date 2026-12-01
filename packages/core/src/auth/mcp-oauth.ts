// MCP OAuth (#795): lets an MCP client such as `claude mcp add --transport http` get its own
// agent token with no operator hand-off. The instance is its own authorization server.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728 metadata for /mcp
//   GET  /.well-known/oauth-authorization-server       RFC 8414 metadata
//   POST /oauth/register                               RFC 7591 dynamic client registration
//   GET  /oauth/authorize                              the consent page (behind the GitHub sign-in)
//   POST /oauth/authorize                              the consent form
//   POST /oauth/token                                  authorization_code and refresh_token grants
//
// Rules this file keeps (docs/security.mdx, "MCP OAuth"):
//  - Public clients only, PKCE S256 only. A request without a challenge is refused.
//  - A redirect URI is exact-match against what the client registered (a loopback URI may differ
//    in port only, RFC 8252). It is checked BEFORE anything redirects, so a bad one is an error
//    page and never a redirect: no open redirect.
//  - `state` is required and echoed untouched. The sign-in the consent sits behind has its own
//    single-use nonce (github-login.ts).
//  - The consent form carries the session's CSRF token, and the Origin must be this server's.
//  - OAuth grants are reader only until the consent page gets a passkey step-up for operator.
//    The role is still capped by the person's role in the org they pick and re-checked at every
//    refresh.
//  - The access token is an ordinary `tt_` agent token (1 hour), so every existing check, the
//    tenant isolation and the revoke path apply to it unchanged. The refresh token (30 days
//    absolute) rotates on use; presenting a used one revokes the grant.
//  - A code is single-use and spent before its PKCE check, so a wrong verifier burns it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db";
import {
  exchangeOauthCode,
  getIdentityByUserId,
  getOauthClient,
  insertOauthCode,
  listMembershipsOfUser,
  listProjects,
  registerOauthClient,
  rotateOauthRefresh,
} from "../db/repos";
import type { AgentRole } from "../db/schema";
import { roleSatisfies } from "../ops/roles";
import { clientAddress, parseTrustedProxies, type TrustedProxies } from "../github/trusted-proxies";
import { generateToken, hashToken } from "../ops/tokens";
import { esc, pageResponse } from "../pages/server-pages";
import { csrfToken, readCookie, SESSION_COOKIE, type WebSessions } from "./web-sessions";

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const PRM_PATH = "/.well-known/oauth-protected-resource";
export const AS_METADATA_PATH = "/.well-known/oauth-authorization-server";

export const ACCESS_TTL_MS = 3_600_000;
export const GRANT_TTL_MS = 30 * 86_400_000;
export const CODE_TTL_MS = 5 * 60_000;
const REFRESH_PREFIX = "ttr_";
const MAX_REDIRECT_URIS = 5;
const MAX_FORM_BYTES = 16 * 1024;
/** Registrations per minute the whole instance accepts: the endpoint is unauthenticated. */
const REGISTER_PER_MINUTE = 30;
/** Registrations per minute one client address may make, so one caller cannot use up the instance's. */
const REGISTER_PER_IP_PER_MINUTE = 10;
/** Client addresses the limiter remembers at once. */
const REGISTER_IP_TRACKED = 10_000;
/** The roles an agent token may be given through OAuth. Reader only: a write role needs a passkey step-up the consent page does not have yet. */
export const OAUTH_ROLES = ["reader"] as const satisfies readonly AgentRole[];

const sha256hex = (v: string): string => createHash("sha256").update(v).digest("hex");
const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export const pkceChallenge = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** A redirect URI a client may register: https, or http on a loopback host. Never a fragment. */
/**
 * The key the per-caller registration cap counts. An IPv6 host usually owns a whole /64, so it is
 * keyed on that prefix; otherwise one host could change address on every call. IPv4 and
 * IPv4-mapped addresses key on the full address.
 */
export function registrationKey(addr: string): string {
  const a = addr.toLowerCase().split("%")[0]!;
  if (!a.includes(":")) return a;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = a.split("::");
  const front = head === "" ? [] : head.split(":");
  const back = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? front
      : [
          ...front,
          ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"),
          ...back,
        ];
  if (groups.length !== 8) return a;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export function validRedirectUri(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (/[\u0000-\u001f\u007f\\\s]/.test(raw)) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.hash !== "" || raw.includes("#") || u.username !== "" || u.password !== "")
    return undefined;
  const loopback = u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !loopback) return undefined;
  return u.href;
}

/** Exact match, except that a loopback http URI may differ in port only (RFC 8252 section 7.3). */
export function redirectUriAllowed(registered: readonly string[], requested: string): boolean {
  const want = validRedirectUri(requested);
  if (want === undefined) return false;
  const w = new URL(want);
  return registered.some((r) => {
    if (r === want) return true;
    const u = new URL(r);
    return (
      u.protocol === "http:" &&
      w.protocol === "http:" &&
      LOOPBACK_HOSTS.has(u.hostname) &&
      u.hostname === w.hostname &&
      u.pathname === w.pathname &&
      u.search === w.search
    );
  });
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;
/** These three carry no cookie and no ambient credential, so a browser client may call them. */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, mcp-protocol-version",
} as const;

const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...CORS, ...extra } });

const oauthError = (status: number, error: string, description: string): Response =>
  json(status, { error, error_description: description });

export interface McpOAuthHandler {
  /** `peer` is the socket address; the client address honours trusted proxies. */
  handle(req: Request, peer?: string): Promise<Response | undefined>;
  /** The URL of the protected-resource metadata, for the `WWW-Authenticate` header of /mcp. */
  readonly resourceMetadataUrl: string;
}

export interface McpOAuthOptions {
  db: Db;
  sessions: WebSessions;
  trustedProxies?: TrustedProxies;
  log?: (line: string) => void;
}

type AuthzParams = {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
};

export function createMcpOAuth(o: McpOAuthOptions): McpOAuthHandler {
  const origin = o.sessions.origin;
  const resource = `${origin}/mcp`;
  const registrations: number[] = [];
  const registrationsByIp = new Map<string, number[]>();
  const trusted = o.trustedProxies ?? parseTrustedProxies(undefined);
  const roleOk = (member: string, tokenRole: string): boolean =>
    (["owner", "admin", "member", "viewer"] as const).includes(member as never) &&
    roleSatisfies(member as "owner", tokenRole as AgentRole);

  const page = (status: number, title: string, body: string, formAction = "'none'"): Response =>
    pageResponse({ status, title, body, formAction });
  const errorPage = (message: string): Response =>
    page(400, "Cannot authorize", `<p>${esc(message)}</p>`);

  function protectedResource(): Response {
    return json(200, {
      resource,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Turntable",
    });
  }

  function serverMetadata(): Response {
    return json(200, {
      issuer: origin,
      authorization_endpoint: `${origin}${OAUTH_AUTHORIZE_PATH}`,
      token_endpoint: `${origin}${OAUTH_TOKEN_PATH}`,
      registration_endpoint: `${origin}${OAUTH_REGISTER_PATH}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
  }

  async function register(req: Request, peer: string | undefined): Promise<Response> {
    const now = o.sessions.now();
    const ip = registrationKey(clientAddress(req.headers, peer, trusted));
    // The per-address cap comes first and a refused call is not counted against the instance, so
    // one anonymous caller cannot lock registration for everyone.
    for (const [k, v] of registrationsByIp) {
      while (v.length > 0 && v[0]! <= now - 60_000) v.shift();
      if (v.length === 0) registrationsByIp.delete(k);
    }
    const mine = registrationsByIp.get(ip) ?? [];
    if (mine.length >= REGISTER_PER_IP_PER_MINUTE) {
      return oauthError(429, "temporarily_unavailable", "too many registrations; retry shortly");
    }
    while (registrations.length > 0 && registrations[0]! <= now - 60_000) registrations.shift();
    if (
      registrations.length >= REGISTER_PER_MINUTE ||
      (!registrationsByIp.has(ip) && registrationsByIp.size >= REGISTER_IP_TRACKED)
    ) {
      return oauthError(429, "temporarily_unavailable", "too many registrations; retry shortly");
    }
    registrations.push(now);
    mine.push(now);
    registrationsByIp.set(ip, mine);
    let body: Record<string, unknown>;
    try {
      const text = await req.text();
      if (text.length > MAX_FORM_BYTES) throw new Error("large");
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      body = parsed as Record<string, unknown>;
    } catch {
      return oauthError(400, "invalid_client_metadata", "the body must be a JSON object");
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
      return oauthError(
        400,
        "invalid_redirect_uri",
        `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`,
      );
    }
    const clean: string[] = [];
    for (const u of uris) {
      const ok = validRedirectUri(u);
      if (ok === undefined) {
        return oauthError(
          400,
          "invalid_redirect_uri",
          "a redirect URI must be https, or http on a loopback host, with no fragment",
        );
      }
      if (!clean.includes(ok)) clean.push(ok);
    }
    // Public clients with PKCE only: a client that asks for a secret method is refused.
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== "none") {
      return oauthError(400, "invalid_client_metadata", "only token_endpoint_auth_method none");
    }
    for (const [key, allowed] of [
      ["grant_types", ["authorization_code", "refresh_token"]],
      ["response_types", ["code"]],
    ] as const) {
      const v = body[key];
      if (
        v !== undefined &&
        (!Array.isArray(v) || v.some((x) => !(allowed as readonly unknown[]).includes(x)))
      ) {
        return oauthError(400, "invalid_client_metadata", `unsupported ${key}`);
      }
    }
    const rawName = typeof body.client_name === "string" ? body.client_name : "MCP client";
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    const name =
      rawName
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .trim()
        .slice(0, 80) || "MCP client";
    const client = await registerOauthClient(o.db, { name, redirectUris: clean, now });
    if (!client) return oauthError(503, "temporarily_unavailable", "client registry is full");
    return json(201, {
      client_id: client.id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name,
      redirect_uris: clean,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  }

  /** Reads the authorization request out of query or form values. Page-level errors only. */
  async function readAuthz(
    get: (k: string) => string | undefined,
  ): Promise<
    | { ok: true; p: AuthzParams; clientName: string }
    | { ok: false; page: Response }
    | { ok: false; redirect: { uri: string; state: string; error: string; description: string } }
  > {
    const clientId = get("client_id") ?? "";
    const redirectUri = get("redirect_uri") ?? "";
    const client = clientId ? await getOauthClient(o.db, clientId) : undefined;
    // Neither of these may redirect: until both hold, the redirect URI is not trusted.
    if (!client)
      return { ok: false, page: errorPage("Unknown client. Register the client first.") };
    const registered = JSON.parse(client.redirectUris) as string[];
    if (!redirectUriAllowed(registered, redirectUri)) {
      return { ok: false, page: errorPage("The redirect URI is not registered for this client.") };
    }
    const uri = new URL(redirectUri).href;
    const state = get("state") ?? "";
    const fail = (error: string, description: string) => ({
      ok: false as const,
      redirect: { uri, state, error, description },
    });
    if (state === "" || state.length > 512 || /[\u0000-\u001f\u007f]/.test(state)) {
      return fail("invalid_request", "state is required");
    }
    if (get("response_type") !== "code") return fail("unsupported_response_type", "use code");
    const challenge = get("code_challenge") ?? "";
    if (get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail("invalid_request", "PKCE with code_challenge_method S256 is required");
    }
    const res = get("resource");
    if (res !== undefined && res !== resource) {
      return fail("invalid_target", "resource must be this server's /mcp URL");
    }
    return {
      ok: true,
      p: { clientId, redirectUri: uri, state, codeChallenge: challenge },
      clientName: client.name,
    };
  }

  function redirectBack(uri: string, params: Record<string, string>): Response {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set("iss", origin);
    return new Response(null, {
      status: 303,
      headers: { location: u.href, "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });
  }

  async function signedIn(req: Request): Promise<{ cookie: string; userId: string } | undefined> {
    const cookie = readCookie(req, SESSION_COOKIE);
    if (!cookie) return undefined;
    const live = await o.sessions.resolve(cookie);
    return live ? { cookie, userId: live.userId } : undefined;
  }

  const AUTHZ_KEYS = [
    "response_type",
    "client_id",
    "redirect_uri",
    "code_challenge",
    "code_challenge_method",
    "state",
    "resource",
  ] as const;

  async function consentPage(req: Request, url: URL): Promise<Response> {
    const read = await readAuthz((k) => url.searchParams.get(k) ?? undefined);
    if (!read.ok) {
      if ("page" in read) return read.page;
      return redirectBack(read.redirect.uri, {
        error: read.redirect.error,
        error_description: read.redirect.description,
        state: read.redirect.state,
      });
    }
    const me = await signedIn(req);
    if (!me) {
      const q = new URLSearchParams();
      for (const k of AUTHZ_KEYS) {
        const v = k === "redirect_uri" ? read.p.redirectUri : url.searchParams.get(k);
        if (v !== null) q.set(k, v);
      }
      const next = `${OAUTH_AUTHORIZE_PATH}?${q.toString()}`;
      return new Response(null, {
        status: 303,
        headers: {
          location: `/auth/github/login?next=${encodeURIComponent(next)}`,
          "cache-control": "no-store",
        },
      });
    }
    const memberships = await listMembershipsOfUser(o.db, me.userId);
    if (memberships.length === 0) {
      return errorPage("Your account is not a member of any org on this instance.");
    }
    const identity = await getIdentityByUserId(o.db, me.userId);
    const scopes: string[] = [];
    for (const m of memberships) {
      scopes.push(`<option value="org:${esc(m.orgId)}">${esc(m.slug)} (whole org)</option>`);
      for (const p of await listProjects(o.db, { orgId: m.orgId })) {
        scopes.push(
          `<option value="project:${esc(m.orgId)}:${esc(p.id)}">${esc(m.slug)} / ${esc(p.slug)}</option>`,
        );
      }
    }
    const hidden = AUTHZ_KEYS.map((k) => {
      const v = k === "redirect_uri" ? read.p.redirectUri : url.searchParams.get(k);
      return v === null ? "" : `<input type="hidden" name="${k}" value="${esc(v)}">`;
    }).join("");
    const body =
      `<p><strong>${esc(read.clientName)}</strong> wants to connect to Turntable as <strong>${esc(identity?.login ?? "you")}</strong>.` +
      ` It will redirect to <code>${esc(new URL(read.p.redirectUri).origin)}</code>.</p>` +
      `<p class="tt-muted">Only continue if you started this from a tool you trust. The token it receives is read only, never above your own role, and you can revoke it from the API tokens page.</p>` +
      `<form method="post" action="${OAUTH_AUTHORIZE_PATH}">${hidden}` +
      `<input type="hidden" name="csrf" value="${esc(csrfToken(me.cookie))}">` +
      `<p><label>Org or project<br><select name="scope">${scopes.join("")}</select></label></p>` +
      `<p><label>Role<br><select name="role"><option value="reader" selected>reader: read only</option></select></label></p>` +
      `<p><button class="tt-button" type="submit" name="decision" value="allow">Allow</button> ` +
      `<button class="tt-button" type="submit" name="decision" value="deny">Deny</button></p></form>`;
    // The redirect after the form is a navigation the form-action directive covers.
    return page(200, "Connect an agent", body, `'self' ${new URL(read.p.redirectUri).origin}`);
  }

  async function consentSubmit(req: Request): Promise<Response> {
    if (!o.sessions.sameOrigin(req))
      return errorPage("Submit the consent from this instance's own page.");
    const me = await signedIn(req);
    if (!me) return errorPage("Your session ended. Start the connection again.");
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_FORM_BYTES) return errorPage("The form is too large.");
    const form = await req.formData().catch(() => undefined);
    if (!form) return errorPage("The form could not be read.");
    const field = (k: string): string | undefined => {
      const v = form.get(k);
      return typeof v === "string" ? v : undefined;
    };
    if (!safeEqual(field("csrf") ?? "", csrfToken(me.cookie))) {
      return errorPage("The consent form expired. Start the connection again.");
    }
    const read = await readAuthz(field);
    if (!read.ok) {
      if ("page" in read) return read.page;
      return redirectBack(read.redirect.uri, {
        error: read.redirect.error,
        error_description: read.redirect.description,
        state: read.redirect.state,
      });
    }
    if (field("decision") !== "allow") {
      return redirectBack(read.p.redirectUri, {
        error: "access_denied",
        error_description: "the user denied the request",
        state: read.p.state,
      });
    }
    const role = field("role");
    if (role !== "reader") return errorPage("Only the reader role can be granted here.");
    const scope = /^(org|project):([A-Za-z0-9]{1,40})(?::([A-Za-z0-9]{1,40}))?$/.exec(
      field("scope") ?? "",
    );
    if (!scope || (scope[1] === "project") !== (scope[3] !== undefined)) {
      return errorPage("Pick an org or a project.");
    }
    const orgId = scope[2]!;
    const projectId = scope[1] === "project" ? scope[3]! : null;
    // The person's role comes from the database now, never from the form.
    const membership = (await listMembershipsOfUser(o.db, me.userId)).find(
      (m) => m.orgId === orgId,
    );
    if (!membership) return errorPage("You are not a member of that org.");
    if (!roleSatisfies(membership.role, role)) {
      return errorPage("You cannot grant a role above your own in that org.");
    }
    if (
      projectId !== null &&
      !(await listProjects(o.db, { orgId })).some((p) => p.id === projectId)
    ) {
      return errorPage("That project is not in that org.");
    }
    const code = randomBytes(32).toString("base64url");
    const now = o.sessions.now();
    await insertOauthCode(o.db, {
      codeHash: sha256hex(code),
      orgId,
      projectId,
      clientId: read.p.clientId,
      userId: me.userId,
      role,
      redirectUri: read.p.redirectUri,
      codeChallenge: read.p.codeChallenge,
      now,
      expiresAt: now + CODE_TTL_MS,
    });
    return redirectBack(read.p.redirectUri, { code, state: read.p.state });
  }

  async function token(req: Request): Promise<Response> {
    const ctype = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (ctype !== "application/x-www-form-urlencoded") {
      return oauthError(400, "invalid_request", "use application/x-www-form-urlencoded");
    }
    const declared = Number(req.headers.get("content-length") ?? "0");
    const text = declared > MAX_FORM_BYTES ? "" : await req.text();
    if (text.length > MAX_FORM_BYTES)
      return oauthError(400, "invalid_request", "request too large");
    const f = new URLSearchParams(text);
    const clientId = f.get("client_id") ?? "";
    const client = clientId ? await getOauthClient(o.db, clientId) : undefined;
    if (!client) return oauthError(401, "invalid_client", "unknown client");
    const now = o.sessions.now();
    const access = generateToken();
    const refresh = `${REFRESH_PREFIX}${randomBytes(32).toString("base64url")}`;
    const tokenName = `OAuth: ${client.name}`.slice(0, 80);
    const respond = (refreshToken: string): Response =>
      json(200, {
        access_token: access,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
      });
    const grantType = f.get("grant_type");
    if (grantType === "authorization_code") {
      const code = f.get("code") ?? "";
      const verifier = f.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || code === "") {
        return oauthError(400, "invalid_grant", "the code or verifier is not valid");
      }
      const r = await exchangeOauthCode(o.db, {
        codeHash: sha256hex(code),
        clientId,
        redirectUri: validRedirectUri(f.get("redirect_uri")) ?? "",
        now,
        verify: (challenge) => safeEqual(pkceChallenge(verifier), challenge),
        roleOk,
        accessHash: hashToken(access),
        accessExpiresAt: now + ACCESS_TTL_MS,
        refreshHash: sha256hex(refresh),
        grantExpiresAt: now + GRANT_TTL_MS,
        tokenName,
      });
      if (!r.ok) return oauthError(400, "invalid_grant", "the code or verifier is not valid");
      return respond(refresh);
    }
    if (grantType === "refresh_token") {
      const presented = f.get("refresh_token") ?? "";
      if (!presented.startsWith(REFRESH_PREFIX) || presented.length > 128) {
        return oauthError(400, "invalid_grant", "the refresh token is not valid");
      }
      const r = await rotateOauthRefresh(o.db, {
        refreshHash: sha256hex(presented),
        clientId,
        now,
        newRefreshHash: sha256hex(refresh),
        accessHash: hashToken(access),
        accessExpiresAt: now + ACCESS_TTL_MS,
        tokenName,
        roleOk,
      });
      if (!r.ok) return oauthError(400, "invalid_grant", "the refresh token is not valid");
      return respond(refresh);
    }
    return oauthError(400, "unsupported_grant_type", "use authorization_code or refresh_token");
  }

  return {
    resourceMetadataUrl: `${origin}${PRM_PATH}`,
    async handle(req, peer) {
      const url = new URL(req.url);
      const p = url.pathname;
      const isOauth =
        p === PRM_PATH ||
        p === `${PRM_PATH}/mcp` ||
        p === AS_METADATA_PATH ||
        p === OAUTH_REGISTER_PATH ||
        p === OAUTH_AUTHORIZE_PATH ||
        p === OAUTH_TOKEN_PATH;
      if (!isOauth) return undefined;
      try {
        if (req.method === "OPTIONS" && p !== OAUTH_AUTHORIZE_PATH) {
          return new Response(null, {
            status: 204,
            headers: { ...CORS, "access-control-max-age": "600" },
          });
        }
        if (p === PRM_PATH || p === `${PRM_PATH}/mcp`) {
          return req.method === "GET"
            ? protectedResource()
            : oauthError(405, "invalid_request", "use GET");
        }
        if (p === AS_METADATA_PATH) {
          return req.method === "GET"
            ? serverMetadata()
            : oauthError(405, "invalid_request", "use GET");
        }
        if (p === OAUTH_REGISTER_PATH) {
          return req.method === "POST"
            ? await register(req, peer)
            : oauthError(405, "invalid_request", "use POST");
        }
        if (p === OAUTH_TOKEN_PATH) {
          return req.method === "POST"
            ? await token(req)
            : oauthError(405, "invalid_request", "use POST");
        }
        if (req.method === "GET") return await consentPage(req, url);
        if (req.method === "POST") return await consentSubmit(req);
        return page(405, "Method not allowed", "<p>Use GET or POST.</p>");
      } catch (e) {
        o.log?.(`oauth error: ${e instanceof Error ? e.name : "error"}`);
        return oauthError(500, "server_error", "an error occurred");
      }
    },
  };
}
