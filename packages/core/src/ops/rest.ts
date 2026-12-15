// REST adapter: routes generated from the registry under /api/v1. It translates HTTP to a
// dispatch call and back, and decides nothing about access: authn, scope, roles, validation and
// audit all live in dispatch().
import { readCookie, SESSION_COOKIE } from "../auth/web-sessions";
import { type DispatchEnv, dispatch } from "./dispatch";
import type { Credential } from "./principal";
import type { DownloadOutput, Op } from "./define";
import { OpError, errorBody } from "./errors";
import { inputJsonSchema, type JsonSchema } from "./json-schema";

export const API_PREFIX = "/api/v1";
const MAX_BODY_BYTES = 64 * 1024;

export const API_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
} as const;

/**
 * The untrusted-content marker. `x-longshore-untrusted-content` is the pre-rename name, still sent
 * with the same value because a client may key on it; it is deprecated and goes in a later release.
 */
export const UNTRUSTED_HEADER = "x-turntable-untrusted-content";
export const DEPRECATED_UNTRUSTED_HEADER = "x-longshore-untrusted-content"; // rename-keep

const UNTRUSTED_HEADERS = { [UNTRUSTED_HEADER]: "true", [DEPRECATED_UNTRUSTED_HEADER]: "true" };

type Route = {
  op: Op;
  pattern: RegExp;
  params: string[];
  types: Record<string, string | undefined>;
};

function compile(op: Op): Route {
  const params: string[] = [];
  const source = op.http.path
    .split(/(\{[a-z_][a-z0-9_]*\})/)
    .map((part) => {
      const m = /^\{(.+)\}$/.exec(part);
      if (!m) return part.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
      params.push(m[1]!);
      // A parameter named `path` (or ending `_path`) is a file path inside something: it may hold
      // slashes. It is validated by the op, which refuses any `..` segment.
      return m[1] === "path" || m[1]!.endsWith("_path") ? "(.+)" : "([^/]+)";
    })
    .join("");
  const props = inputJsonSchema(op).properties ?? {};
  const types = Object.fromEntries(
    Object.entries(props).map(([k, v]) => [
      k,
      v.type ??
        // A union of integer and a literal string (events `after`): numbers stay numbers.
        (Array.isArray(v.anyOf) && v.anyOf.some((a: { type?: string }) => a.type === "integer")
          ? "integer_or_string"
          : undefined),
    ]),
  );
  return { op, pattern: new RegExp(`^${source}$`), params, types };
}

/** Query and path values are strings; give them the type the schema declares. */
function coerce(value: string, type: string | undefined): unknown {
  // Arrays travel comma-separated in a query string: ?types=run.queued,job.state_changed
  if (type === "array") return value === "" ? [] : value.split(",");
  if (type === "integer_or_string") return /^\d+$/.test(value) ? Number(value) : value;
  if (type === "integer" || type === "number") {
    return value.trim() === "" ? value : Number(value);
  }
  if (type === "boolean") return value === "true" ? true : value === "false" ? false : value;
  return value;
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...API_HEADERS, "content-type": "application/json; charset=utf-8", ...extra },
  });
}

function failure(err: OpError, extra: Record<string, string> = {}): Response {
  return json(errorBody(err), err.status, extra);
}

/** Reads at most `max` bytes; a body that runs past it is refused without being buffered whole. */
async function readCapped(req: Request, max: number): Promise<string> {
  const tooLarge = () => new OpError("payload_too_large", "request body too large");
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > max) throw tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(
  req: Request,
  max: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const text = await readCapped(req, max);
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpError("invalid_input", "request body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OpError("invalid_input", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Builds the handler for `/api/v1/*`. Returns undefined for paths outside the API so the caller
 * can fall through. Only `auth.type === "token"` ops get routes.
 */
export type RestOptions = {
  /** Trust `x-forwarded-proto` from a proxy you control (TURNTABLE_TRUST_FORWARDED_PROTO=1). */
  trustForwardedProto?: boolean;
};

/**
 * True when a value-bearing request is safe to accept: https, a proxy that says it terminated
 * TLS (explicit opt-in), or a loopback peer with no proxy headers. The peer is the socket's
 * address, never the Host header, which a client controls.
 */
export function secureTransport(req: Request, opts: RestOptions = {}, peer?: string): boolean {
  if (new URL(req.url).protocol === "https:") return true;
  if (opts.trustForwardedProto) {
    const proto = req.headers.get("x-forwarded-proto")?.split(",").at(-1)?.trim().toLowerCase();
    if (proto === "https") return true;
  }
  const proxied = req.headers.has("x-forwarded-for") || req.headers.has("x-forwarded-proto");
  return !proxied && (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1");
}

export function createRestApi(
  env: DispatchEnv,
  opts: RestOptions = {},
): (req: Request, peer?: string) => Promise<Response | undefined> {
  // Signature ops are routed too, but never with a bearer token: the signed statement in the
  // body is their credential, and the dispatcher refuses a token for them.
  // Instance ops are routed too. Only this adapter lets an instance token authenticate (MCP and
  // the realtime socket do not), and the dispatcher refuses an org token for them.
  const routes = [
    ...env.registry.tokenOps(),
    ...env.registry.signatureOps(),
    ...env.registry.instanceOps(),
    // Account ops are routed for a web session cookie; a bearer token reaches them and is refused.
    ...env.registry.accountOps(),
  ].map(compile);
  const restEnv: DispatchEnv = { ...env, allowInstance: true, transport: "rest" };
  return async (req, peer) => {
    const url = new URL(req.url);
    if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) return undefined;
    const path = url.pathname.slice(API_PREFIX.length) || "/";

    let matched: { route: Route; values: string[] } | undefined;
    const allowed: string[] = [];
    for (const route of routes) {
      const m = route.pattern.exec(path);
      if (!m) continue;
      if (route.op.http.method === req.method) matched ??= { route, values: m.slice(1) };
      else allowed.push(route.op.http.method);
    }
    if (!matched) {
      return allowed.length > 0
        ? failure(new OpError("method_not_allowed", "method not allowed"), {
            allow: [...new Set(allowed)].join(", "),
          })
        : failure(new OpError("not_found", "no such route"));
    }
    const { route, values } = matched;

    const header = req.headers.get("authorization") ?? "";
    const bearer = /^Bearer +(\S+)$/i.exec(header);
    try {
      const input: Record<string, unknown> = {};
      for (const [key, value] of url.searchParams) {
        if (key in input) throw new OpError("invalid_input", `repeated query parameter: ${key}`);
        if (route.op.secretInputFields.includes(key)) {
          throw new OpError(
            "invalid_input",
            `${key} must be sent in the request body, not the URL`,
          );
        }
        input[key] = coerce(value, route.types[key]);
      }
      if (req.method !== "GET") Object.assign(input, await readBody(req, route.op.maxBodyBytes));
      route.params.forEach((name, i) => {
        input[name] = coerce(decodeURIComponent(values[i]!), route.types[name]);
      });

      if (route.op.auth.type === "signature") {
        const signed = await dispatch(env, { kind: "signed" }, route.op.name, input);
        if (!signed.ok) return failure(signed.error);
        return json(signed.output, 200);
      }
      // A bearer token always wins and is judged as before. Only a request with NO Authorization
      // header at all can use the session cookie, and then only when sign-in is configured.
      let credential: Credential | undefined;
      if (bearer) credential = { kind: "bearer", token: bearer[1]! };
      else if (!req.headers.has("authorization") && env.sessions) {
        const cookie = readCookie(req, SESSION_COOKIE);
        if (cookie) {
          // CSRF: a cookie is sent by the browser on its own, so a state-changing request must
          // come from the instance's own origin. A missing Origin is refused.
          if (req.method !== "GET" && !env.sessions.sameOrigin(req)) {
            throw new OpError("forbidden", "cross-origin request refused");
          }
          credential = { kind: "session", cookie };
        }
      }
      if (!credential) {
        return failure(new OpError("unauthenticated", "missing bearer token"), {
          "www-authenticate": 'Bearer realm="turntable"',
        });
      }
      if (route.op.secretInputFields.length > 0 && !secureTransport(req, opts, peer)) {
        throw new OpError(
          "invalid_input",
          "this operation carries a secret value and is accepted only over https (or loopback)",
        );
      }
      const result = await dispatch(restEnv, credential, route.op.name, input);
      if (!result.ok) {
        return failure(
          result.error,
          result.error.code === "unauthenticated"
            ? { "www-authenticate": 'Bearer realm="turntable"' }
            : {},
        );
      }
      if (route.op.download) {
        // The bytes themselves: a plain octet stream, named by its basename, never sniffed or rendered.
        const d = result.output as DownloadOutput;
        return new Response(d.body, {
          status: 200,
          headers: {
            ...API_HEADERS,
            "content-type": route.op.download.contentType,
            "content-length": String(d.size),
            "content-disposition": `attachment; filename="${d.filename.replaceAll(/[^A-Za-z0-9._+-]/g, "_")}"`,
            ...(result.untrusted ? UNTRUSTED_HEADERS : {}),
          },
        });
      }
      return json(result.output, 200, result.untrusted ? UNTRUSTED_HEADERS : {});
    } catch (err) {
      if (err instanceof OpError) return failure(err);
      console.error("turntable: REST adapter error", err);
      return failure(new OpError("internal", "internal error"));
    }
  };
}

export type { JsonSchema };
