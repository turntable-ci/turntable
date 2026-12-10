// The cache service: the actions/cache v1 REST protocol (the `_apis/artifactcache` API that act's
// own cache server and actions/cache speak), served from the control plane with the namespace
// rules of #38. act v0.2.97 implements only this protocol, not the newer twirp service.
//
// The job reaches it at `<base>/_cache/<token>/` (that is what ACTIONS_CACHE_URL is set to). The
// token names a grant minted for one attempt: it fixes the job's namespace, which the client can
// neither see nor change, and it stops working when the attempt ends.
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import type { Db } from "../db";
import {
  cacheUsageByOrgClass,
  completeCacheEntry,
  completeCacheIds,
  deleteCompleteCacheEntries,
  deleteCacheEntry,
  evictCacheClass,
  existingCacheIds,
  expirePendingCache,
  PENDING_TTL_MS,
  findCacheEntry,
  getCacheEntryIn,
  growCacheEntry,
  reserveCacheEntry,
  touchCacheEntry,
} from "../db/repos";
import type { TrustClass } from "../trust";
import { type CacheGrant, CacheGrants } from "./grants";
import { CLASS_SHARE, readableNamespaces } from "./namespace";
import type { CacheBlobStore } from "./store";
import { canonicalizeArchive } from "./canon";
import {
  ArchiveError,
  ArchiveTooLargeError,
  DEFAULT_BASE,
  DEFAULT_RULES,
  type ArchiveRules,
} from "./tar";

export const CACHE_PREFIX = "/_cache/";
export const CACHE_TWIRP_PREFIX = "/twirp/github.actions.results.api.v1.CacheService/";
/** `/_cache/v2/blob?sig=<capability>`: the signed upload and download URLs of the v2 service. The capability rides in `sig` so the actions/cache client masks it in job logs. */
const V2_BLOB = "/_cache/v2/blob";
const V2_TTL_MS = 10 * 60_000;
const MAX_V2_UPLOADS = 16;
const MAX_V2_BLOCKS = 50_000;
const API = "/_apis/artifactcache";
const MAX_KEY = 512;

export type CacheOptions = {
  db: Db;
  store: CacheBlobStore;
  grants: CacheGrants;
  /** Bytes an org may hold in total. Each class gets a share (see CLASS_SHARE). */
  orgQuotaBytes: number;
  /** Largest single entry. */
  maxEntryBytes: number;
  /** Public base URL the sandbox reaches the service at, no trailing slash. */
  baseUrl: string;
  rules?: ArchiveRules;
  /** Told when an archive was stored with entries dropped at denied paths (a count, no names). */
  onNotice?: (g: CacheGrant, message: string) => void;
  /**
   * Most the unpacked contents of one archive may be, as a multiple of the size reserved for it
   * (default 8). Stops a compression bomb early, before it is written out.
   */
  maxExpansion?: number;
  /**
   * Serve the v2 twirp cache service (CreateCacheEntry, FinalizeCacheEntryUpload,
   * GetCacheEntryDownloadURL) next to v1. Off by default.
   */
  v2?: boolean;
  /**
   * The v2 client's bearer is ACTIONS_RUNTIME_TOKEN, which is the job's artifact credential when it
   * has one. This maps such a token to its attempt (never to anything else), so the v2 call lands
   * on that attempt's cache grant. A cache grant's own token is accepted without it.
   */
  attemptOfRuntimeToken?: (token: string) => string | undefined;
  now?: () => number;
  /** Whether the grant's attempt is still running (a revoked-by-state check). Default: yes. */
  isActive?: (g: CacheGrant) => Promise<boolean>;
};

const json = (status: number, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { "content-type": "application/json" },
  });

function parseContentRange(h: string | null): { start: number } | undefined {
  const m = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/.exec(h ?? "");
  return m ? { start: Number(m[1]) } : undefined;
}

export type CacheService = {
  /** Handles `/_cache/...`; undefined for any other path. */
  handle(req: Request): Promise<Response | undefined>;
  /** The URL a job's ACTIONS_CACHE_URL is set to for a grant token. */
  urlFor(token: string): string;
  /** What a job's ACTIONS_RESULTS_URL is set to for the v2 service (with a trailing slash). */
  resultsUrl: string;
  /** Whether the v2 service is on. */
  v2: boolean;
  grants: CacheGrants;
  /** Drops uploads that never committed, and evicts every org/class down to its quota. */
  sweep(): Promise<void>;
  /**
   * Evicts each org/class that is over its current quota, least recently used first, never an
   * entry a live upload or download is using. Run at boot and on the sweep timer, so lowering the
   * quota takes effect without waiting for an upload.
   */
  enforceQuota(): Promise<void>;
};

export function createCacheService(o: CacheOptions): CacheService {
  const now = o.now ?? Date.now;
  const rules = o.rules ?? DEFAULT_RULES;
  const base = o.baseUrl.replace(/\/+$/, "");
  const classLimit = (klass: string) =>
    Math.floor(o.orgQuotaBytes * (CLASS_SHARE[klass as TrustClass] ?? 0));

  // A generation per entry id. Dropping an entry (expiry, eviction, refusal) bumps it, which
  // aborts any upload still writing to it: an expired reservation can never recreate a file.
  const gens = new Map<number, number>();
  const genOf = (id: number) => gens.get(id) ?? 0;
  const bump = (id: number) => gens.set(id, genOf(id) + 1);
  const dropBlobs = async (ids: number[]) => {
    for (const id of ids) {
      bump(id);
      await o.store.delete(id).catch(() => {});
      states.delete(id);
      for (const set of pendingByAttempt.values()) set.delete(id);
    }
  };

  // Per entry: how many uploads are writing, and whether a commit has the staging file. A commit
  // waits for no one: it is refused while an upload is in flight, and uploads are refused once it
  // starts, so the bytes that were validated are the bytes that get served. Both checks and their
  // updates happen in one synchronous step after the awaits, so they cannot interleave.
  const states = new Map<number, { inflight: number; committing: boolean }>();
  const stateOf = (id: number) => {
    let st = states.get(id);
    if (!st) states.set(id, (st = { inflight: 0, committing: false }));
    return st;
  };
  // Uncommitted reservations per attempt, so one job cannot reserve without bound.
  const pendingByAttempt = new Map<string, Set<number>>();
  const MAX_PENDING_PER_GRANT = 16;
  const MAX_PENDING_PER_PROJECT_CLASS = 64;
  const finishPending = (attemptId: string, id: number) => {
    const set = pendingByAttempt.get(attemptId);
    set?.delete(id);
    if (set && set.size === 0) pendingByAttempt.delete(attemptId);
  };

  // Entries a download is streaming (or about to open). Eviction skips them; a hold that was never
  // released (a client that stopped reading) stops counting after HOLD_MAX_MS.
  const HOLD_MAX_MS = 30 * 60_000;
  const holds = new Map<number, Set<{ at: number }>>();
  const hold = (id: number): (() => void) => {
    const h = { at: now() };
    let set = holds.get(id);
    if (!set) holds.set(id, (set = new Set()));
    set.add(h);
    return () => {
      const cur = holds.get(id);
      cur?.delete(h);
      if (cur && cur.size === 0) holds.delete(id);
    };
  };
  // Checked at the moment eviction is about to delete an entry, so a hold taken meanwhile counts.
  const inUse = {
    has(id: number): boolean {
      const st = states.get(id);
      if (st && (st.inflight > 0 || st.committing)) return true;
      for (const h of holds.get(id) ?? []) if (now() - h.at < HOLD_MAX_MS) return true;
      return false;
    },
  };
  const holdBody = (res: Response, release: () => void): Response => {
    if (!res.body) {
      release();
      return res;
    }
    const reader = res.body.getReader();
    // highWaterMark 0: read only on demand, so the hold lasts as long as the client is reading.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          try {
            const r = await reader.read();
            if (r.done) {
              release();
              c.close();
            } else c.enqueue(r.value);
          } catch (err) {
            release();
            c.error(err);
          }
        },
        async cancel(why) {
          release();
          await reader.cancel(why).catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: res.status, headers: res.headers });
  };

  async function grantOf(token: string): Promise<CacheGrant | undefined> {
    const g = o.grants.verify(token);
    if (!g) return undefined;
    if (o.isActive && !(await o.isActive(g))) {
      o.grants.revoke(g.attemptId);
      return undefined;
    }
    return g;
  }

  // Keys whose archive was refused at commit, so a later miss can say why (bounded, in memory).
  // One bounded memory per org, so a noisy org cannot push another's reasons out.
  const refusedByOrg = new Map<string, Map<string, string>>();
  const refusedFor = (g: CacheGrant): Map<string, string> => {
    let m = refusedByOrg.get(g.own.orgId);
    if (!m) refusedByOrg.set(g.own.orgId, (m = new Map()));
    return m;
  };
  const refusedKey = (g: CacheGrant, key: string, version: string) =>
    [g.own.projectId, g.own.klass, g.own.refScope, key, version].join("\0");

  // Lookups are client-driven and unbounded, so each distinct hit/miss line is noted once per grant.
  const looked = new WeakMap<CacheGrant, Set<string>>();
  const noteLookup = (g: CacheGrant, message: string): void => {
    let seen = looked.get(g);
    if (!seen) looked.set(g, (seen = new Set()));
    if (seen.has(message)) return;
    seen.add(message);
    o.onNotice?.(g, message);
  };

  async function find(g: CacheGrant, url: URL, token: string): Promise<Response> {
    const keys = (url.searchParams.get("keys") ?? "")
      .split(",")
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k !== "" && k.length <= MAX_KEY);
    const version = url.searchParams.get("version") ?? "";
    if (keys.length === 0 || keys.length > 10 || version === "" || version.length > 128)
      return json(400, { error: "keys and version are required" });
    const found = await lookup(g, keys, version);
    if (!found) return json(204);
    return json(200, {
      result: "hit",
      archiveLocation: found.direct ?? `${base}${CACHE_PREFIX}${token}${API}/artifacts/${found.id}`,
      cacheKey: found.key,
    });
  }

  /** The first entry a grant may read for these keys, in the grant's namespace order. */
  async function lookup(
    g: CacheGrant,
    keys: string[],
    version: string,
  ): Promise<{ id: number; key: string; direct: string | null } | undefined> {
    // The namespaces searched are the grant's, in order; the client cannot add one.
    for (const ns of readableNamespaces(g.own, { releaseRestore: g.releaseRestore })) {
      const hit = await findCacheEntry(o.db, ns, keys, version);
      if (hit) {
        noteLookup(g, "cache: hit");
        // A bucket-backed store hands the job a short-lived URL for exactly this object, so the
        // archive goes bucket to sandbox and none of its bytes pass through the server. The
        // namespace was matched just above, so the entry is one this grant may read.
        // A job that cannot reach the bucket host (egress none, or only the proxy) keeps the server URL.
        const direct =
          g.egress === "open" ? ((await o.store.presignRead?.(hit.id, ns.orgId)) ?? null) : null;
        if (direct) await touchCacheEntry(o.db, ns, hit.id, now());
        return { id: hit.id, key: hit.key, direct };
      }
    }
    const why = keys.some((k) => refusedByOrg.get(g.own.orgId)?.has(refusedKey(g, k, version)))
      ? "entry refused at validation"
      : "no entry";
    noteLookup(g, `cache: miss (${why})`);
    return undefined;
  }

  async function reserve(g: CacheGrant, req: Request): Promise<Response> {
    let body: { key?: unknown; version?: unknown; cacheSize?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json(400, { error: "bad request body" });
    }
    const key = typeof body.key === "string" ? body.key.toLowerCase() : "";
    const version = typeof body.version === "string" ? body.version : "";
    const size = body.cacheSize;
    // The size is what is charged to the class and the most an upload may write: it must be a
    // real, positive number, so a reservation cannot be free and then grow.
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
      return json(400, { error: "cacheSize must be a positive integer" });
    const r = await reserveEntry(g, key, version, size);
    return "res" in r ? r.res : json(200, { cacheId: r.id });
  }

  /** Reserves an entry in the grant's own namespace; the Response is the refusal. */
  async function reserveEntry(
    g: CacheGrant,
    key: string,
    version: string,
    size: number,
  ): Promise<{ id: number } | { res: Response }> {
    if (
      key === "" ||
      key.length > MAX_KEY ||
      key.includes(",") ||
      version === "" ||
      version.length > 128
    )
      return { res: json(400, { error: "invalid key or version" }) };
    if (size > o.maxEntryBytes) return { res: json(413, { error: "cache entry is too large" }) };
    if ((pendingByAttempt.get(g.attemptId)?.size ?? 0) >= MAX_PENDING_PER_GRANT)
      return { res: json(429, { error: "too many uncommitted cache reservations for this job" }) };
    // Reclaim reservations that outlived the upload window, then make room inside this class's
    // share, never in another's.
    await dropBlobs(await expirePendingCache(o.db, now()));
    const room = await evictCacheClass(o.db, {
      orgId: g.own.orgId,
      klass: g.own.klass,
      limit: classLimit(g.own.klass),
      needed: size,
      staleBefore: now() - PENDING_TTL_MS,
      protect: inUse,
    });
    await dropBlobs(room.removed);
    if (!room.fits)
      return { res: json(413, { error: "cache quota for this trust class is full" }) };
    const r = await reserveCacheEntry(o.db, g.own, {
      key,
      version,
      size,
      now: now(),
      maxPendingBytes: Math.max(
        Math.floor(classLimit(g.own.klass) / 2),
        Math.min(classLimit(g.own.klass), o.maxEntryBytes),
      ),
      maxPendingCount: MAX_PENDING_PER_PROJECT_CLASS,
    });
    if ("pendingFull" in r)
      return {
        res: json(429, { error: "too many uncommitted cache reservations for this project" }),
      };
    if ("conflict" in r)
      return { res: json(409, { error: "a cache with this key and version exists" }) };
    let set = pendingByAttempt.get(g.attemptId);
    if (!set) pendingByAttempt.set(g.attemptId, (set = new Set()));
    set.add(r.id);
    return { id: r.id };
  }

  async function upload(g: CacheGrant, req: Request, id: number): Promise<Response> {
    // Writes go only to an entry of the grant's own namespace.
    const e = await getCacheEntryIn(o.db, g.own, id);
    if (!e) return json(400, { error: `cache ${id}: not reserved` });
    if (e.complete === 1) return json(400, { error: `cache ${id}: already complete` });
    const range = parseContentRange(req.headers.get("content-range"));
    if (!range) return json(400, { error: "Content-Range is required" });
    if (!req.body) return json(400, { error: "empty body" });
    // A commit that has started owns the staging file: no more writes.
    const st = stateOf(id);
    if (st.committing) return json(409, { error: `cache ${id}: commit in progress` });
    if (now() - e.createdAt >= PENDING_TTL_MS)
      return json(409, { error: `cache ${id}: the reservation expired` });
    st.inflight++;
    const gen = genOf(id);
    try {
      let offset = range.start;
      for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
        // Never past the reserved size, which is what the class was charged for.
        if (offset + chunk.length > e.size)
          return json(413, { error: "upload is larger than the reserved size" });
        // Every chunk needs a live pending row of the same generation: a reservation that was
        // reclaimed meanwhile ends the upload and leaves no file behind.
        const live = await getCacheEntryIn(o.db, g.own, id);
        if (
          genOf(id) !== gen ||
          !live ||
          live.complete === 1 ||
          now() - live.createdAt >= PENDING_TTL_MS
        ) {
          if (!live) await o.store.delete(id).catch(() => {});
          return json(409, { error: `cache ${id}: the reservation is gone` });
        }
        await o.store.write(id, offset, chunk);
        if (genOf(id) !== gen) {
          await o.store.delete(id).catch(() => {});
          return json(409, { error: `cache ${id}: the reservation is gone` });
        }
        offset += chunk.length;
      }
      return json(200);
    } finally {
      st.inflight--;
    }
  }

  async function commit(g: CacheGrant, req: Request, id: number): Promise<Response> {
    const e = await getCacheEntryIn(o.db, g.own, id);
    if (!e) return json(400, { error: `cache ${id}: not reserved` });
    if (e.complete === 1) return json(400, { error: `cache ${id}: already complete` });
    let declared = 0;
    try {
      declared = Number(((await req.json()) as { size?: unknown }).size ?? 0);
    } catch {
      // the size is optional
    }
    return commitStaged(g, id, e, e.size, declared);
  }

  /**
   * Validates and promotes the staged bytes of reserved entry `e`. `expect` is the exact size the
   * client says it uploaded (v1: the reserved size; v2: what Finalize names); `e.size` is what the
   * class was charged for.
   */
  async function commitStaged(
    g: CacheGrant,
    id: number,
    e: { key: string; version: string; size: number },
    expect: number,
    declared: number,
  ): Promise<Response> {
    // Take the staging file: refused while an upload is writing, and uploads are refused from now.
    const st = stateOf(id);
    if (st.committing) return json(409, { error: `cache ${id}: commit in progress` });
    if (st.inflight > 0) return json(409, { error: `cache ${id}: an upload is still in progress` });
    st.committing = true;
    const bad = async (status: number, msg: string) => {
      await deleteCacheEntry(o.db, g.own, id);
      await o.store.delete(id);
      bump(id);
      states.delete(id);
      finishPending(g.attemptId, id);
      return json(status, { error: msg });
    };
    try {
      const size = await o.store.stagedSize(id);
      if (size === null) return await bad(400, "nothing was uploaded");
      if (size !== expect) return await bad(400, "uploaded size does not match the reservation");
      if (declared > 0 && declared !== size) return await bad(400, "uploaded size does not match");
      // The client's bytes are never served back. Parse the staging file under every rule and
      // write a fresh archive of the entries that pass; that is what gets stored and served.
      const staged = await o.store.stagedPath(id);
      const scratch = await o.store.scratchPath(id);
      try {
        if (staged === null) throw new ArchiveError("blob is missing");
        const done = await canonicalizeArchive(
          staged,
          scratch,
          {
            ...rules,
            // What the client's tar ran in, so `../../.cache/x` resolves the way it does there.
            base: rules.base ?? g.workspace ?? DEFAULT_BASE,
            maxUncompressed: Math.min(rules.maxUncompressed, expect * (o.maxExpansion ?? 8)),
          },
          { maxOutputBytes: o.maxEntryBytes },
        );
        if (done.skipped > 0)
          o.onNotice?.(
            g,
            `cache: ${done.skipped} ${done.skipped === 1 ? "entry" : "entries"} dropped (denied paths)`,
          );
      } catch (err) {
        if (err instanceof ArchiveTooLargeError) return await bad(413, err.message);
        if (err instanceof ArchiveError) {
          const refused = refusedFor(g);
          if (refused.size >= 1000) refused.delete(refused.keys().next().value!);
          refused.set(refusedKey(g, e.key, e.version), err.message);
          // The client never prints a refused commit's body, so the reason goes to the job's log.
          // It can quote archive paths (the client's bytes): control characters are stripped.
          const reason = err.message.replace(/[^\x20-\x7e]/g, "?");
          const shownKey = e.key.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
          console.warn(
            `[turntable] cache: save refused at validation (attempt ${g.attemptId}, key ${shownKey}): ${reason}`,
          );
          o.onNotice?.(g, `cache: save refused at validation (key ${shownKey}): ${reason}`);
          return await bad(400, `archive refused: ${err.message}`);
        }
        throw err;
      }
      const canonSize = (await o.store.scratchSize(id)) ?? 0;
      if (canonSize > o.maxEntryBytes) return await bad(413, "cache entry is too large");
      // The re-emitted archive can differ in size from what was reserved: account for the real one.
      if (canonSize > e.size) {
        const room = await evictCacheClass(o.db, {
          orgId: g.own.orgId,
          klass: g.own.klass,
          limit: classLimit(g.own.klass),
          needed: canonSize - e.size,
          keep: id,
          staleBefore: now() - PENDING_TTL_MS,
          protect: inUse,
        });
        await dropBlobs(room.removed);
        if (!room.fits) return await bad(413, "cache quota for this trust class is full");
      }
      // Served only once renamed from the staging name; the row flips after the bytes are in place.
      await o.store.promote(id, g.own.orgId);
      await completeCacheEntry(o.db, g.own, id, canonSize, now());
      states.delete(id);
      finishPending(g.attemptId, id);
      return json(200);
    } catch (err) {
      st.committing = false;
      throw err;
    }
  }

  async function artifact(g: CacheGrant, req: Request, id: number): Promise<Response> {
    // Held from here, before any lookup, so eviction cannot delete the blob under this download.
    const release = hold(id);
    let streaming = false;
    try {
      // Served only from a namespace the grant may read, and only complete, validated entries.
      for (const ns of readableNamespaces(g.own, { releaseRestore: g.releaseRestore })) {
        const e = await getCacheEntryIn(o.db, ns, id);
        if (!e || e.complete !== 1) continue;
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
        const res = await o.store.read(
          id,
          ns.orgId,
          m
            ? { start: Number(m[1]), end: m[2] ? Number(m[2]) : Number.MAX_SAFE_INTEGER }
            : undefined,
        );
        if (!res) {
          // The blob is gone (a lost or ephemeral cache dir): drop the row so the key is a miss
          // and the next job can save it again, instead of a hit that never downloads.
          await dropBlobs(await deleteCompleteCacheEntries(o.db, [id]));
          return json(404, { error: "not found" });
        }
        await touchCacheEntry(o.db, ns, id, now());
        streaming = true;
        return holdBody(res, release);
      }
      return json(404, { error: "not found" });
    } finally {
      if (!streaming) release();
    }
  }

  // ---- v2 (twirp) ----
  //
  // actions/cache from v4.2 on talks to `<ACTIONS_RESULTS_URL>twirp/.../CacheService/<Method>` with
  // the job's ACTIONS_RUNTIME_TOKEN as a bearer, then moves the archive with Azure block-blob
  // requests to a "signed URL" the twirp reply names. Here the signed URLs are `/_cache/v2/blob?sig=<id>`,
  // where <id> is a random capability held in memory for one attempt, one entry and ten minutes.
  // Everything else is the v1 path: the same namespaces, quota, canonical re-emission and archive
  // rules, because an upload ends in `commitStaged` and a download in `artifact`.
  type V2Upload = {
    attemptId: string;
    key: string;
    version: string;
    createdAt: number;
    /** The last request that touched it: the ten minutes count from here, not from Create. */
    lastAt: number;
    /** The reserved entry: made at the first byte, when the size is known (Put Blob) or bounded. */
    id?: number;
    /** Spooled blocks, by Azure block id. */
    blocks: Map<string, { path: string; size: number }>;
    /** Bytes spooled or being spooled, across concurrent blocks. */
    spooled: number;
    /** Block ids being written now, and the next spool file number (never reused). */
    pending: Set<string>;
    nextBlock: number;
    /** Bytes reserved for the entry so far: blocks grow it, evicting only the growth. */
    reserved: number;
    /** Serializes growth so blocks that arrive together reserve one after another. */
    growing: Promise<unknown>;
    /** The one reservation, shared by blocks that arrive together. */
    reserving?: Promise<{ status: number; text: string } | undefined>;
    /** Bytes now in the staging blob; set when the upload is complete (Put Blob or block list). */
    bytes?: number;
    /** Requests in flight. Blocks run together; Put Blob, the block list and Finalize run alone. */
    inflight: number;
    exclusive: boolean;
  };
  /**
   * Grows the entry's reservation to cover `needed` bytes (rounded up a step), evicting only the
   * growth from the class, as v1 does chunk by chunk. A refusal is the Response to send.
   */
  function growV2(
    g: CacheGrant,
    u: V2Upload,
    id: number,
    needed: number,
  ): Promise<{ status: number; text: string } | undefined> {
    const run = async () => {
      if (needed <= u.reserved) return undefined;
      if (needed > o.maxEntryBytes) return { status: 413, text: "cache entry is too large" };
      const target = Math.min(o.maxEntryBytes, Math.ceil(needed / V2_GROW_STEP) * V2_GROW_STEP);
      const room = await evictCacheClass(o.db, {
        orgId: g.own.orgId,
        klass: g.own.klass,
        limit: classLimit(g.own.klass),
        needed: target - u.reserved,
        keep: id,
        staleBefore: now() - PENDING_TTL_MS,
        protect: inUse,
      });
      await dropBlobs(room.removed);
      if (!room.fits) return { status: 413, text: "cache quota for this trust class is full" };
      if (!(await growCacheEntry(o.db, g.own, id, target)))
        return { status: 409, text: "the reservation is gone" };
      u.reserved = target;
      return undefined;
    };
    const p = u.growing.then(run, run);
    u.growing = p.catch(() => {});
    return p;
  }
  const v2Uploads = new Map<string, V2Upload>();
  const v2Downloads = new Map<string, { attemptId: string; entryId: number; createdAt: number }>();
  const V2_GROW_STEP = 64 * 1024;
  const capability = () => randomBytes(24).toString("base64url");
  const v2Fresh = (t: number) => now() - t < V2_TTL_MS;

  /** Removes every spooled block file: none may outlive the upload that wrote it. */
  async function dropSpool(u: V2Upload): Promise<void> {
    for (const b of u.blocks.values()) await rm(b.path, { force: true }).catch(() => {});
    u.blocks.clear();
    u.spooled = 0;
  }
  async function v2Drop(cap: string, u: V2Upload): Promise<void> {
    v2Uploads.delete(cap);
    await dropSpool(u);
    if (u.id !== undefined && u.bytes === undefined) {
      // Never finalized: release the reservation.
      const g = o.grants.forAttempt(u.attemptId);
      if (g) await deleteCacheEntry(o.db, g.own, u.id).catch(() => {});
      await dropBlobs([u.id]);
      finishPending(u.attemptId, u.id);
    }
  }
  async function v2Expire(): Promise<void> {
    for (const [cap, u] of [...v2Uploads])
      if (!v2Fresh(u.lastAt) && u.inflight === 0 && !u.exclusive) await v2Drop(cap, u);
    for (const [cap, d] of [...v2Downloads]) if (!v2Fresh(d.createdAt)) v2Downloads.delete(cap);
  }
  const v2Count = (attemptId: string) =>
    [...v2Uploads.values()].filter((u) => u.attemptId === attemptId).length;

  const asObj = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const str = (b: Record<string, unknown>, ...names: string[]): string => {
    for (const n of names) {
      const v = b[n];
      if (typeof v === "string") return v;
      // A protobuf wrapper is a bare string in JSON; `{value}` is tolerated.
      const w = asObj(v).value;
      if (typeof w === "string") return w;
    }
    return "";
  };
  const twirpErr = (status: number, code: string, msg: string) => json(status, { code, msg });

  /** The grant a v2 call is for: the cache token itself, or the artifact token of the same attempt. */
  async function v2Grant(bearer: string): Promise<CacheGrant | undefined> {
    const direct = o.grants.verify(bearer);
    const attemptId = direct?.attemptId ?? o.attemptOfRuntimeToken?.(bearer);
    const g = direct ?? (attemptId ? o.grants.forAttempt(attemptId) : undefined);
    if (!g) return undefined;
    if (o.isActive && !(await o.isActive(g))) {
      o.grants.revoke(g.attemptId);
      return undefined;
    }
    return g;
  }

  async function twirp(req: Request, method: string): Promise<Response> {
    const m = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "");
    // The same answer for a bad token and an ended job.
    const g = await v2Grant(m?.[1] ?? "");
    if (!g) return twirpErr(401, "unauthenticated", "unauthorized");
    if (req.method !== "POST") return twirpErr(405, "bad_route", "twirp calls are POST");
    let body: Record<string, unknown>;
    try {
      body = asObj(await req.json());
    } catch {
      return twirpErr(400, "malformed", "bad request body");
    }
    await v2Expire();
    const key = str(body, "key").toLowerCase();
    const version = str(body, "version");
    if (
      key === "" ||
      key.length > MAX_KEY ||
      key.includes(",") ||
      version === "" ||
      version.length > 128
    )
      return twirpErr(400, "invalid_argument", "invalid key or version");
    switch (method) {
      case "CreateCacheEntry": {
        // An entry that exists in the namespace (or is being written) is not created again.
        const own = await findCacheEntry(o.db, g.own, [key], version);
        const dup = [...v2Uploads.values()].some(
          (u) => u.attemptId === g.attemptId && u.key === key && u.version === version,
        );
        if (own?.key === key || dup) return json(200, { ok: false, signed_upload_url: "" });
        if (v2Count(g.attemptId) >= MAX_V2_UPLOADS)
          return twirpErr(429, "resource_exhausted", "too many uncommitted cache uploads");
        const cap = capability();
        v2Uploads.set(cap, {
          attemptId: g.attemptId,
          key,
          version,
          createdAt: now(),
          lastAt: now(),
          blocks: new Map(),
          spooled: 0,
          reserved: 0,
          growing: Promise.resolve(),
          pending: new Set(),
          nextBlock: 0,
          inflight: 0,
          exclusive: false,
        });
        return json(200, { ok: true, signed_upload_url: `${base}${V2_BLOB}?sig=${cap}` });
      }
      case "FinalizeCacheEntryUpload": {
        const sizeRaw = body.size_bytes ?? body.sizeBytes;
        const size = Number(
          typeof sizeRaw === "string" ? sizeRaw : (asObj(sizeRaw).value ?? sizeRaw),
        );
        const hit = [...v2Uploads].find(
          ([, u]) => u.attemptId === g.attemptId && u.key === key && u.version === version,
        );
        if (!hit) return twirpErr(404, "not_found", "no upload for this key and version");
        const [cap, u] = hit;
        if (u.exclusive || u.inflight > 0 || u.id === undefined || u.bytes === undefined)
          return twirpErr(400, "failed_precondition", "the upload is not complete");
        if (!Number.isSafeInteger(size) || size <= 0 || size !== u.bytes) {
          await v2Drop(cap, u);
          return twirpErr(400, "invalid_argument", "uploaded size does not match");
        }
        const e = await getCacheEntryIn(o.db, g.own, u.id);
        if (!e) {
          await v2Drop(cap, u);
          return twirpErr(404, "not_found", "the reservation is gone");
        }
        u.exclusive = true;
        try {
          const res = await commitStaged(g, u.id, e, size, 0);
          if (res.status !== 200) {
            const msg = ((await res.json().catch(() => ({}))) as { error?: string }).error;
            // commitStaged already dropped the entry and its blobs.
            u.bytes = size;
            v2Uploads.delete(cap);
            await dropSpool(u);
            return twirpErr(res.status, "failed_precondition", msg ?? "refused");
          }
          v2Uploads.delete(cap);
          await dropSpool(u);
          return json(200, { ok: true, entry_id: String(u.id) });
        } finally {
          u.exclusive = false;
        }
      }
      case "GetCacheEntryDownloadURL": {
        const restore = body.restore_keys ?? body.restoreKeys;
        const keys = [
          key,
          ...(Array.isArray(restore) ? restore : [])
            .filter((k): k is string => typeof k === "string")
            .map((k) => k.trim().toLowerCase()),
        ].filter((k) => k !== "" && k.length <= MAX_KEY && !k.includes(","));
        if (keys.length > 10) return twirpErr(400, "invalid_argument", "too many restore keys");
        const found = await lookup(g, keys, version);
        if (!found) return json(200, { ok: false, signed_download_url: "", matched_key: "" });
        let url = found.direct;
        if (!url) {
          const cap = capability();
          v2Downloads.set(cap, { attemptId: g.attemptId, entryId: found.id, createdAt: now() });
          url = `${base}${V2_BLOB}?sig=${cap}`;
        }
        return json(200, { ok: true, signed_download_url: url, matched_key: found.key });
      }
      default:
        return twirpErr(404, "bad_route", "no such method");
    }
  }

  /** What the Azure client sends to a signed URL. */
  async function v2Blob(req: Request, url: URL): Promise<Response> {
    const cap = url.searchParams.get("sig") ?? "";
    const dl = v2Downloads.get(cap);
    if (dl) {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
      const g = o.grants.forAttempt(dl.attemptId);
      if (!g || !v2Fresh(dl.createdAt) || (o.isActive && !(await o.isActive(g))))
        return json(401, { error: "unauthorized" });
      return artifact(g, req, dl.entryId);
    }
    const u = v2Uploads.get(cap);
    const g = u ? o.grants.forAttempt(u.attemptId) : undefined;
    if (!u || !g || !v2Fresh(u.lastAt) || (o.isActive && !(await o.isActive(g))))
      return json(401, { error: "unauthorized" });
    if (req.method !== "PUT") return new Response(null, { status: 405 });
    if (u.bytes !== undefined || u.exclusive) return new Response(null, { status: 409 });
    const comp = url.searchParams.get("comp");
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (!req.body && comp !== "blocklist") return new Response("empty body", { status: 400 });
    if (comp !== "block" && comp !== "blocklist" && comp !== null)
      return new Response(null, { status: 400 });
    // Blocks of one upload run together (the client stages eight at a time). Put Blob and the block
    // list run alone, so they wait out nothing: they are refused while anything else is in flight.
    const alone = comp !== "block";
    if (alone && u.inflight > 0) return new Response(null, { status: 409 });
    // A Put Blob after staged blocks would leave their spool files uncharged and unreclaimed.
    if (comp === null && (u.blocks.size > 0 || u.pending.size > 0))
      return new Response(null, { status: 409 });
    u.inflight++;
    if (alone) u.exclusive = true;
    u.lastAt = now();
    try {
      if (comp === "blocklist") {
        const xml = await req.text();
        const ids = [...xml.matchAll(/<(?:Latest|Committed|Uncommitted)>([^<]+)</g)].map(
          (x) => x[1]!,
        );
        if (
          ids.length === 0 ||
          u.id === undefined ||
          new Set(ids).size !== ids.length ||
          ids.some((b) => !u.blocks.has(b))
        )
          return new Response("unknown block", { status: 400 });
        const id = u.id;
        const e = await getCacheEntryIn(o.db, g.own, id);
        // The v1 liveness rules: an expired or dropped reservation never recreates its file.
        if (!e || now() - e.createdAt >= PENDING_TTL_MS)
          return new Response("the reservation is gone", { status: 409 });
        const st = stateOf(id);
        if (st.committing) return new Response(null, { status: 409 });
        st.inflight++;
        const gen = genOf(id);
        try {
          let offset = 0;
          for (const b of ids) {
            const blk = u.blocks.get(b)!;
            const f = Bun.file(blk.path);
            for await (const chunk of f.stream() as unknown as AsyncIterable<Uint8Array>) {
              if (genOf(id) !== gen) {
                await o.store.delete(id).catch(() => {});
                return new Response("the reservation is gone", { status: 409 });
              }
              await o.store.write(id, offset, chunk);
              offset += chunk.length;
            }
          }
          if (genOf(id) !== gen) {
            await o.store.delete(id).catch(() => {});
            return new Response("the reservation is gone", { status: 409 });
          }
          for (const blk of u.blocks.values()) await rm(blk.path, { force: true });
          u.blocks.clear();
          u.bytes = offset;
        } finally {
          st.inflight--;
        }
        return new Response(null, { status: 201, headers: { etag: '"0x8DCA"' } });
      }
      // The first byte reserves the entry. A single Put Blob names its size (Content-Length); blocks
      // do not, so the reservation is the most this class share could hold, and the commit charges
      // the real size. Blocks that arrive together share the one reservation.
      if (u.id === undefined) {
        u.reserving ??= (async () => {
          const reserveBytes =
            comp === null && declared > 0
              ? declared
              : comp === null
                ? // A Put Blob that does not name its size: reserve the most this share could hold.
                  Math.min(o.maxEntryBytes, Math.floor(classLimit(g.own.klass) / 2))
                : // A block starts small: later blocks grow the reservation by what they add.
                  Math.min(o.maxEntryBytes, Math.max(declared, 1));
          if (reserveBytes <= 0)
            return { status: 413, text: "cache quota for this trust class is full" };
          const r = await reserveEntry(g, u.key, u.version, reserveBytes);
          if ("res" in r) return { status: r.res.status, text: await r.res.text() };
          u.id = r.id;
          u.reserved = reserveBytes;
          return undefined;
        })();
        const refused = await u.reserving;
        if (refused) {
          delete u.reserving;
          return new Response(refused.text, { status: refused.status });
        }
      }
      const id = u.id!;
      const e = await getCacheEntryIn(o.db, g.own, id);
      if (!e) return new Response("the reservation is gone", { status: 409 });
      const st = stateOf(id);
      if (st.committing) return new Response(null, { status: 409 });
      st.inflight++;
      const gen = genOf(id);
      try {
        if (comp === "block") {
          const blockId = url.searchParams.get("blockid") ?? "";
          if (blockId === "" || blockId.length > 128) return new Response(null, { status: 400 });
          // A staged id is never replaced: whoever holds the URL cannot swap a block the job staged.
          if (u.blocks.has(blockId) || u.pending.has(blockId))
            return new Response(null, { status: 409 });
          if (u.blocks.size + u.pending.size >= MAX_V2_BLOCKS)
            return new Response(null, { status: 400 });
          const path = `${await o.store.scratchPath(id)}.b${u.nextBlock++}`;
          u.pending.add(blockId);
          const w = Bun.file(path).writer();
          let n = 0;
          let ok = false;
          try {
            for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
              n += chunk.length;
              u.spooled += chunk.length;
              if (u.spooled > u.reserved) {
                const grown = await growV2(g, u, id, u.spooled);
                if (grown) return new Response(grown.text, { status: grown.status });
              }
              w.write(chunk);
            }
            await w.end();
            if (genOf(id) !== gen) return new Response("the reservation is gone", { status: 409 });
            u.blocks.set(blockId, { path, size: n });
            ok = true;
            return new Response(null, { status: 201, headers: { etag: '"0x8DCA"' } });
          } finally {
            u.pending.delete(blockId);
            if (!ok) {
              u.spooled -= n;
              await Promise.resolve(w.end()).catch(() => {});
              await rm(path, { force: true });
            }
          }
        }
        let offset = 0;
        for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
          if (offset + chunk.length > e.size) return new Response("too large", { status: 413 });
          await o.store.write(id, offset, chunk);
          if (genOf(id) !== gen) {
            await o.store.delete(id).catch(() => {});
            return new Response("the reservation is gone", { status: 409 });
          }
          offset += chunk.length;
        }
        u.bytes = offset;
        return new Response(null, { status: 201, headers: { etag: '"0x8DCA"' } });
      } finally {
        st.inflight--;
      }
    } catch (err) {
      console.error("turntable: cache v2 upload error", err);
      return new Response("internal error", { status: 500 });
    } finally {
      u.inflight--;
      if (alone) u.exclusive = false;
      u.lastAt = now();
    }
  }

  return {
    grants: o.grants,
    urlFor: (token) => `${base}${CACHE_PREFIX}${token}/`,
    resultsUrl: `${base}/`,
    v2: o.v2 === true,
    async enforceQuota() {
      for (const row of await cacheUsageByOrgClass(o.db)) {
        const limit = classLimit(row.klass);
        if (row.committedBytes + row.pendingBytes <= limit) continue;
        const r = await evictCacheClass(o.db, {
          orgId: row.orgId,
          klass: row.klass,
          limit,
          needed: 0,
          staleBefore: now() - PENDING_TTL_MS,
          protect: inUse,
          bestEffort: true,
        });
        await dropBlobs(r.removed);
      }
    },
    async sweep() {
      await v2Expire();
      await dropBlobs(await expirePendingCache(o.db, now()));
      await this.enforceQuota();
      // Files with no row at all (a write that raced a reclaim) are removed.
      const onDisk = await o.store.listIds();
      const live = await existingCacheIds(o.db, onDisk);
      await dropBlobs(onDisk.filter((id) => !live.has(id)));
      // Complete rows whose blob is gone (the cache dir was lost) are dropped: a miss, not a ghost.
      // Rows are read first: a blob is promoted before its row completes, so a row seen complete
      // already has its blob in the listing taken after.
      const complete = await completeCacheIds(o.db);
      const served = new Set(await o.store.listServedIds());
      const lost = complete.filter((id) => !served.has(id) && !inUse.has(id));
      await dropBlobs(await deleteCompleteCacheEntries(o.db, lost));
    },
    async handle(req) {
      const url = new URL(req.url);
      if (o.v2 === true) {
        try {
          if (url.pathname.startsWith(CACHE_TWIRP_PREFIX))
            return await twirp(req, url.pathname.slice(CACHE_TWIRP_PREFIX.length));
          if (url.pathname === V2_BLOB) return await v2Blob(req, url);
        } catch (err) {
          console.error("turntable: cache v2 error", err);
          return json(500, { error: "internal error" });
        }
      }
      if (!url.pathname.startsWith(CACHE_PREFIX)) return undefined;
      const rest = url.pathname.slice(CACHE_PREFIX.length);
      const slash = rest.indexOf("/");
      const token = slash < 0 ? rest : rest.slice(0, slash);
      const path = slash < 0 ? "" : rest.slice(slash);
      // The same answer for a bad token and an ended job: nothing says which.
      const g = await grantOf(token);
      if (!g) return json(401, { error: "unauthorized" });
      if (!path.startsWith(API)) return json(404, { error: "not found" });
      const route = path.slice(API.length);
      try {
        if (req.method === "GET" && route === "/cache") return await find(g, url, token);
        if (req.method === "POST" && route === "/caches") return await reserve(g, req);
        const m = /^\/(caches|artifacts)\/(\d{1,15})$/.exec(route);
        if (m) {
          const id = Number(m[2]);
          if (m[1] === "caches" && req.method === "PATCH") return await upload(g, req, id);
          if (m[1] === "caches" && req.method === "POST") return await commit(g, req, id);
          if (m[1] === "artifacts" && req.method === "GET") return await artifact(g, req, id);
        }
        if (req.method === "POST" && route === "/clean") return json(200);
        return json(404, { error: "not found" });
      } catch (err) {
        console.error("turntable: cache service error", err);
        return json(500, { error: "internal error" });
      }
    },
  };
}
