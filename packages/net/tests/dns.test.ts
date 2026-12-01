// #724: DNS goes through c-ares with a TTL cache, never getaddrinfo, and a slow resolver cannot
// stall the event loop.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCachedResolver, createHttpClient } from "../src/index";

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
    expect(maxLag).toBeLessThan(LAG_LIMIT_MS);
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
    expect(maxLag).toBeLessThan(LAG_LIMIT_MS);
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
  const BAD = [
    /from\s+["'](?:node:)?dns(?:\/promises)?["']\s*;?/, // checked below for lookup
    /\bdns\.lookup\b|\bdnsPromises\.lookup\b|\bBun\.dns\b/,
  ];
  test("no source file calls dns.lookup or Bun.dns", () => {
    const hits: string[] = [];
    for (const top of ["packages", "scripts"]) {
      for (const f of walk(join(ROOT, top))) {
        if (f.endsWith("dns.test.ts")) continue;
        // The egress probe script runs inside the sandbox under test, not in the control plane.
        if (f.endsWith("provider-daytona/src/egress-probe-lib.ts")) continue;
        const src = readFileSync(f, "utf8").replaceAll(/^\s*\/\/.*$/gm, "");
        const imp =
          src.match(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?dns(?:\/promises)?["']/g) ?? [];
        if (imp.some((i) => /\b(lookup|lookupService)\b/.test(i))) hits.push(f);
        else if (BAD[1]?.test(src)) hits.push(f);
        else if (/import\s+\w+\s+from\s*["'](?:node:)?dns(?:\/promises)?["']/.test(src))
          hits.push(f);
        else if (/import\s*\*\s*as\s+\w+\s+from\s*["'](?:node:)?dns(?:\/promises)?["']/.test(src))
          hits.push(f);
      }
    }
    expect(hits).toEqual([]);
  });
});
