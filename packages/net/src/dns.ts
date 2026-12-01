// Async DNS for every outbound host (#724). The resolver is c-ares (`Bun.dns.lookup` with the
// c-ares backend, i.e. ares_getaddrinfo), which talks to the name servers on its own sockets, so a
// slow or dead resolver never occupies the libuv threadpool the way `getaddrinfo` does. Unlike
// `resolve4`/`resolve6`, it reads the hosts file and the resolv.conf `search` list, so short
// service names and `--add-host` names keep working. Answers are cached by TTL and concurrent
// lookups of one name share a query. This only finds addresses; the caller still validates every
// one and pins the connection to it.
import { isIP } from "node:net";

export interface CachedResolverOptions {
  /** Lowest cache time, so a TTL of 0 does not defeat the cache. Default 5000 ms. */
  minTtlMs?: number;
  /** Highest cache time. Default 300000 ms. */
  maxTtlMs?: number;
  /** How long a failure is remembered. Default 2000 ms. */
  negativeTtlMs?: number;
  /** Test seam: the two record queries, each returning addresses with a TTL in seconds. */
  query?: (host: string, family: 4 | 6) => Promise<{ address: string; ttl: number }[]>;
  now?: () => number;
}

export type HostResolver = (host: string) => Promise<string[]>;

interface Entry {
  until: number;
  addresses?: string[];
  error?: Error;
}

/** True for "the name has no record of this family", which is a complete answer, not a fault. */
function isAbsent(e: unknown): boolean {
  const code = String((e as { code?: unknown })?.code ?? "");
  return /^(DNS_)?(ENOTFOUND|ENODATA)$/.test(code);
}

/** A resolver with a TTL cache. Names that are IP literals are returned as they are. */
export function createCachedResolver(o: CachedResolverOptions = {}): HostResolver {
  const minTtl = o.minTtlMs ?? 5_000;
  const maxTtl = o.maxTtlMs ?? 300_000;
  const negTtl = o.negativeTtlMs ?? 2_000;
  const now = o.now ?? Date.now;
  // The caller bounds the wait (`resolveMs`); c-ares gives up on its own after its default tries.
  const query =
    o.query ??
    (async (host: string, family: 4 | 6) => {
      const rows = (await Bun.dns.lookup(host, { family, backend: "c-ares" })) as {
        address: string;
        ttl?: number;
      }[];
      return rows.map((r) => ({ address: r.address, ttl: r.ttl ?? 0 }));
    });
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<string[]>>();
  const MAX_ENTRIES = 1024;
  // Every write goes through here so failures are bounded too: drop expired entries, then the oldest.
  const store = (key: string, e: Entry): void => {
    cache.delete(key);
    cache.set(key, e);
    if (cache.size <= MAX_ENTRIES) return;
    const t = now();
    for (const [k, v] of cache) if (v.until <= t) cache.delete(k);
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  };

  return async (host) => {
    if (isIP(host)) return [host];
    const key = host.toLowerCase();
    // c-ares does not read the hosts file; the loopback names are answered here (callers still refuse them unless allowed).
    if (key === "localhost" || key.endsWith(".localhost")) return ["127.0.0.1", "::1"];
    const hit = cache.get(key);
    if (hit && hit.until > now()) {
      if (hit.error) throw hit.error;
      return [...(hit.addresses as string[])];
    }
    let p = inflight.get(key);
    if (!p) {
      p = (async () => {
        try {
          const [a, b] = await Promise.allSettled([query(key, 4), query(key, 6)]);
          const rows = [a, b].flatMap((r) => (r.status === "fulfilled" ? r.value : []));
          if (rows.length === 0 && [a, b].some((r) => r.status === "rejected")) {
            const failed = [a, b].find((r) => r.status === "rejected") as PromiseRejectedResult;
            const err =
              failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
            store(key, { until: now() + negTtl, error: err });
            throw err;
          }
          const ttl = rows.length ? Math.min(...rows.map((r) => r.ttl)) * 1000 : 0;
          const addresses = rows.map((r) => r.address);
          // One family faulted (timeout, SERVFAIL, REFUSED) while the other answered: the answer is
          // usable now but incomplete, so it is not kept for a full TTL.
          const partial = [a, b].some((r) => r.status === "rejected" && !isAbsent(r.reason));
          const keep = partial ? negTtl : Math.min(maxTtl, Math.max(minTtl, ttl));
          store(key, { until: now() + keep, addresses });
          return addresses;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
    }
    return [...(await p)];
  };
}

/** The process-wide resolver: c-ares with a TTL cache. */
export const resolveHost: HostResolver = createCachedResolver();

/** The same c-ares lookup with no cache, for health probes that must time a real query. */
export const resolveHostUncached: HostResolver = createCachedResolver({
  minTtlMs: 0,
  maxTtlMs: 0,
  negativeTtlMs: 0,
});
