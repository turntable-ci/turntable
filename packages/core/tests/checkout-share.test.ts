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
});
