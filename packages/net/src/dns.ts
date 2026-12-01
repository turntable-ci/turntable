// Async DNS for every outbound host (#724). The resolver is c-ares (`dns.Resolver`), which talks
// to the name servers on its own sockets, so a slow or dead resolver never occupies the libuv
// threadpool the way `getaddrinfo` (`dns.lookup`) does. Answers are cached by TTL and concurrent
// lookups of one name share a query. This only finds addresses; the caller still validates every
// one and pins the connection to it.
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

export interface CachedResolverOptions {
  /** Lowest cache time, so a TTL of 0 does not defeat the cache. Default 5000 ms. */
  minTtlMs?: number;
  /** Highest cache time. Default 300000 ms. */
  maxTtlMs?: number;
  /** How long a failure is remembered. Default 2000 ms. */
  negativeTtlMs?: number;
  /** Per-query timeout handed to c-ares, in ms. Default 4000. */
  queryTimeoutMs?: number;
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

/** A resolver with a TTL cache. Names that are IP literals are returned as they are. */
export function createCachedResolver(o: CachedResolverOptions = {}): HostResolver {
  const minTtl = o.minTtlMs ?? 5_000;
  const maxTtl = o.maxTtlMs ?? 300_000;
  const negTtl = o.negativeTtlMs ?? 2_000;
  const now = o.now ?? Date.now;
  let cares: Resolver | undefined;
  const query =
    o.query ??
    (async (host: string, family: 4 | 6) => {
      cares ??= new Resolver({ timeout: o.queryTimeoutMs ?? 4_000, tries: 1 });
      return family === 4
        ? await cares.resolve4(host, { ttl: true })
        : await cares.resolve6(host, { ttl: true });
    });
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<string[]>>();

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
            cache.set(key, { until: now() + negTtl, error: err });
            throw err;
          }
          const ttl = rows.length ? Math.min(...rows.map((r) => r.ttl)) * 1000 : 0;
          const addresses = rows.map((r) => r.address);
          cache.set(key, {
            until: now() + Math.min(maxTtl, Math.max(minTtl, ttl)),
            addresses,
          });
          if (cache.size > 1024) cache.delete(cache.keys().next().value as string);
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
