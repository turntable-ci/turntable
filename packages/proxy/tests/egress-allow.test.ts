// The egress allowlist (#704), at the proxy: the host syntax, the matcher, the ClientHello reader,
// and the conformance properties of a tunnel (an allowed host is reachable; a denied host, an IP
// literal, a rebinding name and an SNI that is not the CONNECT host are refused).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { createHttpClient } from "@turntable/net";
import { JobCa } from "../src/ca";
import {
  clientHelloSni,
  egressAllowed,
  egressHostProblem,
  normaliseEgressHosts,
} from "../src/egress-allow";
import { type RunningProxy, startProxy } from "../src/proxy";
import { AttemptRegistry } from "../src/registry";
import type { AuditEvent, SecretSource } from "../src/types";

describe("allowlist entries", () => {
  test("exact hosts and one-label wildcards are accepted, in any case", () => {
    for (const ok of [
      "registry.npmjs.org",
      "github.com",
      "*.githubusercontent.com",
      "*.pkg.dev",
      "Objects.GitHubUserContent.com",
      "xn--bcher-kva.example",
      "a-b.c-d.example.com",
    ]) {
      expect(egressHostProblem(ok)).toBeUndefined();
    }
  });

  test("IP literals are refused, metadata and private ranges included", () => {
    for (const ip of [
      "169.254.169.254",
      "10.0.0.1",
      "192.168.1.1",
      "172.16.0.1",
      "127.0.0.1",
      "8.8.8.8",
      "::1",
      "[::1]",
      "fd00::1",
      "[fe80::1]",
      "127.1",
      "0x7f.1",
      "2130706433.0",
    ]) {
      expect(egressHostProblem(ip)).toBeDefined();
    }
  });

  test("ports, schemes, paths and user info are refused", () => {
    expect(egressHostProblem("example.com:443")).toContain("port");
    expect(egressHostProblem("https://example.com")).toContain("scheme");
    expect(egressHostProblem("example.com/path")).toContain("path");
    expect(egressHostProblem("user@example.com")).toContain("user info");
    expect(egressHostProblem("[::1]:443")).toContain("IP");
  });

  test("a wildcard is one whole leftmost label over at least two labels", () => {
    for (const bad of [
      "*",
      "*.",
      "*.com",
      "*.*.example.com",
      "**.example.com",
      "a*.example.com",
      "*a.example.com",
      "a.*.example.com",
      "example.*",
    ]) {
      expect(egressHostProblem(bad)).toBeDefined();
    }
  });

  test("single-label, internal and malformed names are refused", () => {
    for (const bad of [
      "",
      " example.com",
      "example.com ",
      "localhost",
      "metadata",
      "foo.localhost",
      "printer.local",
      "metadata.google.internal",
      "nas.lan",
      "1.0.0.127.in-addr.arpa",
      "example.com.",
      "-bad.example.com",
      "bad_.example.com",
      "a..b.com",
      `${"a".repeat(64)}.com`,
      `${"a.".repeat(127)}com`,
    ]) {
      expect(egressHostProblem(bad)).toBeDefined();
    }
  });

  test("a list is lower-cased and de-duplicated, at most 100 entries, the first problem named", () => {
    expect(normaliseEgressHosts(["A.example.com", "a.example.com", "*.b.example.com"])).toEqual({
      ok: true,
      hosts: ["a.example.com", "*.b.example.com"],
    });
    const bad = normaliseEgressHosts(["ok.example.com", "10.0.0.1"]);
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.reason).toContain("10.0.0.1");
    const many = Array.from({ length: 101 }, (_, i) => `h${i}.example.com`);
    expect(normaliseEgressHosts(many).ok).toBe(false);
  });
});

describe("matching a CONNECT against the list", () => {
  const list = ["registry.example.com", "*.cdn.example.com"];
  test("exact hosts and exactly one label below a wildcard, on 443 only", () => {
    expect(egressAllowed(list, "registry.example.com", 443)).toBe(true);
    expect(egressAllowed(list, "REGISTRY.example.com", 443)).toBe(true);
    expect(egressAllowed(list, "a.cdn.example.com", 443)).toBe(true);
    expect(egressAllowed(list, "registry.example.com", 80)).toBe(false);
    expect(egressAllowed(list, "registry.example.com", 8443)).toBe(false);
    expect(egressAllowed(list, "cdn.example.com", 443)).toBe(false);
    expect(egressAllowed(list, "a.b.cdn.example.com", 443)).toBe(false);
    expect(egressAllowed(list, "xcdn.example.com", 443)).toBe(false);
    expect(egressAllowed(list, "registry.example.com.evil.test", 443)).toBe(false);
    expect(egressAllowed(list, "sub.registry.example.com", 443)).toBe(false);
    expect(egressAllowed(list, "registry.example.com.", 443)).toBe(false);
    expect(egressAllowed([], "registry.example.com", 443)).toBe(false);
    expect(egressAllowed(undefined, "registry.example.com", 443)).toBe(false);
  });

  test("an IP literal never matches, and an invalid entry matches nothing", () => {
    expect(egressAllowed(["169.254.169.254"], "169.254.169.254", 443)).toBe(false);
    expect(egressAllowed(["*.0.0.10"], "1.0.0.10", 443)).toBe(false);
    expect(egressAllowed(["*"], "anything.example.com", 443)).toBe(false);
    expect(egressAllowed(["*.com"], "example.com", 443)).toBe(false);
    expect(egressAllowed(["*.example.com"], "*.example.com", 443)).toBe(false);
  });
});

// ---- ClientHello parsing, on hand-built hellos ----

const u16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const u24 = (n: number): number[] => [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
function sniExt(names: string[]): number[] {
  const list = names.flatMap((n) => [0, ...u16(n.length), ...Buffer.from(n, "latin1")]);
  const body = [...u16(list.length), ...list];
  return [...u16(0), ...u16(body.length), ...body];
}
function hello(exts: number[], recordSize = 16384): Buffer {
  const body = [
    3,
    3,
    ...new Array(32).fill(7),
    0, // session id
    ...u16(2),
    0x13,
    0x01, // one suite
    1,
    0, // null compression
    ...u16(exts.length),
    ...exts,
  ];
  const hs = Buffer.from([1, ...u24(body.length), ...body]);
  const records: Buffer[] = [];
  for (let i = 0; i < hs.length; i += recordSize) {
    const part = hs.subarray(i, i + recordSize);
    records.push(Buffer.from([22, 3, 1, ...u16(part.length)]), part);
  }
  return Buffer.concat(records);
}

describe("reading the server name", () => {
  test("one host name is read, lower-cased", () => {
    expect(clientHelloSni(hello(sniExt(["Registry.Example.com"])))).toEqual({
      kind: "sni",
      name: "registry.example.com",
    });
  });
  test("a hello split over several records, and over several reads, is reassembled", () => {
    const h = hello(
      [...sniExt(["a.example.com"]), ...u16(0x0015), ...u16(300), ...new Array(300).fill(0)],
      50,
    );
    expect(clientHelloSni(h)).toEqual({ kind: "sni", name: "a.example.com" });
    for (let n = 0; n < h.length; n += 37) {
      expect(clientHelloSni(h.subarray(0, n)).kind).toBe("more");
    }
  });
  test("no SNI, two names, a repeated extension or an encrypted ClientHello is not a name", () => {
    expect(clientHelloSni(hello([]))).toEqual({ kind: "none" });
    expect(clientHelloSni(hello(sniExt(["a.example.com", "b.example.com"])))).toEqual({
      kind: "bad",
    });
    expect(
      clientHelloSni(hello([...sniExt(["a.example.com"]), ...sniExt(["b.example.com"])])),
    ).toEqual({ kind: "bad" });
    expect(
      clientHelloSni(hello([...sniExt(["public.example.com"]), ...u16(0xfe0d), ...u16(1), 0])),
    ).toEqual({ kind: "ech" });
  });
  test("anything that is not a TLS ClientHello is bad", () => {
    expect(clientHelloSni(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n")).kind).toBe("bad");
    expect(clientHelloSni(Buffer.from([22, 3, 1, 0, 4, 2, 0, 0, 0])).kind).toBe("bad");
    expect(clientHelloSni(Buffer.from([22, 9, 9, 0, 1, 1])).kind).toBe("bad");
    const h = hello(sniExt(["a.example.com"]));
    h[h.length - 1] = 0xff; // extension block no longer matches its length
    expect(["bad", "sni"]).toContain(clientHelloSni(h).kind);
    expect(clientHelloSni(hello(sniExt(["bad\u0000name.example.com"]))).kind).toBe("bad");
  });
});

// ---- the tunnel, through a running proxy ----

const ALLOWED = "registry.example.com";
const destCa = new JobCa({ label: "dest", now: Date.now(), ttlMs: 3_600_000 });
const registry = new AttemptRegistry();
const events: AuditEvent[] = [];
const source: SecretSource = { resolve: async () => ({ ok: false, reason: "none" }) };
let dest: tls.Server;
let destPort = 0;
let destConnections = 0;
let dialled: string[] = [];
let proxy: RunningProxy;
let rebindProxy: RunningProxy;
let rebindLookups: string[] = [];
let rebindAnswer: string[] = ["127.0.0.1"];

beforeAll(async () => {
  // The destination: a TLS server with certificates for the allowed names, echoing what it reads.
  dest = tls.createServer(
    {
      SNICallback: (name, cb) => {
        const leaf = destCa.leafFor(name);
        cb(null, tls.createSecureContext({ key: leaf.key, cert: leaf.cert }));
      },
      ...destCa.leafFor(ALLOWED),
    },
    (s) => s.on("data", (d) => s.write(`echo:${d}`)),
  );
  dest.on("connection", () => destConnections++);
  await new Promise<void>((r) => dest.listen(0, "127.0.0.1", () => r()));
  destPort = (dest.address() as net.AddressInfo).port;
  proxy = await startProxy({
    registry,
    source,
    audit: { record: async (e) => void events.push(e) },
    upstream: async () => new Response("no"),
    // Every allowed name is served by the local destination.
    tunnel: async (host) => {
      dialled.push(host);
      return net.connect(destPort, "127.0.0.1");
    },
    host: "127.0.0.1",
  });
  // The real validated client, with a resolver the test controls: what an attacker who owns the
  // allowed name's DNS could answer.
  const client = createHttpClient({
    resolve: async (h) => {
      rebindLookups.push(h);
      return rebindAnswer;
    },
    connectAttemptMs: 500,
  });
  rebindProxy = await startProxy({
    registry,
    source,
    audit: { record: async (e) => void events.push(e) },
    upstream: async () => new Response("no"),
    tunnel: (h, p) => client.tunnel(h, p),
    host: "127.0.0.1",
  });
});

afterAll(async () => {
  await proxy.close();
  await rebindProxy.close();
  dest.close();
});

let n = 0;
function attempt(egressAllowHosts: string[] = [ALLOWED, "*.cdn.example.com"]) {
  const attemptId = `allow${++n}`;
  const cred = registry.register({
    attemptId,
    orgId: "org",
    projectId: "proj",
    runId: "run",
    jobId: "job",
    rules: [],
    egressAllowHosts,
    ttlMs: 60_000,
  });
  return {
    attemptId,
    auth: `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString("base64")}`,
  };
}

async function connect(
  via: RunningProxy,
  auth: string,
  authority: string,
): Promise<{ raw: net.Socket; status: number }> {
  const raw = net.connect(via.port, via.host);
  await new Promise<void>((r, j) => {
    raw.once("connect", () => r());
    raw.once("error", j);
  });
  raw.on("error", () => {});
  raw.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${auth}\r\n\r\n`,
  );
  const head = await new Promise<string>((resolve) => {
    let buf = "";
    const onData = (d: Buffer): void => {
      buf += d.toString("latin1");
      if (buf.includes("\r\n\r\n")) {
        raw.off("data", onData);
        resolve(buf);
      }
    };
    raw.on("data", onData);
    raw.once("close", () => resolve(buf));
  });
  return { raw, status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0) };
}

/** TLS over an established tunnel. Resolves with the echoed reply, or undefined when cut. */
async function tlsOver(
  raw: net.Socket,
  servername: string | undefined,
): Promise<string | undefined> {
  const s = tls.connect({
    socket: raw,
    ...(servername === undefined ? {} : { servername }),
    ca: destCa.certPem,
    checkServerIdentity: () => undefined,
  });
  s.on("error", () => {});
  const ok = await new Promise<boolean>((r) => {
    s.once("secureConnect", () => r(true));
    s.once("close", () => r(false));
  });
  if (!ok) return undefined;
  return new Promise((r) => {
    s.once("data", (d) => (r(d.toString()), s.destroy()));
    s.once("close", () => r(undefined));
    s.write("ping");
  });
}

const reasonsFor = (attemptId: string): string[] =>
  events.filter((e) => e.attemptId === attemptId).map((e) => e.reason ?? e.kind);

describe("egress allowlist conformance", () => {
  test("an allowed host is reachable: a TLS session to it runs end to end", async () => {
    dialled = [];
    const { attemptId, auth } = attempt();
    for (const host of [ALLOWED, "a.cdn.example.com"]) {
      const { raw, status } = await connect(proxy, auth, `${host}:443`);
      expect(status).toBe(200);
      expect(await tlsOver(raw, host)).toBe("echo:ping");
    }
    expect(dialled).toEqual([ALLOWED, "a.cdn.example.com"]);
    expect(reasonsFor(attemptId)).toEqual(["egress_allowlist", "egress_allowlist"]);
  });

  test("a denied host is refused at CONNECT and nothing is dialled", async () => {
    dialled = [];
    const { attemptId, auth } = attempt();
    for (const authority of [
      "evil.example.com:443",
      "cdn.example.com:443",
      "a.b.cdn.example.com:443",
      `${ALLOWED}:80`,
      `${ALLOWED}:8443`,
      `sub.${ALLOWED}:443`,
    ]) {
      const { raw, status } = await connect(proxy, auth, authority);
      expect(status).toBe(403);
      raw.destroy();
    }
    expect(dialled).toEqual([]);
    expect(reasonsFor(attemptId).every((r) => r === "no_rule_for_host")).toBe(true);
  });

  test("an IP literal is refused, the metadata address included, even if a list names it", async () => {
    dialled = [];
    const { attemptId, auth } = attempt([ALLOWED, "169.254.169.254", "10.0.0.1"]);
    for (const ip of ["169.254.169.254", "10.0.0.1", "93.184.216.34", "127.0.0.1"]) {
      const { raw, status } = await connect(proxy, auth, `${ip}:443`);
      expect(status).toBe(403);
      raw.destroy();
    }
    // IPv6 literals do not even parse as an authority.
    const v6 = await connect(proxy, auth, "[::1]:443");
    expect(v6.status).toBe(400);
    expect(dialled).toEqual([]);
    expect(reasonsFor(attemptId).filter((r) => r === "ip_literal")).toHaveLength(4);
  });

  test("DNS rebinding is not a bypass: the proxy resolves the name itself and refuses a private answer", async () => {
    destConnections = 0;
    for (const answer of [
      ["127.0.0.1"],
      ["169.254.169.254"],
      ["10.1.2.3"],
      ["::1"],
      // One private record among public ones is still refused.
      ["93.184.216.34", "127.0.0.1"],
    ]) {
      rebindAnswer = answer;
      rebindLookups = [];
      const { attemptId, auth } = attempt();
      const { raw, status } = await connect(rebindProxy, auth, `${ALLOWED}:443`);
      expect(status).toBe(200);
      // The client's handshake never completes: the dial was refused after the name resolved.
      expect(await tlsOver(raw, ALLOWED)).toBeUndefined();
      expect(rebindLookups).toEqual([ALLOWED]);
      expect(reasonsFor(attemptId)).toContain("upstream_blocked");
    }
    // Nothing on loopback was reached, whatever the name said.
    expect(destConnections).toBe(0);
  });

  test("a name is resolved again for every tunnel, so a later private answer is refused too", async () => {
    rebindLookups = [];
    const { attemptId, auth } = attempt();
    rebindAnswer = ["127.0.0.1"];
    for (let i = 0; i < 2; i++) {
      const { raw } = await connect(rebindProxy, auth, `${ALLOWED}:443`);
      expect(await tlsOver(raw, ALLOWED)).toBeUndefined();
    }
    expect(rebindLookups).toEqual([ALLOWED, ALLOWED]);
    expect(reasonsFor(attemptId).filter((r) => r === "upstream_blocked")).toHaveLength(2);
  });

  test("an SNI that is not the CONNECT host is refused before anything is dialled", async () => {
    dialled = [];
    const { attemptId, auth } = attempt();
    const { raw, status } = await connect(proxy, auth, `${ALLOWED}:443`);
    expect(status).toBe(200);
    expect(await tlsOver(raw, "evil.example.com")).toBeUndefined();
    // Another allowed name is still a mismatch: the server name must be the host tunnelled to.
    const second = await connect(proxy, auth, `${ALLOWED}:443`);
    expect(await tlsOver(second.raw, "a.cdn.example.com")).toBeUndefined();
    expect(dialled).toEqual([]);
    expect(reasonsFor(attemptId).filter((r) => r === "sni_mismatch")).toHaveLength(2);
  });

  test("no SNI, an encrypted ClientHello or bytes that are not TLS are refused", async () => {
    dialled = [];
    const { attemptId, auth } = attempt();
    const a = await connect(proxy, auth, `${ALLOWED}:443`);
    a.raw.write(hello([]));
    await new Promise<void>((r) => a.raw.once("close", () => r()));
    const b = await connect(proxy, auth, `${ALLOWED}:443`);
    b.raw.write(hello([...sniExt([ALLOWED]), ...u16(0xfe0d), ...u16(1), 0]));
    await new Promise<void>((r) => b.raw.once("close", () => r()));
    const c = await connect(proxy, auth, `${ALLOWED}:443`);
    c.raw.write(`GET / HTTP/1.1\r\nHost: ${ALLOWED}\r\n\r\n`);
    await new Promise<void>((r) => c.raw.once("close", () => r()));
    expect(dialled).toEqual([]);
    const rs = reasonsFor(attemptId);
    expect(rs).toContain("no_sni");
    expect(rs).toContain("ech");
    expect(rs).toContain("not_tls");
  });

  test("passthrough hosts keep their own rules: any-depth wildcards, their ports, no SNI check", async () => {
    // Planning kept proxy_passthrough_hosts as they were (#704): the allowlist checks apply only
    // to allowlist tunnels. A follow-up may add an SNI check on 443 for passthrough.
    dialled = [];
    const attemptId = `pass${++n}`;
    const cred = registry.register({
      attemptId,
      orgId: "org",
      projectId: "proj",
      runId: "run",
      jobId: "job",
      rules: [],
      passthroughHosts: [{ host: "*.mirror.example.com", ports: [443, 8443] }],
      ttlMs: 60_000,
    });
    const auth = `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString("base64")}`;
    for (const authority of ["a.b.mirror.example.com:8443", "a.mirror.example.com:443"]) {
      const { raw, status } = await connect(proxy, auth, authority);
      expect(status).toBe(200);
      raw.write("not a ClientHello\r\n");
      raw.destroy();
    }
    // Dialled at once, before any byte of the tunnel was read: no ClientHello is waited for.
    expect(dialled).toEqual(["a.b.mirror.example.com", "a.mirror.example.com"]);
    expect(reasonsFor(attemptId)).toEqual(["passthrough", "passthrough"]);
  });

  test("an attempt without an allowlist gets no tunnel to the same host", async () => {
    const { attemptId, auth } = attempt([]);
    const { raw, status } = await connect(proxy, auth, `${ALLOWED}:443`);
    expect(status).toBe(403);
    raw.destroy();
    expect(reasonsFor(attemptId)).toEqual(["no_rule_for_host"]);
  });
});
