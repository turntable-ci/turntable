// The per-repository git object store (#1031): the objects of every full-history and depth-N
// checkout of one repository, kept on the data volume so the next one asks GitHub only for what is
// new (`have` lines name what is stored).
//
// Isolation. One store is one directory, `<root>/<org id>/<forge repo id>/<trust class>`: never
// shared across orgs, repositories or trust classes, so an untrusted fork-PR fetch never writes to
// a store a protected job reads. The caller builds the directory with `storeDirFor`.
//
// Integrity. Objects are loose, zlib-deflated like git's own. Every object is verified when it is
// written (the fetch checks its sha-1) and again when it is read (the sha-1 of what comes off the
// disk), and a store that fails a read is wiped and refetched rather than trusted.
//
// The invariant that makes "present" mean "complete": an object is written only after everything it
// references is already there (blobs, then trees children first, then commits parents first, then
// tags). So at every instant, and after a crash, any object in the store has its whole closure in
// the store, and a fetch needs only ask whether an object exists. Nothing here needs a lock:
// writes are rename-into-place, and the tip and shape markers are one empty file each.
//
// Size. `evictStores` keeps the stores under one total cap, least recently used store first.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import type { GitObject, ObjectType } from "./git-fetch";

/** A stored object failed to read or verify: the store is not to be trusted. */
export class StoreCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreCorruptError";
  }
}

/** Most tips offered to the server as `have`. */
export const MAX_HAVES = 128;
/** Most tip markers kept per store (older ones are removed when a new one is added). */
const MAX_TIPS = 256;
/** A store used this recently is never evicted (a checkout may be reading it). */
export const STORE_MIN_IDLE_MS = 10 * 60 * 1000;

const PART = /^[A-Za-z0-9_-]{1,64}$/;
const TRUSTS: ReadonlySet<string> = new Set(["protected", "release", "trusted_pr", "untrusted_pr"]);

/**
 * The directory of the store for (org, forge repo id, trust class), or undefined when any part is
 * missing or not a plain name (fail closed: no store, so no sharing). Never built from a repo name.
 */
export function storeDirFor(
  root: string,
  key: { orgId: string; forgeRepoId: string | null | undefined; trust: string | undefined },
): string | undefined {
  const { orgId, forgeRepoId, trust } = key;
  if (!forgeRepoId || !trust || !TRUSTS.has(trust)) return undefined;
  if (!PART.test(orgId) || !PART.test(forgeRepoId)) return undefined;
  return join(root, orgId, forgeRepoId, trust);
}

const OID = /^[0-9a-f]{40}$/;
const TYPES: ReadonlySet<string> = new Set(["commit", "tree", "blob", "tag"]);

/** The oids an object references (a commit's tree and parents, a tree's entries bar gitlinks, a tag's target). */
export function refsOf(obj: GitObject): string[] {
  const out: string[] = [];
  if (obj.type === "commit") {
    const m = /^tree ([0-9a-f]{40})\n((?:parent [0-9a-f]{40}\n)*)author /.exec(
      new TextDecoder().decode(obj.data),
    );
    if (!m) throw new StoreCorruptError("a commit header is malformed");
    out.push(m[1] as string);
    for (const x of (m[2] as string).matchAll(/parent ([0-9a-f]{40})\n/g)) out.push(x[1] as string);
  } else if (obj.type === "tag") {
    const m = /^object ([0-9a-f]{40})\n/.exec(new TextDecoder().decode(obj.data.subarray(0, 64)));
    if (!m) throw new StoreCorruptError("a tag object is malformed");
    out.push(m[1] as string);
  } else if (obj.type === "tree") {
    const d = obj.data;
    let i = 0;
    while (i < d.length) {
      const sp = d.indexOf(0x20, i);
      const nul = sp < 0 ? -1 : d.indexOf(0, sp + 1);
      if (sp < 0 || nul < 0 || nul + 21 > d.length)
        throw new StoreCorruptError("a tree is malformed");
      if (new TextDecoder().decode(d.subarray(i, sp)) !== "160000")
        out.push(Buffer.from(d.subarray(nul + 1, nul + 21)).toString("hex"));
      i = nul + 21;
    }
  }
  return out;
}

export class ObjectStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(join(dir, "objects"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "tips"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "shapes"), { recursive: true, mode: 0o700 });
  }

  private path(oid: string): string {
    return join(this.dir, "objects", oid.slice(0, 2), oid.slice(2));
  }

  /** Marks the store used now (the LRU clock). */
  touch(): void {
    const p = join(this.dir, "used");
    try {
      const t = new Date();
      utimesSync(p, t, t);
    } catch {
      writeFileSync(p, "");
    }
  }

  has(oid: string): boolean {
    return OID.test(oid) && existsSync(this.path(oid));
  }

  /**
   * The object, verified against its sha-1, or undefined when it is not stored. A file that is
   * there but wrong throws `StoreCorruptError`.
   */
  read(oid: string, maxBytes: number): GitObject | undefined {
    if (!OID.test(oid)) return undefined;
    let raw: Buffer;
    try {
      raw = readFileSync(this.path(oid));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new StoreCorruptError("a stored object could not be read");
    }
    let plain: Buffer;
    try {
      plain = inflateSync(raw, { maxOutputLength: maxBytes + 64 });
    } catch {
      throw new StoreCorruptError("a stored object does not inflate");
    }
    const nul = plain.indexOf(0);
    const m =
      nul < 0 ? null : /^(commit|tree|blob|tag) (\d+)$/.exec(plain.toString("latin1", 0, nul));
    if (!m || !TYPES.has(m[1] as string) || Number(m[2]) !== plain.length - nul - 1)
      throw new StoreCorruptError("a stored object has a bad header");
    if (createHash("sha1").update(plain).digest("hex") !== oid)
      throw new StoreCorruptError("a stored object does not match its sha");
    return {
      type: m[1] as ObjectType,
      data: new Uint8Array(plain.buffer, plain.byteOffset + nul + 1, plain.length - nul - 1),
    };
  }

  /**
   * Writes verified objects, in an order that keeps the invariant (see the top of this file).
   * `objects` must be closed: everything an object references is in it or already stored.
   */
  write(objects: Map<string, GitObject>, checkpoint?: () => void): void {
    const done = new Set<string>();
    const put = (oid: string): void => {
      const obj = objects.get(oid) as GitObject;
      const p = this.path(oid);
      if (!existsSync(p)) {
        mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
        const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
        writeFileSync(
          tmp,
          deflateSync(
            Buffer.concat([Buffer.from(`${obj.type} ${obj.data.length}\0`), Buffer.from(obj.data)]),
          ),
          { mode: 0o600 },
        );
        renameSync(tmp, p);
      }
      done.add(oid);
    };
    // Iterative post-order: an object goes after the new objects it references.
    let n = 0;
    const order: ObjectType[] = ["blob", "tree", "commit", "tag"];
    for (const type of order) {
      for (const [root, o] of objects) {
        if (o.type !== type || done.has(root)) continue;
        const stack: { oid: string; refs: string[]; i: number }[] = [
          { oid: root, refs: refsOf(o).filter((r) => objects.has(r)), i: 0 },
        ];
        const open = new Set<string>([root]);
        while (stack.length > 0) {
          const top = stack[stack.length - 1] as { oid: string; refs: string[]; i: number };
          if (top.i < top.refs.length) {
            const r = top.refs[top.i++] as string;
            if (done.has(r) || open.has(r)) continue;
            open.add(r);
            stack.push({
              oid: r,
              refs: refsOf(objects.get(r) as GitObject).filter((x) => objects.has(x)),
              i: 0,
            });
            continue;
          }
          stack.pop();
          open.delete(top.oid);
          put(top.oid);
          n += 1;
          if (n % 512 === 0) checkpoint?.();
        }
      }
    }
  }

  /** The newest tips (commits and tags whose whole history is stored), the `have` lines of a fetch. */
  tips(max: number = MAX_HAVES): string[] {
    const dir = join(this.dir, "tips");
    let names: string[];
    try {
      names = readdirSync(dir).filter((n) => OID.test(n));
    } catch {
      return [];
    }
    return names
      .map((n) => ({ n, t: statSync(join(dir, n), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .toSorted((a, b) => b.t - a.t)
      .slice(0, max)
      .map((x) => x.n);
  }

  addTips(oids: string[]): void {
    const dir = join(this.dir, "tips");
    for (const oid of oids) {
      if (!OID.test(oid)) continue;
      const p = join(dir, oid);
      try {
        const t = new Date();
        utimesSync(p, t, t);
      } catch {
        writeFileSync(p, "");
      }
    }
    const all = readdirSync(dir).filter((n) => OID.test(n));
    if (all.length <= MAX_TIPS) return;
    const old = all
      .map((n) => ({ n, t: statSync(join(dir, n), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .toSorted((a, b) => a.t - b.t)
      .slice(0, all.length - MAX_TIPS);
    for (const x of old) rmSync(join(dir, x.n), { force: true });
  }

  /** Remembers a delivery shape (`full` or `depth-N`) that a job of this repository asked for. */
  noteShape(shape: string): void {
    if (!/^(full|depth-\d{1,4})$/.test(shape)) return;
    const p = join(this.dir, "shapes", shape);
    try {
      const t = new Date();
      utimesSync(p, t, t);
    } catch {
      writeFileSync(p, "");
    }
  }

  /** Empties the store (it failed a check). */
  wipe(): void {
    for (const d of ["objects", "tips"]) {
      rmSync(join(this.dir, d), { recursive: true, force: true });
      mkdirSync(join(this.dir, d), { recursive: true, mode: 0o700 });
    }
  }
}

/**
 * The delivery shapes jobs have asked of this store's repository, newest first (read-only: it
 * never creates the store). `{ fullHistory: true }` or `{ depth: N }`.
 */
export type Shape = { fullHistory: true } | { depth: number };
export function storedShapes(dir: string): Shape[] {
  let names: string[];
  try {
    names = readdirSync(join(dir, "shapes"));
  } catch {
    return [];
  }
  return names
    .map((n) => ({
      n,
      t: statSync(join(dir, "shapes", n), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    }))
    .toSorted((a, b) => b.t - a.t)
    .flatMap(({ n }): Shape[] => {
      if (n === "full") return [{ fullHistory: true as const }];
      const m = /^depth-(\d+)$/.exec(n);
      const d = m ? Number(m[1]) : 0;
      return d > 1 ? [{ depth: d }] : [];
    });
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else if (e.isFile()) total += (await stat(p).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

export interface EvictResult {
  /** Total bytes of all stores before eviction. */
  before: number;
  removed: string[];
}

/**
 * Keeps the stores under `<root>` within `capBytes` in total: least recently used first, never one
 * in `inUse` and never one used in the last `minIdleMs`. A cap of 0 removes every idle store.
 */
export async function evictStores(
  root: string,
  capBytes: number,
  inUse: ReadonlySet<string> = new Set(),
  minIdleMs: number = STORE_MIN_IDLE_MS,
  now: number = Date.now(),
): Promise<EvictResult> {
  const stores: { dir: string; bytes: number; used: number }[] = [];
  for (const org of await readdir(root).catch(() => [] as string[])) {
    for (const repo of await readdir(join(root, org)).catch(() => [] as string[])) {
      for (const trust of await readdir(join(root, org, repo)).catch(() => [] as string[])) {
        const dir = join(root, org, repo, trust);
        const st = await stat(join(dir, "used")).catch(() => stat(dir).catch(() => undefined));
        if (!st) continue;
        stores.push({ dir, bytes: await dirBytes(dir), used: st.mtimeMs });
      }
    }
  }
  let total = stores.reduce((n, s) => n + s.bytes, 0);
  const before = total;
  const removed: string[] = [];
  for (const s of stores.toSorted((a, b) => a.used - b.used)) {
    if (total <= capBytes) break;
    if (inUse.has(s.dir) || now - s.used < minIdleMs) continue;
    await rm(s.dir, { recursive: true, force: true });
    total -= s.bytes;
    removed.push(s.dir);
  }
  return { before, removed };
}
