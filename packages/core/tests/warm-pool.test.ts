import { describe, expect, test } from "bun:test";
import type { SandboxHandle, SandboxSpec } from "@turntable/provider-sdk";
import { ClaimLatency } from "../src/scheduler/claim-latency";
import { MAX_WARM_POOL_IDLE_SECONDS } from "../src/settings/definitions";
import { UNKNOWN_GRACE_MS } from "../src/scheduler/sandbox-reaper";
import { WarmPool, type WarmKey } from "../src/scheduler/warm-pool";

const key: WarmKey = { snapshot: "snap", sizeClass: "m", egress: "none" };

function setup(size = 2, idleMs = 1000) {
  let t = 0;
  let n = 0;
  const created: SandboxSpec[] = [];
  const destroyed: string[] = [];
  const cfg = { size, idleMs };
  const pool = new WarmPool({
    provider: {
      create: async (spec: SandboxSpec): Promise<SandboxHandle> => {
        created.push(spec);
        return { id: `sb${n++}`, startedAt: t };
      },
      destroy: async (id: string) => {
        destroyed.push(id);
      },
    },
    size: () => cfg.size,
    idleMs: () => cfg.idleMs,
    spec: (k, name) => ({
      name,
      labels: {},
      snapshot: k.snapshot,
      ttlSeconds: 60,
      network: { egress: k.egress },
    }),
    now: () => t,
  });
  return { pool, created, destroyed, cfg, tick: (ms: number) => (t += ms) };
}

describe("warm pool", () => {
  test("size 0 creates nothing", async () => {
    const { pool, created } = setup(0);
    expect(await pool.refill(key, 5)).toBe(0);
    expect(created).toHaveLength(0);
  });

  test("keeps min(K, queued) and does not over-create", async () => {
    const { pool, created } = setup(3);
    await pool.refill(key, 2);
    expect(pool.held(key)).toBe(2);
    expect(await pool.refill(key, 2)).toBe(0);
    expect(created).toHaveLength(2);
    expect(await pool.refill(key, 9)).toBe(1);
  });

  test("nothing queued creates nothing", async () => {
    const { pool, created } = setup(3);
    await pool.refill(key, 0);
    expect(created).toHaveLength(0);
  });

  test("take hands a sandbox out once and only for the same key", async () => {
    const { pool } = setup(1);
    await pool.refill(key, 1);
    expect(pool.take({ ...key, egress: "open" })).toBeUndefined();
    expect(pool.take({ ...key, sizeClass: "l" })).toBeUndefined();
    expect(pool.take({ ...key, snapshot: "other" })).toBeUndefined();
    expect(pool.take(key)?.id).toBe("sb0");
    expect(pool.take(key)).toBeUndefined();
  });

  test("reap destroys idle sandboxes past the ttl only", async () => {
    const { pool, destroyed, tick } = setup(2, 1000);
    await pool.refill(key, 1);
    tick(600);
    await pool.refill(key, 2);
    tick(500);
    expect(await pool.reap()).toBe(1);
    expect(destroyed).toEqual(["sb0"]);
    expect(pool.held(key)).toBe(1);
  });

  test("lowering K reaps the excess", async () => {
    const { pool, destroyed, cfg } = setup(2);
    await pool.refill(key, 2);
    cfg.size = 1;
    await pool.reap();
    expect(destroyed).toHaveLength(1);
    expect(pool.held(key)).toBe(1);
  });

  test("a failed create is swallowed and not counted as held", async () => {
    const errs: string[] = [];
    const pool = new WarmPool({
      provider: {
        create: async () => {
          throw new Error("boom");
        },
        destroy: async () => {},
      },
      size: () => 1,
      idleMs: () => 1,
      spec: (k, name) => ({ name, labels: {}, ttlSeconds: 1, network: { egress: k.egress } }),
      onError: (w) => errs.push(w),
    });
    await pool.refill(key, 1);
    expect(pool.held(key)).toBe(0);
    expect(errs).toEqual(["create"]);
    expect(await pool.refill(key, 1)).toBe(1);
  });

  test("drain destroys everything", async () => {
    const { pool, destroyed } = setup(2);
    await pool.refill(key, 2);
    await pool.drain();
    expect(destroyed).toHaveLength(2);
    expect(pool.held(key)).toBe(0);
  });
});

describe("claim latency", () => {
  test("p50 and p95 per source", () => {
    const l = new ClaimLatency(() => 0);
    for (let i = 1; i <= 100; i++) l.record("cold", i * 100);
    l.record("warm", 50);
    const s = l.snapshot();
    expect(s.find((x) => x.source === "cold")).toEqual({
      source: "cold",
      n: 100,
      p50: 5000,
      p95: 9500,
    });
    expect(s.find((x) => x.source === "warm")?.p95).toBe(50);
  });
});

describe("warm pool lifecycle", () => {
  test("drain destroys a create that lands after it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const destroyed: string[] = [];
    const pool = new WarmPool({
      provider: {
        create: async (): Promise<SandboxHandle> => {
          await gate;
          return { id: "late", startedAt: 0 };
        },
        destroy: async (id: string) => {
          destroyed.push(id);
        },
      },
      size: () => 1,
      idleMs: () => 1000,
      spec: (k, name) => ({
        name,
        labels: {},
        snapshot: k.snapshot,
        ttlSeconds: 60,
        network: { egress: k.egress },
      }),
      now: () => 0,
    });
    const refill = pool.refill(key, 1);
    const drained = pool.drain();
    release();
    await Promise.all([refill, drained]);
    expect(pool.held(key)).toBe(0);
    expect(destroyed).toEqual(["late"]);
    expect(await pool.refill(key, 1)).toBe(0);
  });

  test("take never returns a sandbox past the idle TTL", async () => {
    const { pool, destroyed, tick } = setup(1, 1000);
    await pool.refill(key, 1);
    tick(10_000);
    expect(pool.take(key)).toBeUndefined();
    await Promise.resolve();
    expect(destroyed).toEqual(["sb0"]);
  });

  test("take returns a live sandbox once and not again", async () => {
    const { pool } = setup(1, 1000);
    await pool.refill(key, 1);
    expect(pool.take(key)?.id).toBe("sb0");
    expect(pool.take(key)).toBeUndefined();
  });

  test("refill replaces an entry past the idle TTL", async () => {
    const { pool, tick } = setup(1, 1000);
    await pool.refill(key, 1);
    tick(5000);
    expect(await pool.refill(key, 1)).toBe(1);
  });

  test("refill rejects a spec that carries a proxy, another egress or an attempt label", async () => {
    const errors: string[] = [];
    const created: SandboxSpec[] = [];
    const bad: Array<(s: SandboxSpec) => SandboxSpec> = [
      (s) => ({ ...s, network: { egress: "none", proxy: { host: "h", port: 1 } as never } }),
      (s) => ({ ...s, network: { egress: "deny-all-except-proxy" } }),
      (s) => ({ ...s, labels: { "turntable.attempt": "a1" } }),
      (s) => ({ ...s, labels: { "turntable.job": "j1" } }),
    ];
    for (const mutate of bad) {
      const pool = new WarmPool({
        provider: {
          create: async (spec: SandboxSpec) => {
            created.push(spec);
            return { id: "x", startedAt: 0 };
          },
          destroy: async () => {},
        },
        size: () => 1,
        idleMs: () => 1000,
        spec: (k, name) =>
          mutate({ name, labels: {}, ttlSeconds: 60, network: { egress: k.egress } }),
        onError: (what) => errors.push(what),
      });
      expect(await pool.refill(key, 1)).toBe(0);
      expect(pool.held(key)).toBe(0);
    }
    expect(created).toHaveLength(0);
    expect(errors).toEqual(["spec", "spec", "spec", "spec"]);
  });

  test("the idle clock starts before the create", async () => {
    let t = 0;
    const pool = new WarmPool({
      provider: {
        create: async () => {
          t += 100;
          return { id: "x", startedAt: 0 };
        },
        destroy: async () => {},
      },
      size: () => 1,
      idleMs: () => 150,
      spec: (k, name) => ({ name, labels: {}, ttlSeconds: 60, network: { egress: k.egress } }),
      now: () => t,
    });
    expect(await pool.refill(key, 1)).toBe(1);
    t = 150;
    expect(pool.take(key)).toBeUndefined();
  });

  test("a create slower than the idle TTL is destroyed at once, not pooled", async () => {
    let t = 0;
    const destroyed: string[] = [];
    const errors: string[] = [];
    let n = 0;
    const pool = new WarmPool({
      provider: {
        create: async () => {
          t += 40_000;
          return { id: `sb${n++}`, startedAt: 0 };
        },
        destroy: async (id: string) => {
          destroyed.push(id);
        },
      },
      size: () => 1,
      idleMs: () => 30_000,
      spec: (k, name) => ({ name, labels: {}, ttlSeconds: 60, network: { egress: k.egress } }),
      now: () => t,
      onError: (what) => errors.push(what),
    });
    await pool.refill(key, 1);
    expect(pool.held(key)).toBe(0);
    expect(destroyed).toEqual(["sb0"]);
    expect(errors).toEqual(["create"]);
    expect(pool.take(key)).toBeUndefined();
  });

  test("the idle cap stays below the reaper's unknown-attempt grace", () => {
    expect(MAX_WARM_POOL_IDLE_SECONDS * 1000).toBeLessThan(UNKNOWN_GRACE_MS);
  });
});
