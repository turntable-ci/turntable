// The channel between the worker and the release lane. A publish job must reach the lane's
// release proxy, and only the lane can say who may: the worker asks, per attempt, and the lane
// answers with an endpoint and an attempt-scoped proxy credential. The publish credential never
// travels, not even to the proxy's client: it stays in the lane.
//
// Transport: a unix socket (default, mode 0600 in a 0700 directory), or TCP with mutual TLS for
// split hosts. Each request carries an HMAC under a key shared by the lane and the worker. The
// worker holds that key only as a request key: knowing it lets a process ask, never publish. The
// lane re-verifies everything itself before it registers anything (the attempt is running as the
// release class in the run's job, the lane signed the run, the pin, the tag, no freeze), and the
// facts that matter most come from the lane's own file, not from rows the worker can write.
import { dirname } from "node:path";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { and, eq } from "drizzle-orm";
import { canonicalJson } from "../audit/chain";
import type { Db } from "../db";
import { getProject } from "../db/repos";
import * as s from "../db/schema";
import { LaneConfigError, type LaneConfig, type TargetFields } from "./config";
import type { ReleaseProxy } from "./proxy";

const VERSION = "longshore-release-channel/v1";
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_SKEW_MS = 60_000;
const MAX_BODY = 4096;
/** A config message may carry a lane secret (up to 16 KiB, so up to a few times that escaped). */
const MAX_CONFIG_BODY = 128 * 1024;

export type ChannelOp = "register" | "revoke" | "health" | "config";

/** What the config channel does: each is one change to the lane's own configuration (or a read). */
export const CONFIG_ACTIONS = [
  "snapshot",
  "pin_repo",
  "target_set",
  "target_delete",
  "secret_set",
  "version",
  "key_init",
  "key_public",
  "signing_changed",
  "cosign_set",
  "cosign_remove",
  "cosign_list",
  "npm_waits_set",
  "approver_revoke",
  "approver_list",
  "approval_policy_get",
] as const;
/** Actions about an org's signing keys and approvers: they name an org and no project. */
const ORG_ACTIONS: readonly string[] = [
  "key_init",
  "key_public",
  "approver_revoke",
  "approver_list",
  "approval_policy_get",
];
/**
 * Actions the channel refuses on purpose. The config key and the client certificate both live on
 * the main service, so a message they authorise is authorised by main alone. Pinning an approver
 * key or setting the approval policy decides who may approve a release: that authority must not
 * sit with main, so both are done only in the lane's own process (`turntable release approver pin`,
 * `turntable release approval-policy set`). Revoking a key and reading stay on the channel, since
 * they can only deny a release.
 */
const LANE_CLI_ONLY: readonly string[] = ["approver_pin", "approval_policy_set"];
export type ConfigAction = (typeof CONFIG_ACTIONS)[number];

/** The MAC fields of a config message: the action and the canonical form of its arguments. */
export const configFields = (action: string, args: unknown): string[] => [
  action,
  canonicalJson(args),
];

/** The MAC of a request: HMAC-SHA256 over the version, the operation, the fields and the time. */
export function channelMac(
  key: Buffer | string,
  op: ChannelOp,
  fields: readonly string[],
  ts: number,
): string {
  return createHmac("sha256", key)
    .update([VERSION, op, ...fields, String(ts)].join("\n"))
    .digest("hex");
}

export const registerFields = (a: {
  orgId: string;
  projectId: string;
  runId: string;
  jobId: string;
  attemptId: string;
}): string[] => [a.orgId, a.projectId, a.runId, a.jobId, a.attemptId];

export type ChannelListen =
  | { unix: string }
  | {
      tcp: {
        host: string;
        port: number;
        tls: {
          cert: string;
          key: string;
          ca: string;
          /** Serve only the client certificate with this sha256 (hex of its DER), not any cert the CA signed. */
          clientSha256?: string;
        };
      };
    };

export interface ChannelOptions {
  db: Db;
  /** The release proxy. Absent on a lane that only takes configuration: a register is refused. */
  proxy?: ReleaseProxy | undefined;
  /** The shared request key. Absent on a configuration-only channel: no request is authentic. */
  key?: Buffer | string | undefined;
  listen: ChannelListen;
  /**
   * Lane configuration over the channel (#541), under its OWN request key: the worker's key lets
   * a process ask for a publish credential and nothing more, so it never opens this. Absent, the
   * config endpoint answers 404 and the instance's config ops are refused as "lane not configured".
   */
  config?: { key: Buffer | string; lane: LaneConfig } | undefined;
  /** How long a job's proxy credential lives. Default 2 hours. */
  ttlMs?: number;
  now?: () => number;
  log?: (m: string) => void;
  /**
   * Unix socket only: mode 0660 instead of 0600, so the main process, in the same group but another
   * uid, can connect (the isolated lane; the socket directory admits only that group).
   */
  socketGroup?: boolean;
}

export interface RunningChannel {
  stop(): void;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** True only for an attempt that is running, in this job, of this run, as the release class. */
async function attemptIsReleaseRunning(
  db: Db,
  a: { orgId: string; projectId: string; runId: string; jobId: string; attemptId: string },
): Promise<boolean> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({ state: s.jobAttempts.state, klass: s.jobAttempts.trustClass })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(
        and(
          eq(s.jobAttempts.id, a.attemptId),
          eq(s.jobAttempts.orgId, a.orgId),
          eq(s.jobAttempts.projectId, a.projectId),
          eq(s.jobAttempts.jobId, a.jobId),
          eq(s.jobs.runId, a.runId),
          eq(s.jobs.orgId, a.orgId),
          eq(s.jobs.projectId, a.projectId),
        ),
      )
      .limit(1);
    return row?.state === "running" && row.klass === "release";
  });
}

/** Serves the channel. Every refusal says why in a short code; none says anything about the credential. */
export async function startChannel(o: ChannelOptions): Promise<RunningChannel> {
  const now = o.now ?? Date.now;
  const seen = new Map<string, number>();
  // With no worker key, a random one nobody holds: every worker request fails its MAC.
  const requestKey = o.key ?? randomBytes(32);
  const fresh = (mac: string, at: number): boolean => {
    for (const [m, t] of seen) if (now() - t > 2 * MAX_SKEW_MS) seen.delete(m);
    if (seen.has(mac)) return false;
    seen.set(mac, at);
    return true;
  };
  const authentic = (op: ChannelOp, fields: string[], ts: number, mac: unknown): boolean => {
    if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) return false;
    if (!Number.isFinite(ts) || Math.abs(now() - ts) > MAX_SKEW_MS) return false;
    const want = Buffer.from(channelMac(requestKey, op, fields, ts), "hex");
    return timingSafeEqual(want, Buffer.from(mac, "hex"));
  };

  /** One config message: authentic under the config key, fresh, for a project of that org. */
  async function handleConfig(b: Record<string, unknown>, ts: number): Promise<Response> {
    const cfg = o.config!;
    const action = b.action;
    const args = b.args;
    if (typeof action === "string" && LANE_CLI_ONLY.includes(action))
      return json(403, { ok: false, reason: "lane_cli_only" });
    if (
      typeof action !== "string" ||
      !(CONFIG_ACTIONS as readonly string[]).includes(action) ||
      args === null ||
      typeof args !== "object" ||
      Array.isArray(args)
    )
      return json(400, { ok: false, reason: "malformed" });
    const mac = b.mac;
    if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac) || !Number.isFinite(ts))
      return json(401, { ok: false, reason: "bad_mac" });
    if (
      Math.abs(now() - ts) > MAX_SKEW_MS ||
      !timingSafeEqual(
        Buffer.from(channelMac(cfg.key, "config", configFields(action, args), ts), "hex"),
        Buffer.from(mac, "hex"),
      )
    )
      return json(401, { ok: false, reason: "bad_mac" });
    if (!fresh(mac, now())) return json(401, { ok: false, reason: "replay" });
    const a = args as Record<string, unknown>;
    const orgId = typeof a.orgId === "string" && ID.test(a.orgId) ? a.orgId : undefined;
    const projectId =
      typeof a.projectId === "string" && ID.test(a.projectId) ? a.projectId : undefined;
    const orgLevel = ORG_ACTIONS.includes(action);
    if (!orgId || (!orgLevel && !projectId)) return json(400, { ok: false, reason: "malformed" });
    // The lane's own check: the project is the org's. A message cannot name another org's project.
    if (!orgLevel && !(await getProject(o.db, { orgId }, projectId!)))
      return json(404, { ok: false, reason: "no such project in that org" });
    // Every answer carries the config version after the change, read once the change is made.
    const done = (r: object): Response =>
      json(200, { ok: true, result: { ...r, config_version: cfg.lane.version } });
    try {
      switch (action as ConfigAction) {
        case "version":
          return done({});
        case "key_init": {
          const k = await cfg.lane.initKey(orgId, String(a.name ?? ""));
          return done({
            keyid: k.keyid,
            public_key_pem: k.publicKeyPem,
            created_at: k.createdAt,
          });
        }
        case "key_public": {
          const k = await cfg.lane.publicKey(orgId, String(a.name ?? ""));
          return done({
            keyid: k.keyid,
            public_key_pem: k.publicKeyPem,
            created_at: k.createdAt,
            status: "active",
          });
        }
        case "approver_revoke":
          return done({ revoked: cfg.lane.revokeApprover(orgId, String(a.id ?? "")) });
        case "approver_list":
          return done({ approvers: cfg.lane.listApprovers(orgId) });
        case "approval_policy_get":
          return done({ policy: cfg.lane.approvalPolicy(orgId) });
        case "snapshot":
          return done(await cfg.lane.snapshot(orgId, projectId!));
        case "signing_changed":
          cfg.lane.bumpVersion();
          return done({});
        case "pin_repo": {
          // The first pin of a project may come from main; changing it may not, or main could
          // point the tag check at a repository it controls. A re-pin is the lane's own CLI.
          const want = String(a.repo ?? "").toLowerCase();
          const have = cfg.lane.pinnedRepo(orgId, projectId!);
          if (have !== undefined && have !== want)
            return json(403, { ok: false, reason: "lane_cli_only" });
          // With TURNTABLE_RELEASE_REPO_PINS set, the environment is the only source of pins.
          if (cfg.lane.repoPinsFromEnv && have !== want)
            return json(403, { ok: false, reason: "lane_cli_only" });
          return done({ repo: cfg.lane.pinRepo(orgId, projectId!, String(a.repo ?? "")) });
        }
        case "target_set": {
          const target = cfg.lane.setTarget(
            orgId,
            projectId!,
            String(a.key ?? ""),
            (a.fields ?? {}) as TargetFields,
          );
          return done({ kind: target.kind });
        }
        case "target_delete":
          return done({ removed: cfg.lane.removeTarget(orgId, projectId!, String(a.key ?? "")) });
        case "cosign_set": {
          // The first key of a name may come from main; changing one that exists may not, or main
          // could swap the key a release is co-signed under. That is the lane's own CLI.
          const name = String((a.key as { name?: unknown } | null)?.name ?? "");
          const have = cfg.lane.listCosignKeys(orgId, projectId!).find((k) => k.name === name);
          if (have !== undefined) return json(403, { ok: false, reason: "lane_cli_only" });
          // Public material only; the lane validates it again and bumps its config version.
          return done({ key: cfg.lane.setCosignKey(orgId, projectId!, a.key) });
        }
        case "cosign_remove": {
          // Removing a co-signing requirement weakens the release: never over the channel.
          const name = String(a.name ?? "");
          if (cfg.lane.listCosignKeys(orgId, projectId!).some((k) => k.name === name))
            return json(403, { ok: false, reason: "lane_cli_only" });
          return done({
            removed: false,
          });
        }
        case "npm_waits_set": {
          if (typeof a.wait !== "boolean") return json(400, { ok: false, reason: "malformed" });
          return done({ wait: cfg.lane.setNpmWaitsForCosign(orgId, projectId!, a.wait) });
        }
        case "cosign_list":
          return done({ keys: cfg.lane.listCosignKeys(orgId, projectId!) });
        case "secret_set":
          return done(
            await cfg.lane.setSecret(
              orgId,
              projectId!,
              String(a.name ?? ""),
              String(a.value ?? ""),
              String(a.actor ?? "").slice(0, 100),
            ),
          );
      }
    } catch (e) {
      // A refusal of the input says what is wrong with it; anything else is not described.
      if (e instanceof LaneConfigError) return json(422, { ok: false, reason: e.message });
      throw e;
    }
    return json(400, { ok: false, reason: "malformed" });
  }

  async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (
      req.method !== "POST" ||
      (path !== "/v1/register" &&
        path !== "/v1/revoke" &&
        path !== "/v1/health" &&
        path !== "/v1/config")
    )
      return json(404, { ok: false, reason: "not_found" });
    if (path === "/v1/config" && !o.config) return json(404, { ok: false, reason: "not_found" });
    const raw = await req.text();
    if (raw.length > (path === "/v1/config" ? MAX_CONFIG_BODY : MAX_BODY))
      return json(413, { ok: false, reason: "too_large" });
    let b: Record<string, unknown>;
    try {
      b = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return json(400, { ok: false, reason: "malformed" });
    }
    const str = (k: string): string | undefined =>
      typeof b[k] === "string" && ID.test(b[k] as string) ? (b[k] as string) : undefined;
    const ts = typeof b.ts === "number" ? b.ts : Number.NaN;
    if (path === "/v1/config") return handleConfig(b, ts);
    // A side-effect-free liveness and key check, for `turntable doctor`: it reads and changes nothing.
    if (path === "/v1/health") {
      if (!authentic("health", [], ts, b.mac)) return json(401, { ok: false, reason: "bad_mac" });
      return json(200, { ok: true });
    }
    if (path === "/v1/revoke") {
      const attemptId = str("attemptId");
      if (!attemptId) return json(400, { ok: false, reason: "malformed" });
      if (!authentic("revoke", [attemptId], ts, b.mac))
        return json(401, { ok: false, reason: "bad_mac" });
      o.proxy?.release(attemptId);
      return json(200, { ok: true });
    }
    const orgId = str("orgId");
    const projectId = str("projectId");
    const runId = str("runId");
    const jobId = str("jobId");
    const attemptId = str("attemptId");
    if (!orgId || !projectId || !runId || !jobId || !attemptId)
      return json(400, { ok: false, reason: "malformed" });
    const ids = { orgId, projectId, runId, jobId, attemptId };
    if (!authentic("register", registerFields(ids), ts, b.mac))
      return json(401, { ok: false, reason: "bad_mac" });
    // A request seen before is not served again, whatever its content.
    if (!fresh(b.mac as string, now())) return json(401, { ok: false, reason: "replay" });
    // The lane's own checks, from the database and its own file; nothing the worker says counts.
    if (!(await attemptIsReleaseRunning(o.db, ids)))
      return json(403, { ok: false, reason: "attempt_not_release_running" });
    if (!o.proxy) return json(403, { ok: false, reason: "no_proxy" });
    const r = await o.proxy.register({ ...ids, ttlMs: o.ttlMs ?? 2 * 3600 * 1000 });
    if (!r.ok) return json(403, { ok: false, reason: r.reason });
    return json(200, {
      ok: true,
      endpoint: r.listen,
      username: r.credential.username,
      password: r.credential.password,
      caPem: r.credential.caPem,
      expiresAt: r.credential.expiresAt,
    });
  }

  const wrapped = async (req: Request): Promise<Response> => {
    try {
      return await handle(req);
    } catch (e) {
      o.log?.(`release channel: ${String(e)}`);
      return json(500, { ok: false, reason: "internal" });
    }
  };

  if ("unix" in o.listen) {
    const path = o.listen.unix;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
    const server = Bun.serve({ unix: path, fetch: wrapped });
    chmodSync(path, o.socketGroup ? 0o660 : 0o600);
    return {
      stop() {
        void server.stop(true);
        rmSync(path, { force: true });
      },
    };
  }
  const { host, port, tls } = o.listen.tcp;
  if (tls.clientSha256) {
    // Bun's server does not show the handler the client certificate, so a pinned certificate is
    // served by node:https, which checks the fingerprint on each connection before any request.
    return await serveWithPinnedClient(
      { host, port, tls: { ...tls, clientSha256: tls.clientSha256 } },
      wrapped,
    );
  }
  // Mutual TLS: a client without a certificate from the operator's CA is not served at all.
  const server = Bun.serve({
    hostname: host,
    port,
    tls: { cert: tls.cert, key: tls.key, ca: tls.ca, requestCert: true, rejectUnauthorized: true },
    fetch: wrapped,
  });
  return { stop: () => void server.stop(true) };
}

/** The sha256 of a certificate's DER as lower-case hex, from node's `fingerprint256` (AA:BB:...). */
const fingerprintHex = (fp256: string): string => fp256.replace(/:/g, "").toLowerCase();

/**
 * Mutual TLS that also pins the client: a certificate from the CA that is not the pinned one is
 * closed before any request is read, so a client holding another certificate of the same CA is
 * never served (the CA signs the lane's own server certificate too, so "from the CA" alone is not
 * "main"). The TLS layer is node:tls, which shows the peer certificate. The requests of this
 * channel are small and one per connection, so the HTTP layer is a minimal HTTP/1.1 reader
 * (a request line, headers, a Content-Length body; chunked bodies are refused) that hands a
 * Request to the same handler.
 */
async function serveWithPinnedClient(
  o: {
    host: string;
    port: number;
    tls: { cert: string; key: string; ca: string; clientSha256: string };
  },
  handler: (req: Request) => Promise<Response>,
): Promise<{ stop(): void }> {
  const want = Buffer.from(o.tls.clientSha256.toLowerCase(), "hex");
  const MAX_HEAD = 16 * 1024;
  const MAX_BODY_BYTES = MAX_CONFIG_BODY + 1024;
  const reply = (socket: TLSSocket, status: number, body = "", type = "text/plain"): void => {
    const data = Buffer.from(body);
    socket.end(
      Buffer.concat([
        Buffer.from(
          `HTTP/1.1 ${status} X\r\ncontent-type: ${type}\r\ncontent-length: ${data.length}\r\nconnection: close\r\n\r\n`,
        ),
        data,
      ]),
    );
  };
  const serve = async (socket: TLSSocket, head: string, body: Buffer): Promise<void> => {
    const [line, ...rest] = head.split("\r\n");
    const [method = "", target = "/"] = (line ?? "").split(" ");
    const headers = new Headers();
    for (const h of rest) {
      const at = h.indexOf(":");
      if (at > 0) headers.set(h.slice(0, at).trim(), h.slice(at + 1).trim());
    }
    const res = await handler(
      new Request(`https://${headers.get("host") ?? "lane"}${target}`, {
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body }),
      }),
    );
    const data = Buffer.from(await res.arrayBuffer());
    const out = [`HTTP/1.1 ${res.status} X`];
    res.headers.forEach((v, k) => {
      if (k !== "content-length" && k !== "transfer-encoding" && k !== "connection")
        out.push(`${k}: ${v}`);
    });
    out.push(`content-length: ${data.length}`, "connection: close", "", "");
    socket.end(Buffer.concat([Buffer.from(out.join("\r\n")), data]));
  };
  const server = createTlsServer(
    {
      cert: o.tls.cert,
      key: o.tls.key,
      ca: o.tls.ca,
      requestCert: true,
      rejectUnauthorized: true,
    },
    (socket) => {
      const have = Buffer.from(
        fingerprintHex(socket.getPeerCertificate().fingerprint256 ?? ""),
        "hex",
      );
      if (!socket.authorized || have.length !== want.length || !timingSafeEqual(have, want)) {
        socket.destroy();
        return;
      }
      socket.setTimeout(15_000, () => socket.destroy());
      socket.on("error", () => socket.destroy());
      let buf = Buffer.alloc(0);
      let started = false;
      socket.on("data", (chunk: Buffer) => {
        if (started) return;
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buf.length > MAX_HEAD) socket.destroy();
          return;
        }
        const head = buf.subarray(0, end).toString("latin1");
        if (/^transfer-encoding:/im.test(head)) return reply(socket, 411);
        const len = Number(/^content-length:\s*(\d+)\s*$/im.exec(head)?.[1] ?? "0");
        if (len > MAX_BODY_BYTES) return reply(socket, 413);
        if (buf.length - (end + 4) < len) return;
        started = true;
        serve(socket, head, buf.subarray(end + 4, end + 4 + len)).catch(() => {
          if (!socket.destroyed) reply(socket, 500);
        });
      });
    },
  );
  // A client that fails the handshake is not an error of the lane.
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, resolve);
  });
  server.on("error", () => {});
  return { stop: () => void server.close() };
}
