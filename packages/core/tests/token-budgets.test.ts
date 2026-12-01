// Per-token run budgets (#739): runs per hour and sandbox minutes per day, checked and charged
// before `run_dispatch` starts a run. Runs on both dialects (TURNTABLE_TEST_DB).
import { beforeEach, describe, expect, test } from "bun:test";
import {
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  openDatabase,
  updateAttempt,
  type Db,
  type Scope,
} from "../src/db";
import { type DispatchEnv, dispatch, registry } from "../src/ops";
import { mintToken } from "./ops-helpers";

let db: Db;
let scope: Required<Scope>;
let t0 = Date.now();
let now = t0;
let calls = 0;
let fail = false;
const HOUR = 3_600_000;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const o = await createOrg(db, { slug: "acme", name: "acme" });
  const p = await createProject(db, { orgId: o.id }, { slug: "app", name: "App" });
  scope = { orgId: o.id, projectId: p.id };
  t0 = Date.now();
  now = t0;
  calls = 0;
  fail = false;
});

const env = (): DispatchEnv =>
  ({
    registry,
    db,
    now: () => now,
    // A stand-in for the poller: it stores a real run, with the dispatching principal as actor.
    runDispatcher: async (s: Required<Scope>, _r: unknown, q: { actor: string }) => {
      calls++;
      const failing = fail;
      // Yield so concurrent dispatches interleave.
      await new Promise((r) => setTimeout(r, 5));
      if (failing) throw new Error("forge down");
      const run = await createRun(db, s, {
        workflowPath: ".github/workflows/r.yml",
        event: "workflow_dispatch",
        ref: "refs/heads/main",
        sha: "a".repeat(40),
        actor: q.actor,
      });
      return {
        runId: run.id,
        repo: "acme/web",
        sha: "a".repeat(40),
        ref: "refs/heads/main",
        trustClass: "protected",
        held: false,
        inputNames: [],
        superseded: [],
      };
    },
  }) as unknown as DispatchEnv;

const go = (secret: string) =>
  dispatch(env(), { kind: "bearer", token: secret }, "run_dispatch", {
    project: "app",
    workflow: ".github/workflows/r.yml",
    ref: "main",
  });
const mint = (opts: { maxRunsPerHour?: number; maxSandboxMinutesPerDay?: number }) =>
  mintToken(db, scope, "release_operator", { kind: "person", ...opts });

describe("runs per hour", () => {
  test("a token past its budget is refused with the reset time, and runs again after it", async () => {
    const t = await mint({ maxRunsPerHour: 2 });
    expect((await go(t.secret)).ok).toBe(true);
    now += 10 * 60_000;
    expect((await go(t.secret)).ok).toBe(true);
    const r = await go(t.secret);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.error.code).toBe("rate_limited");
    expect(r.error.message).toContain("resets at " + new Date(t0 + HOUR).toISOString());
    expect(calls).toBe(2);
    now = t0 + HOUR;
    expect((await go(t.secret)).ok).toBe(true);
  });

  test("a token with no budget is not limited", async () => {
    const t = await mint({});
    for (let i = 0; i < 5; i++) expect((await go(t.secret)).ok).toBe(true);
  });

  test("a dispatch that fails gives its charge back", async () => {
    const t = await mint({ maxRunsPerHour: 1 });
    fail = true;
    expect((await go(t.secret)).ok).toBe(false);
    fail = false;
    expect((await go(t.secret)).ok).toBe(true);
  });

  test("concurrent starts at the cap: exactly the budget passes", async () => {
    const t = await mint({ maxRunsPerHour: 3 });
    const results = await Promise.all(Array.from({ length: 10 }, () => go(t.secret)));
    expect(results.filter((r) => r.ok).length).toBe(3);
    expect(calls).toBe(3);
    for (const r of results) if (!r.ok) expect(r.error.code).toBe("rate_limited");
  });
});

describe("org-wide and child tokens", () => {
  test("an org-wide token is charged and refused at its cap", async () => {
    const t = await mintToken(db, { orgId: scope.orgId }, "release_operator", {
      kind: "person",
      maxRunsPerHour: 2,
    });
    const results = await Promise.all(Array.from({ length: 6 }, () => go(t.secret)));
    expect(results.filter((r) => r.ok).length).toBe(2);
    expect(calls).toBe(2);
  });

  const mintChild = (secret: string, input: Record<string, unknown>) =>
    dispatch(env(), { kind: "bearer", token: secret }, "create_api_token", {
      name: "child",
      role: "release_operator",
      ...input,
    });

  test("a child inherits the parent's budget and cannot raise it", async () => {
    const parent = await mint({ maxRunsPerHour: 2, maxSandboxMinutesPerDay: 30 });
    const inherited = await mintChild(parent.secret, {});
    if (!inherited.ok) throw new Error(inherited.error.message);
    expect(inherited.output).toMatchObject({
      max_runs_per_hour: 2,
      max_sandbox_minutes_per_day: 30,
    });
    const tooMany = await mintChild(parent.secret, { max_runs_per_hour: 3 });
    expect(tooMany.ok).toBe(false);
    const tooLong = await mintChild(parent.secret, { max_sandbox_minutes_per_day: 31 });
    expect(tooLong.ok).toBe(false);
    const lower = await mintChild(parent.secret, { max_runs_per_hour: 1 });
    expect(lower.ok).toBe(true);
  });

  test("an inherited child budget is enforced", async () => {
    const parent = await mint({ maxRunsPerHour: 1 });
    const c = await mintChild(parent.secret, {});
    if (!c.ok) throw new Error(c.error.message);
    const secret = (c.output as { token: string }).token;
    expect((await go(secret)).ok).toBe(true);
    expect((await go(secret)).ok).toBe(false);
  });
});

describe("child churn", () => {
  const as = (secret: string, op: string, input: Record<string, unknown>) =>
    dispatch(env(), { kind: "bearer", token: secret }, op, input);

  test("minting, using and revoking children cannot exceed the parent's runs per hour", async () => {
    const parent = await mint({ maxRunsPerHour: 1 });
    expect((await go(parent.secret)).ok).toBe(true);
    // The parent is at its cap; every child it mints inherits 1 run per hour on its own row.
    for (let i = 0; i < 5; i++) {
      const c = await as(parent.secret, "create_api_token", {
        name: `c${i}`,
        role: "release_operator",
      });
      if (!c.ok) throw new Error(c.error.message);
      const out = c.output as { id: string; token: string };
      const r = await go(out.token);
      expect(r.ok).toBe(false);
      await as(parent.secret, "revoke_api_token", { token_id: out.id, reason: "churn" });
    }
    expect(calls).toBe(1);
  });

  test("a refused child charge leaves the parent's count alone, and a failed dispatch refunds both", async () => {
    const parent = await mint({ maxRunsPerHour: 2 });
    const c = await as(parent.secret, "create_api_token", {
      name: "c",
      role: "release_operator",
      max_runs_per_hour: 1,
    });
    if (!c.ok) throw new Error(c.error.message);
    const child = (c.output as { token: string }).token;
    fail = true;
    expect((await go(child)).ok).toBe(false);
    fail = false;
    expect((await go(child)).ok).toBe(true);
    // The child is at its cap: refused, and the parent keeps its second run.
    expect((await go(child)).ok).toBe(false);
    expect((await go(parent.secret)).ok).toBe(true);
    expect((await go(parent.secret)).ok).toBe(false);
  });

  test("minutes used by a revoked child still count against the parent", async () => {
    const parent = await mint({ maxSandboxMinutesPerDay: 10 });
    const c = await as(parent.secret, "create_api_token", { name: "c", role: "release_operator" });
    if (!c.ok) throw new Error(c.error.message);
    const out = c.output as { id: string; token: string };
    const first = await go(out.token);
    if (!first.ok) throw new Error("child start refused");
    const runId = (first.output as { run_id: string }).run_id;
    const job = (await createJob(db, scope, { runId, jobKey: "b", name: "b" }))!;
    const att = (await createAttempt(db, scope, { jobId: job.id, provider: "test" }))!;
    const start = now - 30 * 60_000;
    await updateAttempt(db, scope, att.id, {
      sandboxCreatedAt: start,
      sandboxDestroyedAt: start + 12 * 60_000,
    });
    await as(parent.secret, "revoke_api_token", { token_id: out.id, reason: "churn" });
    const r = await go(parent.secret);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.error.code).toBe("rate_limited");
  });
});

describe("refund window", () => {
  test("a refund after the window rolled over does not give the new window a run back", async () => {
    const t = await mint({ maxRunsPerHour: 1 });
    // The first dispatch fails slowly; the hour rolls over meanwhile and a second one charges.
    fail = true;
    const slow = go(t.secret);
    // Wait until the first dispatch has charged and reached the forge.
    while (calls < 1) await new Promise((r) => setTimeout(r, 1));
    now = t0 + HOUR + 1;
    fail = false;
    expect((await go(t.secret)).ok).toBe(true);
    await slow;
    expect((await go(t.secret)).ok).toBe(false);
  });
});

describe("sandbox minutes per day", () => {
  test("a token whose runs used its minutes is refused until usage rolls off", async () => {
    const t = await mint({ maxSandboxMinutesPerDay: 10 });
    const first = await go(t.secret);
    if (!first.ok) throw new Error("first start refused");
    const runId = (first.output as { run_id: string }).run_id;
    const job = (await createJob(db, scope, { runId, jobKey: "b", name: "b" }))!;
    const att = (await createAttempt(db, scope, { jobId: job.id, provider: "test" }))!;
    const start = now - 30 * 60_000;
    await updateAttempt(db, scope, att.id, {
      sandboxCreatedAt: start,
      sandboxDestroyedAt: start + 12 * 60_000,
    });
    const r = await go(t.secret);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.error.code).toBe("rate_limited");
    // 12 minutes used of 10: the cap is met again once 2 minutes + 1 ms have left the window.
    expect(r.error.message).toContain(new Date(start + 24 * HOUR + 2 * 60_000 + 1).toISOString());
    // Another token's runs do not count against it.
    expect((await go((await mint({ maxSandboxMinutesPerDay: 10 })).secret)).ok).toBe(true);
    now = start + 24 * HOUR + 2 * 60_000 + 1;
    expect((await go(t.secret)).ok).toBe(true);
  });
});

describe("list_api_tokens", () => {
  test("shows the budgets and the runs charged this hour", async () => {
    const t = await mint({ maxRunsPerHour: 5, maxSandboxMinutesPerDay: 60 });
    await mint({});
    await go(t.secret);
    const r = await dispatch(env(), { kind: "bearer", token: t.secret }, "list_api_tokens", {});
    if (!r.ok) throw new Error(r.error.message);
    const toks = (r.output as { tokens: { id: string; budget: Record<string, unknown> }[] }).tokens;
    expect(toks.find((x) => x.id === t.id)!.budget).toEqual({
      max_runs_per_hour: 5,
      max_sandbox_minutes_per_day: 60,
      runs_this_hour: 1,
      window_resets_at: new Date(now + HOUR).toISOString(),
    });
    expect(toks.filter((x) => x.budget.max_runs_per_hour === null).length).toBe(1);
  });
});
