// run_compare_periods (#845): two windows, the time split, sandbox minutes, cost, deltas, markdown.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createAttempt, createJob, createRun, type Db, upsertStep } from "../src/db";
import * as s from "../src/db/schema";
import { dispatch, registry } from "../src/ops";
import { createRestApi } from "../src/ops/rest";
import { handleRequest } from "../src/server";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const DAY = 86_400_000;
const D0 = Date.UTC(2026, 10, 10);
const NOW = D0 + 20 * DAY;
let db: Db;
let a: Tenant;
let b: Tenant;
beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
});

// One run with one attempt: queued 2 s, create 3 s, setup 5 s, steps `steps` s; sandbox lives 10 s + steps.
async function seed(t: Tenant, at: number, steps: number, branch = "main") {
  const r = await createRun(db, t.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    ref: `refs/heads/${branch}`,
  });
  const job = (await createJob(db, t.scope, { runId: r.id, jobKey: "build", name: "Build" }))!;
  const att = (await createAttempt(db, t.scope, { jobId: job.id, provider: "fake" }))!;
  const end = at + (2 + 3 + 5 + steps) * 1000;
  await db.orm
    .update(s.runs)
    .set({ createdAt: at, startedAt: at + 2000, finishedAt: end, status: "success" })
    .where(eq(s.runs.id, r.id));
  await db.orm
    .update(s.jobAttempts)
    .set({
      createdAt: at,
      startedAt: at + 2000,
      sandboxCreatedAt: at + 5000,
      sandboxDestroyedAt: end,
      finishedAt: end,
      state: "success",
    })
    .where(eq(s.jobAttempts.id, att.id));
  await upsertStep(db, t.scope, {
    attemptId: att.id,
    stepKey: "s1",
    stage: "main",
    index: 0,
    name: "run",
    startedAt: at + 10_000,
    finishedAt: end,
  });
}

const call = async (t: Tenant, input: Record<string, unknown>) => {
  const tok = (await mintToken(db, t.scope, "reader")).secret;
  const r = await dispatch(
    { registry, db, now: () => NOW },
    { kind: "bearer", token: tok },
    "run_compare_periods",
    input,
  );
  return r as { ok: boolean; output: any };
};
const iso = (ms: number) => new Date(ms).toISOString();
const win = {
  before_from: iso(D0),
  before_to: iso(D0 + DAY),
  after_from: iso(D0 + DAY),
  after_to: iso(D0 + 2 * DAY),
};

describe("run_compare_periods", () => {
  test("splits time, counts sandbox minutes and computes deltas", async () => {
    await seed(a, D0 + 1000, 100);
    await seed(a, D0 + 2000, 100);
    await seed(a, D0 + DAY + 1000, 40);
    await seed(b, D0 + 3000, 999);
    const r = await call(a, { ...win, cost_per_sandbox_minute: 0.5 });
    expect(r.ok).toBe(true);
    const { before, after, delta, markdown } = r.output;
    expect(before.runs).toBe(2);
    expect(after.runs).toBe(1);
    expect(before.queue.avg_ms).toBe(2000);
    expect(before.create.avg_ms).toBe(3000);
    expect(before.setup.avg_ms).toBe(5000);
    expect(before.steps.avg_ms).toBe(100_000);
    expect(after.steps.avg_ms).toBe(40_000);
    expect(before.run_time.p50_ms).toBe(108_000);
    // Sandbox life per attempt: 105 s before (x2), 45 s after.
    expect(before.sandbox_minutes).toBe(3.5);
    expect(after.sandbox_minutes).toBe(0.75);
    expect(before.cost).toBe(1.75);
    expect(delta.runs).toEqual({ abs: -1, pct: -50 });
    expect(delta.steps_avg_ms.abs).toBe(-60_000);
    expect(markdown).toContain("| Sandbox minutes | 3.5 | 0.75 |");
  });

  test("cost is null without a rate, filters apply, empty period gives nulls", async () => {
    await seed(a, D0 + 1000, 10, "main");
    await seed(a, D0 + 2000, 10, "feat");
    const r = await call(a, { ...win, branch: "feat" });
    expect(r.output.before.runs).toBe(1);
    expect(r.output.before.cost).toBeNull();
    expect(r.output.after.runs).toBe(0);
    expect(r.output.after.run_time.p50_ms).toBeNull();
    expect(r.output.delta.run_time_p50_ms).toEqual({ abs: null, pct: null });
  });

  test("rejects an inverted or over-long window", async () => {
    const bad = await call(a, { ...win, before_from: iso(D0 + DAY), before_to: iso(D0) });
    expect(bad.ok).toBe(false);
    const long = await call(a, { ...win, after_from: iso(D0 - 100 * DAY), after_to: iso(D0) });
    expect(long.ok).toBe(false);
  });

  test("a sandbox stuck running for over 48 hours counts 0", async () => {
    await seed(a, D0 + 1000, 100);
    const r = await createRun(db, a.scope, {
      workflowPath: ".github/workflows/ci.yml",
      event: "push",
      ref: "refs/heads/main",
    });
    const job = (await createJob(db, a.scope, { runId: r.id, jobKey: "x", name: "X" }))!;
    const att = (await createAttempt(db, a.scope, { jobId: job.id, provider: "fake" }))!;
    await db.orm
      .update(s.runs)
      .set({ createdAt: D0 + 2000 })
      .where(eq(s.runs.id, r.id));
    await db.orm
      .update(s.jobAttempts)
      .set({ createdAt: D0 + 2000, sandboxCreatedAt: D0 + 3000, state: "running" })
      .where(eq(s.jobAttempts.id, att.id));
    const out = await call(a, win);
    expect(out.output.before.sandbox_minutes).toBe(1.75);
    expect(out.output.before.sandbox_estimated_attempts).toBe(0);
  });

  test("a filter value cannot close the markdown code span", async () => {
    const out = await call(a, { ...win, branch: "x`y" });
    expect(out.output.markdown).toContain("Filter branch: `x'y`");
  });

  test("the REST route takes flat query parameters", async () => {
    const tok = (await mintToken(db, a.scope, "reader")).secret;
    const api = createRestApi({ registry, db });
    const q = new URLSearchParams(win as Record<string, string>).toString();
    const res = await handleRequest(
      new Request(`http://localhost/api/v1/insights/compare-periods?${q}`, {
        headers: { authorization: `Bearer ${tok}` },
      }),
      api,
    );
    expect(res?.status).toBe(200);
  });
});
