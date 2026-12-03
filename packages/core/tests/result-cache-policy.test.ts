// The result cache policy and eviction (#1004): the per-job value parser, the lookup's max age and
// run scope, the pure eviction plan and one pass over a real database.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Db } from "../src/db";
import { putJobResult } from "../src/db/repos";
import { putStoredSetting } from "../src/db/repos/settings";
import { lookup, type CandidateResult } from "../src/result-cache/eligibility";
import { planEviction } from "../src/result-cache/evict";
import {
  parseResultCachePolicy,
  policyFromTexts,
  type ResultCachePolicy,
} from "../src/result-cache/policy";
import { evictionTotals, resetEvictionTotals, runResultEviction } from "../src/result-cache/sweep";
import { resultCacheMaxMibSetting, settingsRegistry } from "../src/settings/definitions";
import { storeTarget } from "../src/settings/resolve";
import { seedWorld, type Tenant } from "./ops-helpers";

const T0 = Date.UTC(2026, 11, 3, 12);
const H = 3_600_000;
const DAY = 24 * H;
const TREE = "1".repeat(40);

describe("policy parser", () => {
  test.each<[string, ResultCachePolicy]>([
    ["off", { kind: "off" }],
    ["RUN", { kind: "run" }],
    ["30m", { kind: "age", maxAgeMs: 30 * 60_000, text: "30m" }],
    ["12h", { kind: "age", maxAgeMs: 12 * H, text: "12h" }],
    ["7d", { kind: "age", maxAgeMs: 7 * DAY, text: "7d" }],
  ])("%s is accepted", (raw, policy) => {
    expect(parseResultCachePolicy(raw)).toEqual({ ok: true, policy });
  });
  const bad = ["", "on", "shadow", "0m", "7", "7w", "-1d", "1.5h", "31d", "999999999999d", "1d 2h"];
  for (const raw of bad) {
    test(`${JSON.stringify(raw)} is refused with a message that names the variable`, () => {
      const r = parseResultCachePolicy(raw);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^TURNTABLE_RESULT_CACHE: .*(expected|at least|limit)/);
    });
  }
  test("read from workflow text: quotes, comments, strictest wins, an invalid entry refuses", () => {
    const wf = (v: string) => `env:\n  TURNTABLE_RESULT_CACHE: ${v}\njobs: {}\n`;
    expect(policyFromTexts([wf('"12h"')])).toEqual({
      ok: true,
      policy: { kind: "age", maxAgeMs: 12 * H, text: "12h" },
    });
    expect(policyFromTexts([wf("run # same run only")])).toEqual({
      ok: true,
      policy: { kind: "run" },
    });
    expect(policyFromTexts([wf("7d"), wf("1h")])).toMatchObject({ policy: { maxAgeMs: H } });
    expect(policyFromTexts([wf("7d"), wf("off")])).toEqual({ ok: true, policy: { kind: "off" } });
    expect(policyFromTexts(["name: x\n"])).toEqual({ ok: true, policy: { kind: "default" } });
    expect(policyFromTexts([wf("7d"), wf("forever")]).ok).toBe(false);
    expect(policyFromTexts([wf("")]).ok).toBe(false);
  });
});

const entry = (o: Partial<CandidateResult> = {}): CandidateResult => ({
  id: "r1",
  klass: "protected",
  event: "push",
  tree: TREE,
  createdAt: T0 - 2 * H,
  expiresAt: T0 + DAY,
  sourceRunId: "run-a",
  sourceJobId: "job-a",
  ...o,
});
const c = (o = {}) => ({
  klass: "protected",
  event: "push",
  tree: TREE,
  uplift: "off" as const,
  ...o,
});

describe("lookup honours the policy", () => {
  test("max age: an older entry misses as too_old, a younger one hits", () => {
    const age = (ms: number) => ({ kind: "age" as const, maxAgeMs: ms, text: "x" });
    expect(lookup(c({ policy: age(3 * H) }), [entry()], T0).hit).toBe(true);
    expect(lookup(c({ policy: age(H) }), [entry()], T0)).toEqual({ hit: false, reason: "too_old" });
    expect(lookup(c({ policy: age(2 * H) }), [entry()], T0).hit).toBe(true);
  });
  test("run scope: only the same run's entry is reused, else scope", () => {
    const policy = { kind: "run" as const };
    expect(lookup(c({ policy, runId: "run-a" }), [entry()], T0).hit).toBe(true);
    expect(lookup(c({ policy, runId: "run-b" }), [entry()], T0)).toEqual({
      hit: false,
      reason: "scope",
    });
    expect(lookup(c({ policy }), [entry()], T0)).toEqual({ hit: false, reason: "scope" });
  });
  test("a younger entry wins over a too-old one; class and expiry still come first", () => {
    const policy = { kind: "age" as const, maxAgeMs: H, text: "1h" };
    const young = entry({ id: "young", createdAt: T0 - 10 * 60_000, klass: "protected" });
    const hit = lookup(c({ policy }), [entry(), young], T0);
    expect(hit).toMatchObject({ hit: true, entry: { id: "young" } });
    expect(lookup(c({ policy }), [entry({ klass: "untrusted_pr" })], T0)).toEqual({
      hit: false,
      reason: "class",
    });
    expect(lookup(c({ policy }), [entry({ expiresAt: T0 - 1 })], T0)).toEqual({
      hit: false,
      reason: "expired",
    });
  });
  test("no policy or `default` keeps the old behaviour", () => {
    expect(lookup(c(), [entry({ createdAt: T0 - 20 * DAY })], T0).hit).toBe(true);
    expect(lookup(c({ policy: { kind: "default" } }), [entry()], T0).hit).toBe(true);
  });
});

describe("eviction plan", () => {
  const e = (id: string, projectId: string, bytes: number, age: number, ttl = DAY) => ({
    id,
    projectId,
    bytes,
    createdAt: T0 - age,
    expiresAt: T0 - age + ttl,
  });
  const none = { now: T0, maxBytes: () => 0, minFreeBytes: 0, freeBytes: undefined };

  test("expired go first, then least recently used until the project fits", () => {
    const rows = [
      e("old-expired", "p", 100, 3 * DAY),
      e("a", "p", 100, 3 * H),
      e("b", "p", 100, 2 * H),
      e("c", "p", 100, H),
      e("other", "q", 1000, H),
    ];
    const plan = planEviction(rows, { ...none, maxBytes: (p) => (p === "p" ? 150 : 0) });
    expect(plan.evict).toEqual([
      { id: "old-expired", bytes: 100, reason: "expired" },
      { id: "a", bytes: 100, reason: "max_used" },
      { id: "b", bytes: 100, reason: "max_used" },
    ]);
  });
  test("min free space evicts the oldest across projects until it is met", () => {
    const rows = [e("x", "p", 100, 3 * H), e("y", "q", 100, 2 * H), e("z", "p", 100, H)];
    const plan = planEviction(rows, { ...none, minFreeBytes: 1000, freeBytes: 800 });
    expect(plan.evict.map((x) => [x.id, x.reason])).toEqual([
      ["x", "min_free"],
      ["y", "min_free"],
    ]);
    expect(planEviction(rows, { ...none, minFreeBytes: 1000, freeBytes: 1000 }).evict).toEqual([]);
    // An unreadable disk skips the rule.
    expect(planEviction(rows, { ...none, minFreeBytes: 1000, freeBytes: undefined }).evict).toEqual(
      [],
    );
  });
  test("no limits and nothing expired evicts nothing", () => {
    expect(planEviction([e("a", "p", 1, H)], none).evict).toEqual([]);
  });
});

describe("eviction pass", () => {
  let db: Db;
  let a: Tenant;
  beforeEach(async () => {
    ({ db, a } = await seedWorld());
    resetEvictionTotals();
  });
  const put = (key: string, age: number, ttlMs: number, size = 2000) =>
    putJobResult(
      db,
      { orgId: a.orgId, projectId: a.projectId },
      {
        key,
        keyVersion: 1,
        klass: "protected",
        event: "push",
        tree: TREE,
        outputs: { o: "x".repeat(size) },
        artifactIds: [],
        sourceRunId: "r",
        sourceJobId: "j",
        sourceAttempt: 1,
        durationMs: 1,
        inputs: {},
        now: T0 - age,
        ttlMs,
      },
    );

  test("the setting is registered with env and toml", () => {
    expect(settingsRegistry.get("result_cache_max_mib")).toBe(resultCacheMaxMibSetting);
    expect(resultCacheMaxMibSetting.env).toEqual(["TURNTABLE_RESULT_CACHE_MAX_MIB"]);
    expect(resultCacheMaxMibSetting.toml).toBe("result_cache_max_mib");
    expect(settingsRegistry.get("result_cache_min_free_mib")?.env).toEqual([
      "TURNTABLE_RESULT_CACHE_MIN_FREE_MIB",
    ]);
  });

  test("with no limit only the expired entry goes; totals say so", async () => {
    await put("dead", 3 * DAY, DAY);
    await put("live", H, DAY);
    const r = await runResultEviction(db, { rt: undefined, now: T0 });
    expect(r.entries).toBe(1);
    const t = evictionTotals(a.projectId);
    expect(t).toMatchObject({ passes: 1, entries: 1 });
    expect(t.by_reason.expired.entries).toBe(1);
    expect((await runResultEviction(db, { rt: undefined, now: T0 })).entries).toBe(0);
  });

  test("over the project's max the oldest goes, over the free space floor more goes", async () => {
    await put("k1", 3 * H, 7 * DAY, 400_000);
    await put("k2", 2 * H, 7 * DAY, 400_000);
    await put("k3", H, 7 * DAY, 400_000);
    await putStoredSetting(
      db,
      storeTarget(resultCacheMaxMibSetting, { orgId: a.orgId, projectId: a.projectId }),
      "result_cache_max_mib",
      1,
      "t",
      T0,
    );
    const r = await runResultEviction(db, { rt: undefined, now: T0 });
    // 3 x ~400 kB is over 1 MiB, so the oldest goes and two remain.
    expect(r.entries).toBe(1);
    expect(r.bytes).toBeGreaterThan(400_000);
    const t = evictionTotals(a.projectId);
    expect(t.by_reason.max_used.entries).toBe(1);
    expect(t.last_pass?.bytes).toBe(r.bytes);
  });
});
