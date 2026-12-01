import { expect, test } from "bun:test";
import type { InsightsBucket } from "../src/api/types";
import {
  chartPoints,
  linePath,
  parseInsightsSearch,
  stackHeights,
  stackSegments,
} from "../src/lib/insights";
import { createFixture } from "../src/api/fixture/adapter";

const stats = (p50: number | null, p95: number | null) => ({
  count: 1,
  finished: p50 === null ? 0 : 1,
  p50Ms: p50,
  p95Ms: p95,
  avgMs: p50,
});
const bucket = (start: string, p50: number | null, p95: number | null): InsightsBucket => ({
  start,
  partial: false,
  runs: stats(p50, p95),
  jobs: stats(p50, p95),
  breakdown: {
    attempts: 1,
    queueMs: 3000,
    queueByReasonMs: { needs: 1000, org_cap: 2000 },
    createMs: 1000,
    setupMs: 2000,
    stepsMs: 4000,
    teardownMs: null,
  },
  sandbox: { attempts: 1, estimatedAttempts: 0, minutes: 1, cost: null },
});

test("the URL search keeps only valid filters", () => {
  expect(
    parseInsightsSearch({
      days: "30",
      bucket: "hour",
      event: "merge_group",
      conclusion: "failure",
      branch: "main",
      at: "2026-11-01T00:00:00.000Z",
    }),
  ).toEqual({
    days: 30,
    bucket: "hour",
    event: "merge_group",
    conclusion: "failure",
    branch: "main",
    at: "2026-11-01T00:00:00.000Z",
  });
  expect(
    parseInsightsSearch({ days: "5", bucket: "week", conclusion: "bogus", at: "nope", job: "" }),
  ).toEqual({});
});

test("chart points scale to the highest p95 and a gap breaks the line", () => {
  const pts = chartPoints(
    [bucket("a", 50, 100), bucket("b", null, null), bucket("c", 100, 200)],
    "runs",
  );
  expect(pts.map((p) => p.p95)).toEqual([0.5, null, 1]);
  expect(pts.map((p) => p.x)).toEqual([0, 0.5, 1]);
  expect(linePath(pts, "p95", 100, 100)).toBe("M0.0 50.0M100.0 0.0");
});

test("the fixture answers a series and a drill-down for a picked bucket", async () => {
  const fx = createFixture({ latency: [0, 0], tickMs: 50, seed: "ins" });
  const api = fx.api;
  const a = await api.runInsights({ project: "api", days: 7, bucket: "day" });
  expect(a.series).toHaveLength(7);
  expect(a.drilldown).toBeUndefined();
  const b = await api.runInsights({
    project: "api",
    days: 7,
    bucket: "day",
    bucketStart: a.series[0]!.start,
  });
  expect(b.drilldown?.length).toBeGreaterThan(0);
  fx.stop();
});

test("stack segments split queue by reason and drop empty phases", () => {
  const b = bucket("a", 1, 1);
  expect(stackSegments(b.breakdown).map((s) => [s.key, s.ms])).toEqual([
    ["queue:needs", 1000],
    ["queue:org_cap", 2000],
    ["create", 1000],
    ["setup", 2000],
    ["steps", 4000],
  ]);
  const [h] = stackHeights([b]);
  expect(h!.segs.reduce((n, s) => n + s.h, 0)).toBeCloseTo(1);
});

test("the cost rate is read from the URL and the fixture prices sandbox minutes", async () => {
  expect(parseInsightsSearch({ rate: "0.008" }).rate).toBe(0.008);
  expect(parseInsightsSearch({ rate: "-1" }).rate).toBeUndefined();
  const fx = createFixture({ latency: [0, 0], tickMs: 50, seed: "ins" });
  const r = await fx.api.runInsights({ project: "api", days: 7, bucket: "day", costPerMinute: 2 });
  expect(r.totals.sandbox.cost).toBeCloseTo(r.totals.sandbox.minutes * 2, 3);
  expect(
    (await fx.api.runInsights({ project: "api", days: 7, bucket: "day" })).totals.sandbox.cost,
  ).toBeNull();
  fx.stop();
});
