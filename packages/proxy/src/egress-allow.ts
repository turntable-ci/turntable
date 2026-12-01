// The egress allowlist (#704): which hosts a sandbox under `untrustedEgress: allowlist` may open a
// plain TLS tunnel to through the proxy, and the checks on that tunnel. Pure functions.
//
// - A list entry is an exact host (`registry.npmjs.org`) or `*.` plus a host (`*.npmjs.org`), where
//   the `*` stands for exactly one label: never `example.org` itself, never `a.b.example.org`.
// - IP literals, ports, schemes, paths, user info, single-label names and names under reserved or
//   internal suffixes are refused: the list names public hosts, nothing else.
// - A tunnel goes to port 443 only, and the TLS ClientHello's server name must equal the host the
//   client asked to CONNECT to (no SNI, a second name, or an encrypted ClientHello is refused).
import { isIP } from "node:net";

/** The most entries a project's list may hold. */
export const MAX_EGRESS_ALLOW_HOSTS = 100;

/** The only port an allowlisted host is reached on. */
export const EGRESS_ALLOW_PORT = 443;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Suffixes that never name a public host: an entry under one is refused. */
const RESERVED_SUFFIXES = new Set([
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "lan",
  "home",
  "corp",
  "arpa",
  "invalid",
  "onion",
]);

/**
 * Why `raw` is not a valid allowlist entry, or undefined when it is. Case does not matter (a
 * caller compares lower-cased), surrounding space does.
 */
export function egressHostProblem(raw: string): string | undefined {
  if (typeof raw !== "string" || raw === "") return "an empty host";
  if (raw !== raw.trim() || /\s/.test(raw)) return "a host may not contain spaces";
  if (raw.length > 253) return "a host is at most 253 characters";
  const h = raw.toLowerCase();
  if (h.includes("://")) return "a scheme is not allowed (a host name only)";
  if (h.includes("/")) return "a path is not allowed (a host name only)";
  if (h.includes("@")) return "user info is not allowed (a host name only)";
  if (h.startsWith("[") || isIP(h) !== 0) return "IP literals are not allowed";
  if (h.includes(":")) return "a port is not allowed (port 443 is implied)";
  if (h.endsWith(".")) return "a trailing dot is not allowed";
  let name = h;
  if (h.startsWith("*.")) name = h.slice(2);
  if (name.includes("*")) {
    return "a wildcard is only allowed as the whole leftmost label (*.example.com)";
  }
  const labels = name.split(".");
  if (labels.some((l) => !LABEL.test(l))) return "not a valid host name";
  if (labels.length < 2) {
    return h.startsWith("*.")
      ? "a wildcard needs at least two labels after it (*.example.com)"
      : "a single-label name is not allowed";
  }
  const top = labels.at(-1)!;
  // No public top-level label is numeric: this also refuses forms such as `127.1` or `0x7f.1`.
  if (/^[0-9]+$/.test(top) || /^0x[0-9a-f]+$/.test(top)) return "IP literals are not allowed";
  if (RESERVED_SUFFIXES.has(top)) return `names under .${top} are not public hosts`;
  return undefined;
}

/** The entries lower-cased and de-duplicated, or the first problem. */
export function normaliseEgressHosts(
  raw: readonly string[],
): { ok: true; hosts: string[] } | { ok: false; reason: string } {
  if (raw.length > MAX_EGRESS_ALLOW_HOSTS) {
    return { ok: false, reason: `at most ${MAX_EGRESS_ALLOW_HOSTS} hosts` };
  }
  const out: string[] = [];
  for (const h of raw) {
    const why = egressHostProblem(h);
    if (why) return { ok: false, reason: `${h}: ${why}` };
    const l = h.toLowerCase();
    if (!out.includes(l)) out.push(l);
  }
  return { ok: true, hosts: out };
}

/**
 * True when a CONNECT to `host:port` is allowed by the list: port 443, a host name (never an IP
 * literal), equal to an exact entry or exactly one label under a `*.` entry. Invalid entries
 * match nothing.
 */
export function egressAllowed(
  entries: readonly string[] | undefined,
  host: string,
  port: number,
): boolean {
  if (port !== EGRESS_ALLOW_PORT || !entries || entries.length === 0) return false;
  const h = host.toLowerCase();
  if (h.includes("*") || egressHostProblem(h) !== undefined) return false;
  return entries.some((raw) => {
    const e = raw.toLowerCase();
    if (egressHostProblem(e) !== undefined) return false;
    if (!e.startsWith("*.")) return e === h;
    const suffix = e.slice(1); // ".example.com"
    if (!h.endsWith(suffix)) return false;
    const label = h.slice(0, h.length - suffix.length);
    return label !== "" && !label.includes(".");
  });
}

/** What the first bytes of a tunnel say about its TLS server name. */
export type ClientHelloSni =
  /** Not enough bytes yet. */
  | { kind: "more" }
  /** A complete ClientHello with exactly one host name. */
  | { kind: "sni"; name: string }
  /** A complete ClientHello without a host name. */
  | { kind: "none" }
  /** A ClientHello whose real server name is hidden (encrypted ClientHello). */
  | { kind: "ech" }
  /** Not a TLS ClientHello, or one that is malformed or too large. */
  | { kind: "bad" };

/** The largest ClientHello read (handshake bytes). Post-quantum key shares fit well within it. */
export const MAX_CLIENT_HELLO = 32 * 1024;

const EXT_SERVER_NAME = 0x0000;
const EXT_ECH = 0xfe0d;
const EXT_ECH_OUTER = 0xfd00;

/**
 * Reads the server name from the start of a TLS stream: one ClientHello, possibly spread over
 * several handshake records. Anything that is not a well-formed ClientHello is `bad`, so a caller
 * that needs a name fails closed.
 */
export function clientHelloSni(buf: Uint8Array): ClientHelloSni {
  // Reassemble the handshake bytes from consecutive handshake records.
  const parts: Uint8Array[] = [];
  let have = 0;
  let off = 0;
  let need = -1;
  while (need < 0 || have < need) {
    if (buf.length < off + 5) return { kind: "more" };
    if (buf[off] !== 22) return { kind: "bad" };
    // Record versions 0x0301 to 0x0303 (TLS 1.0 framing for compatibility, up to 1.2).
    if (buf[off + 1] !== 3 || buf[off + 2]! < 1 || buf[off + 2]! > 3) return { kind: "bad" };
    const len = (buf[off + 3]! << 8) | buf[off + 4]!;
    if (len === 0 || len > 16384 + 2048) return { kind: "bad" };
    if (buf.length < off + 5 + len) return { kind: "more" };
    parts.push(buf.subarray(off + 5, off + 5 + len));
    have += len;
    off += 5 + len;
    if (need < 0 && have >= 4) {
      const first = concat(parts, 4);
      if (first[0] !== 1) return { kind: "bad" };
      need = 4 + ((first[1]! << 16) | (first[2]! << 8) | first[3]!);
      if (need > MAX_CLIENT_HELLO) return { kind: "bad" };
    }
  }
  const hs = concat(parts, need);
  return parseClientHello(hs.subarray(4));
}

function concat(parts: readonly Uint8Array[], n: number): Uint8Array {
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    if (at >= n) break;
    const take = Math.min(p.length, n - at);
    out.set(p.subarray(0, take), at);
    at += take;
  }
  return out;
}

function parseClientHello(b: Uint8Array): ClientHelloSni {
  let i = 0;
  const u8 = (): number => {
    if (i + 1 > b.length) throw new RangeError();
    return b[i++]!;
  };
  const u16 = (): number => (u8() << 8) | u8();
  const skip = (n: number): void => {
    if (i + n > b.length) throw new RangeError();
    i += n;
  };
  try {
    skip(2 + 32); // legacy_version, random
    skip(u8()); // legacy_session_id
    const suites = u16();
    if (suites === 0 || suites % 2 !== 0) return { kind: "bad" };
    skip(suites);
    const comp = u8();
    if (comp === 0) return { kind: "bad" };
    skip(comp);
    if (i === b.length) return { kind: "none" }; // no extensions at all
    const extLen = u16();
    const extEnd = i + extLen;
    if (extEnd !== b.length) return { kind: "bad" };
    let name: string | undefined;
    let seenSni = false;
    let ech = false;
    const seen = new Set<number>();
    while (i < extEnd) {
      const type = u16();
      const len = u16();
      const end = i + len;
      if (end > extEnd) return { kind: "bad" };
      // A repeated extension is malformed (RFC 8446 4.2) and could be read two ways.
      if (seen.has(type)) return { kind: "bad" };
      seen.add(type);
      if (type === EXT_ECH || type === EXT_ECH_OUTER) ech = true;
      if (type === EXT_SERVER_NAME) {
        seenSni = true;
        const listLen = u16();
        const listEnd = i + listLen;
        if (listEnd !== end) return { kind: "bad" };
        while (i < listEnd) {
          const nameType = u8();
          const nlen = u16();
          if (i + nlen > listEnd) return { kind: "bad" };
          if (nameType === 0) {
            // Exactly one host name: a second one is ambiguous.
            if (name !== undefined) return { kind: "bad" };
            const bytes = b.subarray(i, i + nlen);
            if (nlen === 0 || bytes.some((c) => c < 0x21 || c > 0x7e)) return { kind: "bad" };
            name = Buffer.from(bytes).toString("latin1").toLowerCase();
          }
          i += nlen;
        }
      }
      i = end;
    }
    if (ech) return { kind: "ech" };
    if (seenSni && name === undefined) return { kind: "bad" };
    return name === undefined ? { kind: "none" } : { kind: "sni", name };
  } catch {
    return { kind: "bad" };
  }
}
