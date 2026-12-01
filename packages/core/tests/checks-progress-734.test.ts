// #734: a running job's check shows the current step, at most once per interval, and a rate
// limit slows the updates without failing anything.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { setProjectChecksMode, upsertStep } from "../src/db";
import * as s from "../src/db/schema";
import { listAttempts } from "../src/db/repos";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import { type CheckRunBody, type CheckRunsApi, CheckRunsError } from "../src/checks/client";
import { setupChecksWorld } from "./checks-helpers";

const auth: TokenMinter = { mint: async () => ({ token: "t" }) };
let world: Awaited<ReturnType<typeof setupChecksWorld>>;
beforeEach(async () => {
  world = await setupChecksWorld();
  await setProjectChecksMode(world.db, world.scope, "live");
});

function fakeApi(limit?: () => boolean) {
  const runs = new Map<string, CheckRunBody>();
  const updates: CheckRunBody[] = [];
  const api: CheckRunsApi = {
    async create(_t, _r, body) {
      runs.set("900", { ...body });
      return "900";
    },
    async update(_t, _r, id, body) {
      if (limit?.()) throw new CheckRunsError(429, "update check run");
      updates.push(body);
      runs.set(id, { ...runs.get(id), ...body });
    },
    async findByExternalId() {
      return undefined;
    },
  };
  return { api, runs, updates };
}

const step = (c: { attempt: { id: string } }, i: number, name: string, result?: "success") =>
  upsertStep(world.db, world.scope, {
    attemptId: c.attempt.id,
    stepKey: `s${i}`,
    stage: "main",
    index: i,
    name,
    result: result ?? null,
    startedAt: 1_000,
    finishedAt: null,
    logOffset: 0,
  });

async function running() {
  const c = await world.claim();
  await world.db.run((h) =>
    h.orm.update(s.jobAttempts).set({ state: "running" }).where(eq(s.jobAttempts.id, c.attempt.id)),
  );
  return { ...c, attempt: (await listAttempts(world.db, world.scope, c.job.id)).at(-1)! };
}

describe("#734 step progress on the check", () => {
  test("shows the current step with ticks after the interval, and not again unchanged", async () => {
    const { api, runs, updates } = fakeApi();
    let t = 100_000;
    const r = new CheckReporter({ db: world.db, auth, api, now: () => t, sleep: async () => {} });
    const c = await running();
    r.started(c);
    await r.idle();
    await step(c, 0, "Checkout", "success");
    await step(c, 1, "Run tests");
    await step(c, 2, "Deploy");
    t += 5_000;
    await r.sweepProgress();
    expect(updates.length).toBe(0); // not due yet
    t += 15_000; // 20 s after the start
    await r.sweepProgress();
    expect(updates.length).toBe(1);
    const out = runs.get("900")!.output!;
    expect(out.title).toContain("step 2 of 3");
    expect(out.summary).toContain("Run tests");
    expect(out.summary).toContain("- ✅ Checkout");
    t += 15_000;
    await r.sweepProgress();
    expect(updates.length).toBe(1); // unchanged: nothing posted
    await step(c, 1, "Run tests", "success");
    t += 1_000;
    await r.sweepProgress();
    expect(updates.length).toBe(1); // changed, but inside the interval
    t += 15_000;
    await r.sweepProgress();
    expect(updates.length).toBe(2);
    expect(updates[1]!.output!.title).toContain("step 3 of 3");
    r.finished(c, { state: "success", exitCode: 0, reason: "ok" });
    await r.idle();
    expect(runs.get("900")!.status).toBe("completed");
    t += 60_000;
    await r.sweepProgress();
    expect(updates.length).toBe(3); // only the completion
  });

  test("never more than 4 updates a minute for one job", async () => {
    const { api, updates } = fakeApi();
    let t = 0;
    const r = new CheckReporter({ db: world.db, auth, api, now: () => t, sleep: async () => {} });
    const c = await running();
    r.started(c);
    await r.idle();
    const base = updates.length;
    for (let i = 0; i < 12; i++) {
      await step(c, i, `step ${i}`);
      await r.sweepProgress();
      t += 5_000; // sweeps every 5 s for a minute
    }
    expect(updates.length - base).toBeLessThanOrEqual(4);
    expect(updates.length - base).toBeGreaterThan(0);
  });

  test("a rate limit backs off, is logged, and does not fail or retry in place", async () => {
    let limited = true;
    const { api, updates } = fakeApi(() => limited);
    const logs: string[] = [];
    let t = 0;
    const r = new CheckReporter({
      db: world.db,
      auth,
      api,
      now: () => t,
      sleep: async () => {},
      log: (m) => logs.push(m),
    });
    const c = await running();
    r.started(c);
    await r.idle();
    await step(c, 0, "Build");
    t += 15_000;
    await r.sweepProgress(); // 429
    expect(logs.some((l) => l.includes("progress") && l.includes("30000ms"))).toBe(true);
    limited = false;
    t += 15_000;
    await r.sweepProgress();
    expect(updates.length).toBe(0); // backed off to 30 s
    t += 15_000;
    await r.sweepProgress();
    expect(updates.length).toBe(1);
    r.finished(c, { state: "success", exitCode: 0, reason: "ok" });
    await r.idle();
  });
});

describe("#734 ordering", () => {
  test("finished() while the start post is in flight is never followed by a progress update", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { api, runs, updates } = fakeApi();
    const create = api.create.bind(api);
    api.create = async (...a) => {
      await gate;
      return create(...a);
    };
    let t = 0;
    const r = new CheckReporter({ db: world.db, auth, api, now: () => t, sleep: async () => {} });
    const c = await running();
    r.started(c);
    await step(c, 0, "Build");
    r.finished(c, { state: "success", exitCode: 0, reason: "ok" });
    release();
    await r.idle();
    t += 20_000;
    await r.sweepProgress();
    expect(updates.map((u) => u.status)).toEqual(["completed"]);
    expect(runs.get("900")!.status).toBe("completed");
  });

  test("an attempt that is no longer running (requeued) is dropped, not updated", async () => {
    const { api, updates } = fakeApi();
    let t = 0;
    const r = new CheckReporter({ db: world.db, auth, api, now: () => t, sleep: async () => {} });
    const c = await running();
    r.started(c);
    await r.idle();
    await step(c, 0, "Build");
    await world.db.run((h) =>
      h.orm
        .update(s.jobAttempts)
        .set({ state: "queued" })
        .where(eq(s.jobAttempts.id, c.attempt.id)),
    );
    t += 20_000;
    await r.sweepProgress();
    expect(updates.length).toBe(0);
    t += 200_000;
    await r.sweepProgress();
    expect(updates.length).toBe(0);
  });
});
