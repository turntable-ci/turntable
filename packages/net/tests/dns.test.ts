// #724: DNS goes through c-ares with a TTL cache, never getaddrinfo, and a slow resolver cannot
// stall the event loop.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCachedResolver, createHttpClient } from "../src/index";
import { within } from "../../../scripts/perf-bound";

const ROOT = join(import.meta.dir, "../../..");
/** The event-loop lag the outbound watchdog (#693) treats as a stall. */
const LAG_LIMIT_MS = 250;

describe("cached resolver", () => {
  test("caches by TTL and shares in-flight queries", async () => {
    let calls = 0;
    let t = 0;
    const r = createCachedResolver({
      now: () => t,
      query: async (_h, f) => {
        calls += 1;
        return f === 4 ? [{ address: "93.184.216.34", ttl: 30 }] : [];
      },
    });
    const [a, b] = await Promise.all([r("example.com"), r("Example.com")]);
    expect(a).toEqual(["93.184.216.34"]);
    expect(b).toEqual(a);
    expect(calls).toBe(2); // one v4 and one v6 query, shared
    await r("example.com");
    expect(calls).toBe(2);
    t = 31_000;
    await r("example.com");
    expect(calls).toBe(4);
  });

  test("a failure is remembered briefly and rethrown", async () => {
    let calls = 0;
    const r = createCachedResolver({
      query: async () => {
        calls += 1;
        throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
      },
    });
    await expect(r("x.example")).rejects.toThrow("timeout");
    await expect(r("x.example")).rejects.toThrow("timeout");
    expect(calls).toBe(2);
  });

  test("an IP literal and localhost never query", async () => {
    const r = createCachedResolver({
      query: async () => {
        throw new Error("must not query");
      },
    });
    expect(await r("10.0.0.1")).toEqual(["10.0.0.1"]);
    expect(await r("localhost")).toContain("127.0.0.1");
  });
});

describe("cache faults", () => {
  const down = () => Object.assign(new Error("timeout"), { code: "ETIMEOUT" });

  test("one family timing out is not cached as a full answer", async () => {
    let t = 0;
    let calls = 0;
    const r = createCachedResolver({
      now: () => t,
      query: async (_h, f) => {
        calls += 1;
        if (f === 4) throw down();
        return [{ address: "2606:4700::1", ttl: 300 }];
      },
    });
    expect(await r("dual.example")).toEqual(["2606:4700::1"]);
    t = 3_000; // past the 2 s negative TTL, far inside the 300 s answer TTL
    await r("dual.example");
    expect(calls).toBe(4);
  });

  test("a family with no record is a complete answer and is cached", async () => {
    let t = 0;
    let calls = 0;
    const r = createCachedResolver({
      now: () => t,
      query: async (_h, f) => {
        calls += 1;
        if (f === 6) throw Object.assign(new Error("none"), { code: "DNS_ENODATA" });
        return [{ address: "93.184.216.34", ttl: 300 }];
      },
    });
    await r("v4.example");
    t = 3_000;
    await r("v4.example");
    expect(calls).toBe(2);
  });

  test("failed lookups are evicted, so the cache is bounded", async () => {
    let calls = 0;
    const r = createCachedResolver({
      negativeTtlMs: 600_000,
      query: async () => {
        calls += 1;
        throw down();
      },
    });
    for (let i = 0; i < 1100; i++) await r(`n${i}.example`).catch(() => {});
    calls = 0;
    await r("n0.example").catch(() => {}); // the oldest entry was dropped
    expect(calls).toBe(2);
    calls = 0;
    await r("n1099.example").catch(() => {}); // the newest is still held
    expect(calls).toBe(0);
  });

  test("expired failures are swept when the cache is full", async () => {
    let t = 0;
    let calls = 0;
    const r = createCachedResolver({
      now: () => t,
      negativeTtlMs: 1_000,
      query: async (h, f) => {
        calls += 1;
        if (h === "keep.example") return f === 4 ? [{ address: "93.184.216.34", ttl: 3600 }] : [];
        throw down();
      },
    });
    await r("keep.example");
    for (let i = 0; i < 1100; i++) {
      t += 1; // every failure but the last second's has expired by the time the map is full
      await r(`m${i}.example`).catch(() => {});
    }
    t += 5_000;
    calls = 0;
    await r("keep.example"); // a live answer survives the sweep
    expect(calls).toBe(0);
  });
});

describe("hosts file and search domains", () => {
  test("the default query asks c-ares through getaddrinfo-free Bun.dns, not resolve4", async () => {
    const orig = Bun.dns.lookup;
    const seen: unknown[] = [];
    (Bun.dns as { lookup: unknown }).lookup = async (_h: string, opts: unknown) => {
      seen.push(opts);
      return [{ address: "127.0.0.9", family: 4, ttl: 0 }];
    };
    try {
      const r = createCachedResolver();
      expect(await r("hostsonly.test")).toEqual(["127.0.0.9", "127.0.0.9"]);
    } finally {
      (Bun.dns as { lookup: unknown }).lookup = orig;
    }
    expect(seen.length).toBe(2);
    for (const o of seen) expect((o as { backend: string }).backend).toBe("c-ares");
  });
});

describe("event loop under slow DNS", () => {
  test("a resolver that never answers times out without lagging the loop", async () => {
    let maxLag = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      const n = performance.now();
      maxLag = Math.max(maxLag, n - last - 10);
      last = n;
    }, 10);
    const c = createHttpClient({
      resolveMs: 400,
      resolve: createCachedResolver({
        query: () => new Promise(() => {}),
      }),
    });
    const calls = Array.from({ length: 20 }, (_, i) =>
      c.fetch(`https://slow${i}.example.com/`, { timeoutMs: 2000 }).then(
        () => "ok",
        (e: unknown) => (e as Error).name,
      ),
    );
    const out = await Promise.all(calls);
    clearInterval(tick);
    expect(out.every((x) => x !== "ok")).toBe(true);
    within(maxLag, LAG_LIMIT_MS);
  });

  test("real c-ares against a blackholed server does not lag the loop", async () => {
    const { Resolver } = await import("node:dns/promises");
    const res = new Resolver({ timeout: 300, tries: 1 });
    res.setServers(["192.0.2.1"]); // TEST-NET-1, nothing answers
    let maxLag = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      const n = performance.now();
      maxLag = Math.max(maxLag, n - last - 10);
      last = n;
    }, 10);
    await res.resolve4("example.com").catch(() => {});
    clearInterval(tick);
    within(maxLag, LAG_LIMIT_MS);
  });
});

describe("source guard: no getaddrinfo", () => {
  const SKIP = new Set(["node_modules", ".git", "dist", "build", "data"]);
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      if (SKIP.has(e.name)) return [];
      const p = join(d, e.name);
      if (e.isDirectory()) return walk(p);
      return /\.(ts|tsx|mts|js|mjs)$/.test(e.name) ? [p] : [];
    });
  // Any node:dns import or require, and any lookup spelling, is out. Bun.dns is allowed only in
  // packages/net/src/dns.ts, which pins the c-ares backend.
  const DNS_MODULE =
    /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:node:)?dns(?:\/promises)?["']/;
  const BUN_DNS = /\bBun\.dns\b/;
  test("no source file imports node:dns or uses Bun.dns outside the resolver", () => {
    const hits: string[] = [];
    for (const top of ["packages", "scripts"]) {
      for (const f of walk(join(ROOT, top))) {
        if (f.endsWith("dns.test.ts")) continue;
        // The egress probe script runs inside the sandbox under test, not in the control plane.
        if (f.endsWith("provider-daytona/src/egress-probe-lib.ts")) continue;
        const src = readFileSync(f, "utf8").replaceAll(/^\s*\/\/.*$/gm, "");
        if (DNS_MODULE.test(src)) hits.push(f);
        else if (BUN_DNS.test(src) && !f.endsWith("packages/net/src/dns.ts")) hits.push(f);
      }
    }
    expect(hits).toEqual([]);
  });
});
