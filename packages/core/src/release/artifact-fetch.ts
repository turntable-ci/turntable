// Artifact bytes across services (#352). In the split deploy the release lane has no access to the
// main service's volume, so it fetches the bytes over HTTP from the main service's artifact store.
//
// The fetch carries a bearer token. The main service holds only the token's SHA-256
// (`TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256`), so a leak of its environment or its logs cannot be
// used to fetch anything; the lane holds the token itself (`TURNTABLE_RELEASE_ARTIFACT_TOKEN`).
// The fetch is read-only and serves only what the artifact store holds. It is NOT evidence: the
// lane recomputes the digest of every byte it gets, as it does from a directory, and compares it
// with the recorded one and with what the build produced. A main service that serves wrong bytes
// makes a refusal, never a signature.
import { createHttpClient, type SafeFetch } from "@turntable/net";
import { createHash, timingSafeEqual } from "node:crypto";
import type { ArtifactBytes } from "./artifacts";
import type { ArtifactBlobs } from "../ops/define";

/** The path prefix of the fetch endpoint: `/_release/artifacts/<run id>/<name>`. */
export const ARTIFACT_FETCH_PREFIX = "/_release/artifacts/";

const RUN_ID = /^[0-9A-Za-z]{1,64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;
/** The most bytes the lane will take for one artifact. */
export const MAX_FETCH_BYTES = 1024 ** 3;

const sha256 = (s: string): Buffer => createHash("sha256").update(s).digest();

/** A token is at least 32 characters; shorter is refused when it is configured. */
export function checkFetchToken(token: string): string {
  const t = token.trim();
  if (t.length < 32) throw new Error("the artifact fetch token must be at least 32 characters");
  return t;
}

/** The hex SHA-256 of a token: what the main service is configured with. */
export const fetchTokenHash = (token: string): string =>
  createHash("sha256").update(token.trim()).digest("hex");

export interface ArtifactFetchHandler {
  handle(req: Request): Promise<Response | undefined>;
}

/**
 * The main service's side. Answers only `GET /_release/artifacts/<run>/<name>` with the right
 * bearer token; any other request gets `undefined` (not ours) and a bad token gets 401 with no
 * hint whether the artifact exists.
 */
export function artifactFetchHandler(o: {
  /** Hex SHA-256 of the token. */
  tokenSha256: string;
  blobs: ArtifactBlobs;
}): ArtifactFetchHandler {
  if (!/^[0-9a-f]{64}$/.test(o.tokenSha256)) {
    throw new Error("TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256 must be 64 hex characters");
  }
  const want = Buffer.from(o.tokenSha256, "hex");
  return {
    async handle(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(ARTIFACT_FETCH_PREFIX)) return undefined;
      const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
      const given = sha256(m?.[1] ?? "");
      if (!m || !timingSafeEqual(given, want)) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": "Bearer" },
        });
      }
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      const parts = url.pathname.slice(ARTIFACT_FETCH_PREFIX.length).split("/");
      let runId: string;
      let name: string;
      try {
        [runId, name] = [decodeURIComponent(parts[0] ?? ""), decodeURIComponent(parts[1] ?? "")];
      } catch {
        return new Response("not found", { status: 404 });
      }
      if (parts.length !== 2 || !RUN_ID.test(runId) || !NAME.test(name)) {
        return new Response("not found", { status: 404 });
      }
      const stored = await o.blobs.open(runId, name);
      if (!stored) return new Response("not found", { status: 404 });
      return new Response(stored.file, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(stored.size),
          "cache-control": "no-store",
        },
      });
    },
  };
}

/** True for a loopback or private-network name, where plain http is acceptable. */
function plainHttpOk(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "[::1]" ||
    h.endsWith(".internal") || // Railway private networking, Fly, GCP
    h.endsWith(".local") ||
    h.endsWith(".svc") ||
    h.endsWith(".svc.cluster.local")
  );
}

/**
 * The lane's side: an `ArtifactBytes` that fetches from the main service. Anything but a 200 is
 * "not there" (the lane then refuses the request); so is a body over the cap. Redirects are not
 * followed, so the token never goes anywhere the configured URL did not name.
 */
export function httpArtifacts(o: {
  baseUrl: string;
  token: string;
  fetch?: SafeFetch;
  maxBytes?: number;
}): ArtifactBytes {
  const base = new URL(o.baseUrl);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && plainHttpOk(base.hostname))) {
    throw new Error(
      "TURNTABLE_RELEASE_ARTIFACT_URL must be https (plain http only for a loopback or private-network host)",
    );
  }
  if (base.username || base.password) {
    throw new Error("TURNTABLE_RELEASE_ARTIFACT_URL must not carry credentials");
  }
  const token = checkFetchToken(o.token);
  const max = o.maxBytes ?? MAX_FETCH_BYTES;
  // The control plane's one outbound client: addresses validated and pinned, redirects refused
  // (the token goes only where the configured URL names), the body capped. Only the main
  // service's own host, from the configured URL, may be a private-network address.
  const f: SafeFetch =
    o.fetch ??
    createHttpClient({
      allowHosts: [base.hostname.replace(/^\[|\]$/g, "")],
      maxRedirects: 0,
      maxBytes: max,
      timeoutMs: 300_000,
      userAgent: "turntable",
    }).fetch;
  return {
    async read(runId, name) {
      if (!RUN_ID.test(runId) || !NAME.test(name)) return undefined;
      // A path on the configured URL (a service mounted under a prefix) is kept.
      const url = new URL(
        `${base.pathname.replace(/\/+$/, "")}${ARTIFACT_FETCH_PREFIX}${encodeURIComponent(runId)}/${encodeURIComponent(name)}`,
        base,
      );
      let res: Response;
      try {
        res = await f(url, {
          headers: { authorization: `Bearer ${token}` },
          redirect: "manual",
          maxBytes: max,
          signal: AbortSignal.timeout(300_000),
        });
      } catch {
        return undefined;
      }
      if (res.status !== 200 || !res.body) return undefined;
      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > max) return undefined;
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
          size += c.length;
          if (size > max) return undefined;
          chunks.push(c);
        }
      } catch {
        return undefined;
      }
      return Buffer.concat(chunks);
    },
  };
}
