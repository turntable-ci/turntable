// The provider side of the sandbox reaper (#863): the fleet listing, the guarded reap, and the
// auto-stop defaults on create.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SpecError } from "@turntable/provider-sdk";
import { DaytonaProvider } from "../src/index";
import { MOCK_KEY, startMock } from "../src/testing/mock-daytona";

let mock: ReturnType<typeof startMock>;
beforeEach(() => {
  mock = startMock();
});
afterEach(async () => {
  await mock.stop();
});

const make = () =>
  new DaytonaProvider({
    apiKey: () => MOCK_KEY,
    baseUrl: mock.url,
    pollMs: 5,
    sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
  });

const spec = (ttlSeconds: number) => ({
  name: "j",
  labels: { "turntable.attempt": "att-1" },
  ttlSeconds,
  network: { egress: "open" as const },
});

describe("create defaults", () => {
  test("auto-stop is positive and within the ttl, auto-delete is on stop, labels carry the ids", async () => {
    const p = make();
    const h = await p.create(spec(1500));
    const post = mock.requests.find((r) => r.method === "POST" && r.path.endsWith("/sandbox"))!;
    const body = post.body as Record<string, unknown>;
    expect(body.autoStopInterval).toBe(25);
    expect(body.autoDeleteInterval).toBe(0);
    expect((body.autoStopInterval as number) * 60).toBeLessThanOrEqual(1500 + 59);
    const labels = body.labels as Record<string, string>;
    expect(labels["turntable.attempt"]).toBe("att-1");
    expect(Object.values(labels)).toContain("1"); // the fleet label
    expect(labels["turntable-run"]).toBeDefined();
    await p.destroy(h.id);
  });

  test("a spec that would give auto-stop 0 is refused before anything is sent", async () => {
    const p = make();
    for (const ttl of [0, -5, 0.4, Number.NaN]) {
      await expect(p.create(spec(ttl))).rejects.toThrow(SpecError);
    }
    expect(mock.requests.some((r) => r.method === "POST" && r.path.endsWith("/sandbox"))).toBe(
      false,
    );
  });
});

describe("listFleet and reap", () => {
  test("listFleet returns our sandboxes in any state and never a foreign one", async () => {
    const p = make();
    const h = await p.create(spec(600));
    const own = mock.sandboxes.get(h.id)!;
    own.state = "error";
    mock.addForeign("someone-else", { team: "x" }, "error");
    const fleet = await p.listFleet();
    expect(fleet.map((s) => s.id)).toEqual([h.id]);
    expect(fleet[0]!.state).toBe("error");
  });

  test("reap deletes our sandbox after a get, when the guard holds", async () => {
    const p = make();
    const h = await p.create(spec(600));
    mock.sandboxes.get(h.id)!.state = "archived";
    expect(await p.reap(h.id, { states: ["archived"] })).toBe("deleted");
    expect(mock.sandboxes.has(h.id)).toBe(false);
    const gets = mock.requests.filter((r) => r.method === "GET" && r.path.endsWith(h.id));
    const del = mock.requests.findIndex((r) => r.method === "DELETE" && r.path.endsWith(h.id));
    expect(gets.length).toBeGreaterThan(0);
    expect(del).toBeGreaterThan(-1);
  });

  test("a guard that no longer holds leaves it alone", async () => {
    const p = make();
    const h = await p.create(spec(600));
    mock.sandboxes.get(h.id)!.state = "started";
    expect(await p.reap(h.id, { states: ["error"] })).toBe("changed");
    expect(await p.reap(h.id, { createdBefore: 1 })).toBe("changed");
    expect(await p.reap(h.id, { stateSinceBefore: 1 })).toBe("changed");
    expect(mock.sandboxes.has(h.id)).toBe(true);
    await p.destroy(h.id);
  });

  test("a foreign sandbox is refused and never deleted, even by id", async () => {
    const p = make();
    const id = mock.addForeign("someone-else", { team: "x" }, "error");
    await expect(p.reap(id, { states: ["error"] })).rejects.toThrow(/not labelled/);
    expect(mock.sandboxes.has(id)).toBe(true);
    expect(mock.requests.some((r) => r.method === "DELETE" && r.path.endsWith(id))).toBe(false);
  });

  test("a sandbox that is already gone is reported gone", async () => {
    expect(await make().reap("nope-1", {})).toBe("gone");
  });
});

describe("created-id set (#829)", () => {
  const createdOf = (p: DaytonaProvider): Set<string> =>
    (p as unknown as { created: Set<string> }).created;

  test("a destroy that finds the sandbox gone, and a reap of a gone one, drop its id", async () => {
    const p = make();
    const a = await p.create(spec(600));
    const b = await p.create(spec(600));
    expect(createdOf(p).has(a.id)).toBe(true);
    mock.sandboxes.delete(a.id);
    mock.sandboxes.delete(b.id);
    await p.destroy(a.id);
    expect(await p.reap(b.id, {})).toBe("gone");
    expect(createdOf(p).size).toBe(0);
  });

  test("an unlabelled sandbox this process created stays recorded and destroyable", async () => {
    const p = make();
    const a = await p.create(spec(600));
    mock.sandboxes.get(a.id)!.labels = {};
    await p.count({});
    expect(createdOf(p).has(a.id)).toBe(true);
    await p.destroy(a.id);
    expect(mock.sandboxes.has(a.id)).toBe(false);
  });
});
