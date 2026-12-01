import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SandboxSpec } from "@turntable/provider-sdk";
import { DaytonaProvider, type DaytonaProviderOptions } from "../src/index";
import { MOCK_KEY, startMock } from "../src/testing/mock-daytona";
import { within } from "../../../scripts/perf-bound";

let mock: ReturnType<typeof startMock>;
beforeEach(() => {
  mock = startMock();
});
afterEach(async () => {
  await mock.stop();
});

const spec = (name: string, cpus?: number): SandboxSpec => ({
  name,
  labels: { "turntable-run": "run-42" },
  ttlSeconds: 600,
  network: { egress: "open" },
  ...(cpus ? { resources: { cpus } } : {}),
});

/** A fetch that delays every sandbox create and records how many are in flight at once. */
function slowCreates(latencyMs: number): { fetch: typeof fetch; peak: () => number } {
  let now = 0;
  let peak = 0;
  const f = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const isCreate = init?.method === "POST" && String(input).endsWith("/api/sandbox");
    if (!isCreate) return fetch(input, init);
    now++;
    peak = Math.max(peak, now);
    try {
      await Bun.sleep(latencyMs);
      return await fetch(input, init);
    } finally {
      now--;
    }
  }) as typeof fetch;
  return { fetch: f, peak: () => peak };
}

const make = (o: Partial<DaytonaProviderOptions> = {}) =>
  new DaytonaProvider({
    apiKey: () => MOCK_KEY,
    baseUrl: mock.url,
    pollMs: 5,
    sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
    maxLive: 100,
    ...o,
  });

const row = (cpu: number) => ({ regionId: "us", sandboxClass: "container", currentCpuUsage: cpu });
const primed = () => mock.addForeign("someone-elses", { project: "other" }, "stopped");

describe("create concurrency", () => {
  test("8 parallel creates take about one latency, not eight", async () => {
    const slow = slowCreates(150);
    const p = make({ fetch: slow.fetch, ownerCiPreflight: false });
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 8 }, (_, i) => p.create(spec(`j${i}`))));
    const took = Date.now() - t0;
    expect(slow.peak()).toBe(8);
    within(took, 150 * 4);
  });

  test("a burst reserves together at a real poll interval, not one per poll", async () => {
    const slow = slowCreates(100);
    const p = make({
      fetch: slow.fetch,
      ownerCiPreflight: false,
      pollMs: 1000,
      sleep: (ms) => Bun.sleep(ms),
    });
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 8 }, (_, i) => p.create(spec(`j${i}`))));
    expect(slow.peak()).toBe(8);
    within(Date.now() - t0, 900);
  });

  test("createConcurrency bounds the creates in flight", async () => {
    const slow = slowCreates(40);
    const p = make({ fetch: slow.fetch, ownerCiPreflight: false, createConcurrency: 3 });
    await Promise.all(Array.from({ length: 9 }, (_, i) => p.create(spec(`j${i}`))));
    expect(slow.peak()).toBe(3);
  });

  test("createConcurrency outside 1 to 64 is refused at construction", () => {
    expect(() => make({ createConcurrency: 0 })).toThrow(RangeError);
    expect(() => make({ createConcurrency: 65 })).toThrow(RangeError);
  });

  test("a bad live createConcurrency is ignored, not thrown inside a create", async () => {
    const p = make({
      ownerCiPreflight: false,
      createConcurrency: 2,
      limits: () => ({ createConcurrency: 999 }),
    });
    const made = await Promise.all(Array.from({ length: 4 }, (_, i) => p.create(spec(`j${i}`))));
    expect(made).toHaveLength(4);
  });

  test("an empty account still holds creates in flight to the CPU guard", async () => {
    mock.usage.rows = [row(0)];
    const slow = slowCreates(40);
    // No sandbox yet to learn the org id from: 2 vCPU each against a limit of 4 allows two at once.
    const p = make({
      fetch: slow.fetch,
      ownerCiPreflight: { cpuLimit: 4 },
      capacityWaitMs: 30_000,
    });
    const made = await Promise.all(Array.from({ length: 8 }, (_, i) => p.create(spec(`j${i}`, 2))));
    expect(made).toHaveLength(8);
    expect(slow.peak()).toBeLessThanOrEqual(2);
  });

  test("a created sandbox does not hold its live slot through setup", async () => {
    let setupGate = true;
    const posts: number[] = [];
    const t0 = Date.now();
    const f = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/api/sandbox")) {
        posts.push(Date.now() - t0);
      }
      if (String(input).includes("/process/execute") && setupGate) await Bun.sleep(400);
      return fetch(input, init);
    }) as typeof fetch;
    const p = make({ fetch: f, ownerCiPreflight: false, maxLive: 2, capacityWaitMs: 5_000 });
    const a = p.create(spec("a"));
    await Bun.sleep(100);
    setupGate = false;
    await p.create(spec("b"));
    await a;
    // b needed a slot: it got one while a was still in setup, so it did not wait for a to finish.
    expect(posts).toHaveLength(2);
    expect(posts[1]! - posts[0]!).toBeLessThan(300);
  });

  test("the live limits hook overrides the option", async () => {
    const slow = slowCreates(30);
    const p = make({
      fetch: slow.fetch,
      ownerCiPreflight: false,
      createConcurrency: 8,
      limits: () => ({ createConcurrency: 2 }),
    });
    await Promise.all(Array.from({ length: 6 }, (_, i) => p.create(spec(`j${i}`))));
    expect(slow.peak()).toBe(2);
  });

  test("20 concurrent creates never overshoot the org CPU guard", async () => {
    primed();
    mock.usage.rows = [row(10)];
    const slow = slowCreates(30);
    // 10 in use, limit 14, one vCPU each: at most 4 creates may be in flight together.
    const p = make({
      fetch: slow.fetch,
      ownerCiPreflight: { cpuLimit: 14 },
      capacityWaitMs: 30_000,
    });
    const made = await Promise.all(Array.from({ length: 20 }, (_, i) => p.create(spec(`j${i}`))));
    expect(made).toHaveLength(20);
    expect(slow.peak()).toBeLessThanOrEqual(4);
    expect(slow.peak()).toBeGreaterThan(1);
  });

  test("20 concurrent creates never exceed maxLive", async () => {
    const slow = slowCreates(20);
    const p = make({ fetch: slow.fetch, ownerCiPreflight: false, maxLive: 5, capacityWaitMs: 400 });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => p.create(spec(`j${i}`))),
    );
    // Nothing is destroyed here, so only maxLive can ever exist.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect((await p.list({})).length).toBe(5);
  });

  test("a capacity-blocked create does not delay one that fits", async () => {
    primed();
    mock.usage.rows = [row(10)];
    const p = make({ ownerCiPreflight: { cpuLimit: 12 }, capacityWaitMs: 30_000 });
    let bigDone = false;
    const big = p.create(spec("big", 4)).then((h) => {
      bigDone = true;
      return h;
    });
    await Bun.sleep(50);
    const small = await p.create(spec("small", 1));
    expect(small.id).toBeTruthy();
    expect(bigDone).toBe(false);
    mock.usage.rows = [row(0)]; // room appears: the waiting one goes
    await big;
    expect(bigDone).toBe(true);
  });

  test("onCapacityWait fires once at each edge of a wait, never per poll, and not without a wait", async () => {
    primed();
    mock.usage.rows = [row(10)];
    const p = make({ ownerCiPreflight: { cpuLimit: 12 }, capacityWaitMs: 30_000 });
    const events: string[] = [];
    const big = p.create(spec("big", 4), { onCapacityWait: (e) => events.push(e) });
    await Bun.sleep(150); // many poll rounds
    expect(events).toEqual(["start"]);
    mock.usage.rows = [row(0)];
    await big;
    expect(events).toEqual(["start", "end"]);
    // room from the start: the hook is never called
    const quiet: string[] = [];
    await p.create(spec("small", 1), { onCapacityWait: (e) => quiet.push(e) });
    expect(quiet).toEqual([]);
  });

  test("a create that waited past the starvation window is not passed by later ones", async () => {
    primed();
    mock.usage.rows = [row(10)];
    let t = 0;
    const p = make({
      ownerCiPreflight: { cpuLimit: 12 },
      capacityWaitMs: 10 * 60_000,
      now: () => t,
    });
    let bigDone = false;
    const big = p.create(spec("big", 4)).then(() => (bigDone = true));
    await Bun.sleep(30);
    t += 61_000; // the big one has now waited longer than the window
    await Bun.sleep(30);
    let smallDone = false;
    const small = p.create(spec("small", 1)).then(() => (smallDone = true));
    await Bun.sleep(60);
    expect(smallDone).toBe(false); // it fits, but queues behind the starved older create
    mock.usage.rows = [row(0)];
    await Promise.all([big, small]);
    expect(bigDone && smallDone).toBe(true);
  });

  test("waiting creates share one usage reading per poll interval", async () => {
    primed();
    mock.usage.rows = [row(10)];
    let usageReads = 0;
    const f = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes("/usage")) usageReads++;
      return fetch(input, init);
    }) as typeof fetch;
    const p = make({
      fetch: f,
      pollMs: 20,
      sleep: (ms) => Bun.sleep(ms),
      ownerCiPreflight: { cpuLimit: 10 },
      capacityWaitMs: 30_000,
    });
    const waiting = Array.from({ length: 10 }, (_, i) => p.create(spec(`w${i}`)));
    await Bun.sleep(300);
    // Unshared, ten waiters read about every 20 ms each (150 reads); shared, about one per interval.
    expect(usageReads).toBeLessThan(40);
    mock.usage.rows = [row(0)];
    await Promise.all(waiting);
  });

  test("logs where a create's time went", async () => {
    const logs: string[] = [];
    const p = make({ ownerCiPreflight: false, log: (m) => logs.push(m) });
    await p.create(spec("j"));
    expect(logs.some((l) => /capacity wait \d+ms, daytona create \d+ms, setup \d+ms/.test(l))).toBe(
      true,
    );
  });

  test("creates blocked on capacity hold no slot: fitting ones still go with the slots all 'taken'", async () => {
    primed();
    mock.usage.rows = [row(3)];
    // Limit 4, 3 in use: a 2 vCPU create waits, a 1 vCPU create fits. Two slots, four blocked ones.
    const p = make({
      ownerCiPreflight: { cpuLimit: 4 },
      createConcurrency: 2,
      capacityWaitMs: 600_000,
    });
    const blocked = Array.from({ length: 4 }, (_, i) =>
      p.create(spec(`big${i}`, 2)).then(
        () => "ok",
        () => "failed",
      ),
    );
    await Bun.sleep(50);
    // No timing: the blocked creates wait far past the test timeout, so the small one finishing
    // first (and the race resolving to it) shows they hold no slot while they wait.
    const winner = await Promise.race([
      p.create(spec("small", 1)).then((sb) => ({ small: sb })),
      ...blocked.map((b) => b.then((r) => ({ blocked: r }))),
    ]);
    expect(winner).toHaveProperty("small");
    expect((winner as { small: { id: string } }).small.id).toBeTruthy();
  });

  test("a reservation outlives the create until the usage shows the sandbox (or two polls)", async () => {
    primed();
    // The usage endpoint lags: it never shows the new sandbox. Limit 2, each create needs 2.
    mock.usage.rows = [row(0)];
    const posts: number[] = [];
    const f = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/api/sandbox")) posts.push(Date.now());
      return fetch(input, init);
    }) as typeof fetch;
    const p = make({
      fetch: f,
      pollMs: 100,
      sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
      ownerCiPreflight: { cpuLimit: 2 },
      capacityWaitMs: 10_000,
    });
    await p.create(spec("a", 2));
    await p.create(spec("b", 2));
    expect(posts).toHaveLength(2);
    // b was held for the grace of two poll intervals (200 ms) after a's POST returned.
    expect(posts[1]! - posts[0]!).toBeGreaterThanOrEqual(180);
  });

  test("a create whose readings are stale every round starts its starvation timer and names the cause", async () => {
    let t = 0;
    const p = make({
      ownerCiPreflight: false,
      capacityWaitMs: 5_000,
      now: () => (t += 1_000),
    });
    const internals = p as unknown as {
      orgRoom: () => Promise<() => { ok: true }>;
      releaseVersion: number;
      waitSince: Map<number, number>;
      waitForCapacity: (n: unknown, ticket: number) => Promise<void>;
    };
    // Every round's reads end with a release, so each round's reading is stale.
    internals.orgRoom = async () => {
      internals.releaseVersion++;
      return () => ({ ok: true });
    };
    const err = (await internals
      .waitForCapacity({ cpu: 1, memGiB: 1, diskGiB: 3 }, 7)
      .catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("kept going stale");
    expect(internals.waitSince.has(7)).toBe(true);
  });

  test("parallel creates with a usage that shows only one of them do not free the others' room", async () => {
    primed();
    mock.usage.rows = [row(0)];
    const posts: number[] = [];
    const f = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/api/sandbox")) {
        posts.push(Date.now());
        // From the first POST on, the usage lags: it shows one sandbox of 2 vCPU, never more.
        mock.usage.rows = [row(2)];
      }
      return fetch(input, init);
    }) as typeof fetch;
    const p = make({
      fetch: f,
      pollMs: 100,
      sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
      ownerCiPreflight: { cpuLimit: 6 },
      capacityWaitMs: 10_000,
    });
    await Promise.all([p.create(spec("a", 2)), p.create(spec("b", 2)), p.create(spec("c", 2))]);
    const last3 = Math.max(...posts);
    await p.create(spec("d", 2));
    expect(posts).toHaveLength(4);
    // d waits for the grace of the others instead of being admitted at 8 vCPU against 6.
    expect(posts[3]! - last3).toBeGreaterThanOrEqual(150);
  });
});
