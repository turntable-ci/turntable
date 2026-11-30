// Jobs of one run with the same repo, sha and fetch options share one checkout (#851).
import { describe, expect, test } from "bun:test";
import type { Run } from "../src/db/repos";
import { type Checkout, sharedCheckout } from "../src/scheduler/act-runner";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const run = (id: string, sha: string): Run => ({ id, sha }) as unknown as Run;
const repo = { owner: "o", repo: "r" };

function counting(): {
  fn: Parameters<typeof sharedCheckout>[0];
  calls: () => number;
  disposed: () => number;
  release: () => void;
} {
  let n = 0;
  let d = 0;
  let gate!: () => void;
  const open = new Promise<void>((r) => (gate = r));
  return {
    fn: async () => {
      n++;
      await open;
      const c: Checkout = {
        tarball: new Uint8Array([n]),
        readFile: () => undefined,
        dispose: () => void d++,
      };
      return c;
    },
    calls: () => n,
    disposed: () => d,
    release: gate,
  };
}

describe("shared checkout", () => {
  test("7 jobs on one sha trigger 1 fetch", async () => {
    const c = counting();
    const co = sharedCheckout(c.fn);
    const all = Array.from({ length: 7 }, () => co(run("r1", SHA_A), repo, { fullHistory: true }));
    c.release();
    const got = await Promise.all(all);
    expect(c.calls()).toBe(1);
    expect(new Set(got.map((g) => g.tarball)).size).toBe(1);
    got.slice(0, 6).forEach((g) => g.dispose?.());
    expect(c.disposed()).toBe(0);
    got[6]?.dispose?.();
    got[6]?.dispose?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(c.disposed()).toBe(1);
    // after the last holder is done, a new job fetches afresh
    await co(run("r1", SHA_A), repo, { fullHistory: true });
    expect(c.calls()).toBe(2);
  });

  test("different shas, runs, repos and fetch options fetch separately", async () => {
    const c = counting();
    const co = sharedCheckout(c.fn);
    const all = [
      co(run("r1", SHA_A), repo),
      co(run("r1", SHA_B), repo),
      co(run("r2", SHA_A), repo),
      co(run("r1", SHA_A), { owner: "o", repo: "other" }),
      co(run("r1", SHA_A), repo, { fullHistory: true }),
      co(run("r1", SHA_A), repo, { submodules: "true" }),
    ];
    c.release();
    await Promise.all(all);
    expect(c.calls()).toBe(6);
  });

  test("a failed fetch is not kept, and a lone aborted waiter cancels it", async () => {
    let n = 0;
    const co = sharedCheckout(async () => {
      if (++n === 1) throw new Error("boom");
      return { tarball: new Uint8Array(), readFile: () => undefined };
    });
    await expect(co(run("r1", SHA_A), repo)).rejects.toThrow("boom");
    await co(run("r1", SHA_A), repo);
    expect(n).toBe(2);

    let inner: AbortSignal | undefined;
    const co2 = sharedCheckout((_r, _b, o) => {
      inner = o?.signal;
      return new Promise<Checkout>(() => {});
    });
    const ctl = new AbortController();
    const p = co2(run("r1", SHA_A), repo, { signal: ctl.signal });
    ctl.abort(new Error("cancelled"));
    await expect(p).rejects.toThrow("cancelled");
    expect(inner?.aborted).toBe(true);
  });

  test("a result that resolves after its only waiter cancelled is still disposed", async () => {
    let disposed = 0;
    const co = sharedCheckout(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return {
        tarball: new Uint8Array(),
        readFile: () => undefined,
        dispose: () => void disposed++,
      };
    });
    const ctl = new AbortController();
    const p = co(run("r1", SHA_A), repo, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 5);
    await expect(p).rejects.toThrow("cancelled");
    await new Promise((r) => setTimeout(r, 80));
    expect(disposed).toBe(1);
  });

  test("a cancelled waiter rejects with 'the checkout was cancelled', not the abort reason", async () => {
    const co = sharedCheckout(() => new Promise<Checkout>(() => {}));
    const ctl = new AbortController();
    const p = co(run("r1", SHA_A), repo, { signal: ctl.signal });
    ctl.abort("some reason string");
    await expect(p).rejects.toThrow("the checkout was cancelled");
  });

  test("the first job's checkout is kept while jobs are left to start, then dropped", async () => {
    const c = counting();
    c.release();
    const co = sharedCheckout(c.fn);
    let pending = true;
    const keep = async (): Promise<boolean> => pending;
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
    (await co(run("r1", SHA_A), repo, { keep })).dispose?.();
    await settle();
    expect(c.disposed()).toBe(0);
    const second = await co(run("r1", SHA_A), repo, { keep });
    expect(c.calls()).toBe(1);
    pending = false;
    second.dispose?.();
    await settle();
    expect(c.disposed()).toBe(1);
    await co(run("r1", SHA_A), repo, { keep });
    expect(c.calls()).toBe(2);
  });

  test("a different depth is a different key; the same depth shares", async () => {
    const c = counting();
    c.release();
    const co = sharedCheckout(c.fn);
    await co(run("r1", SHA_A), repo, { depth: 3 });
    await co(run("r1", SHA_A), repo, { depth: 3 });
    expect(c.calls()).toBe(1);
    await co(run("r1", SHA_A), repo, { depth: 4 });
    expect(c.calls()).toBe(2);
  });

  test("kept checkouts are capped, least recently used first out, and expire", async () => {
    const c = counting();
    c.release();
    let t = 0;
    const co = sharedCheckout(c.fn, { keepMax: 2, keepTtlMs: 1000, now: () => t });
    const keep = async (): Promise<boolean> => true;
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
    for (const id of ["r1", "r2", "r3"]) {
      (await co(run(id, SHA_A), repo, { keep })).dispose?.();
      await settle();
      t += 10;
    }
    expect(c.disposed()).toBe(1); // r1, the oldest
    t += 5000;
    await co(run("r9", SHA_B), repo); // any call sweeps the expired ones
    expect(c.disposed()).toBe(3);
  });

  test("a timer drops kept checkouts past their age with no checkout call, and close stops it", async () => {
    const c = counting();
    c.release();
    let t = 0;
    const co = sharedCheckout(c.fn, { keepMax: 4, keepTtlMs: 1000, sweepMs: 10, now: () => t });
    const keep = async (): Promise<boolean> => true;
    const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    (await co(run("r1", SHA_A), repo, { keep })).dispose?.();
    await settle(30);
    expect(c.disposed()).toBe(0); // kept: young
    t += 5000;
    await settle(40); // no call made: the timer expires it
    expect(c.disposed()).toBe(1);
    // closing drops what is kept and stops the timer
    (await co(run("r2", SHA_A), repo, { keep })).dispose?.();
    await settle(20);
    co.close();
    await settle(5);
    expect(c.disposed()).toBe(2);
    (await co(run("r3", SHA_A), repo, { keep })).dispose?.();
    await settle(10);
    t += 5000;
    co.close();
    await settle(30);
    expect(c.disposed()).toBe(3);
  });

  test("the sweep interval is at most 30 seconds and never holds the process open", async () => {
    const real = globalThis.setInterval;
    const seen: { ms: unknown; unref: boolean }[] = [];
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const h = real(fn, 1_000_000);
      const unref = h.unref.bind(h);
      let called = false;
      h.unref = () => ((called = true), unref());
      seen.push({
        ms,
        get unref() {
          return called;
        },
      });
      return h;
    }) as unknown as typeof setInterval;
    try {
      const c = counting();
      c.release();
      const co = sharedCheckout(c.fn, { sweepMs: 10 * 60_000 });
      (await co(run("r1", SHA_A), repo, { keep: async () => true })).dispose?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).toHaveLength(1);
      expect(seen[0]?.ms).toBe(30_000);
      expect(seen[0]?.unref).toBe(true);
      co.close();
    } finally {
      globalThis.setInterval = real;
    }
  });
});

describe("a finished run frees its kept checkouts (#855)", () => {
  test("forgetRun drops that run's kept checkouts at once and leaves other runs' alone", async () => {
    const c = counting();
    c.release();
    const co = sharedCheckout(c.fn);
    const keep = async (): Promise<boolean> => true;
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
    (await co(run("r1", SHA_A), repo, { keep })).dispose?.();
    (await co(run("r1", SHA_A), repo, { keep, depth: 3 })).dispose?.();
    (await co(run("r2", SHA_A), repo, { keep })).dispose?.();
    await settle();
    expect(c.disposed()).toBe(0);
    co.forgetRun("r1");
    await settle();
    expect(c.disposed()).toBe(2);
    co.forgetRun("r2");
    await settle();
    expect(c.disposed()).toBe(3);
    co.close();
  });
});

describe("kept checkouts are capped by bytes (#859)", () => {
  const big = (n: number) => async (): Promise<Checkout> => ({
    tarball: new Uint8Array(n),
    readFile: () => undefined,
    dispose: () => void disposed.push(n),
  });
  const disposed: number[] = [];
  const keep = async (): Promise<boolean> => true;
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

  test("the oldest kept go first until the rest fit, and one over the cap is never kept", async () => {
    disposed.length = 0;
    const co = sharedCheckout(big(40), { keepMaxBytes: 100 });
    (await co(run("r1", SHA_A), repo, { keep })).dispose?.();
    await settle();
    (await co(run("r2", SHA_A), repo, { keep })).dispose?.();
    await settle();
    expect(disposed).toHaveLength(0);
    (await co(run("r3", SHA_A), repo, { keep })).dispose?.();
    await settle();
    // 120 > 100: the oldest (r1) goes
    expect(disposed).toHaveLength(1);
    co.close();
    await settle();
    disposed.length = 0;
    const one = sharedCheckout(big(200), { keepMaxBytes: 100 });
    (await one(run("r9", SHA_A), repo, { keep })).dispose?.();
    await settle();
    expect(disposed).toEqual([200]);
    one.close();
  });

  test("the sweep drops a kept checkout whose run ended elsewhere, and keeps one with jobs left", async () => {
    const c = counting();
    c.release();
    const co = sharedCheckout(c.fn, { keepMax: 4, sweepMs: 10 });
    const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    let more = true;
    (await co(run("r1", SHA_A), repo, { keep: async () => more })).dispose?.();
    await settle(40);
    expect(c.disposed()).toBe(0); // jobs left: kept
    more = false; // cancelled by another process: no hook fired here
    await settle(40);
    expect(c.disposed()).toBe(1);
    co.close();
  });
});
