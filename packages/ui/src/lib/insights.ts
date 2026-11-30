import type { InsightsBucket } from "@/api/types";

export const INSIGHT_RANGES = [7, 30, 90] as const;
export const INSIGHT_EVENTS = [
  "push",
  "pull_request",
  "merge_group",
  "schedule",
  "workflow_dispatch",
] as const;
export const INSIGHT_CONCLUSIONS = [
  "success",
  "failure",
  "infra_error",
  "cancelled",
  "skipped",
  "running",
  "queued",
  "awaiting_approval",
] as const;

/** The page's filters. They live in the URL, so a view can be shared. */
export type InsightsSearch = {
  days?: number | undefined;
  bucket?: "hour" | "day" | undefined;
  workflow?: string | undefined;
  job?: string | undefined;
  event?: string | undefined;
  branch?: string | undefined;
  conclusion?: string | undefined;
  /** A bucket's start: list the runs behind it. */
  at?: string | undefined;
};

const text = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;

export function parseInsightsSearch(s: Record<string, unknown>): InsightsSearch {
  const out: InsightsSearch = {};
  const days = Number(s.days);
  if ((INSIGHT_RANGES as readonly number[]).includes(days)) out.days = days;
  if (s.bucket === "hour" || s.bucket === "day") out.bucket = s.bucket;
  const workflow = text(s.workflow, 500);
  if (workflow) out.workflow = workflow;
  const job = text(s.job, 200);
  if (job) out.job = job;
  const event = text(s.event, 64);
  if (event) out.event = event;
  const branch = text(s.branch, 255);
  if (branch) out.branch = branch;
  if ((INSIGHT_CONCLUSIONS as readonly string[]).includes(s.conclusion as string))
    out.conclusion = s.conclusion as string;
  const at = text(s.at, 40);
  if (at && !Number.isNaN(Date.parse(at))) out.at = at;
  return out;
}

export type ChartPoint = { x: number; p50: number | null; p95: number | null };

/** Map buckets to 0..1 coordinates: x by position, y as a share of the highest p95 (or p50). */
export function chartPoints(series: InsightsBucket[], kind: "runs" | "jobs"): ChartPoint[] {
  const top = Math.max(1, ...series.map((b) => Math.max(b[kind].p95Ms ?? 0, b[kind].p50Ms ?? 0)));
  const last = Math.max(1, series.length - 1);
  return series.map((b, i) => ({
    x: series.length === 1 ? 0.5 : i / last,
    p50: b[kind].p50Ms === null ? null : b[kind].p50Ms / top,
    p95: b[kind].p95Ms === null ? null : b[kind].p95Ms / top,
  }));
}

/** An SVG path through the non-null values; a gap starts a new sub-path. */
export function linePath(points: ChartPoint[], key: "p50" | "p95", w: number, h: number): string {
  let d = "";
  let pen = false;
  for (const p of points) {
    const v = p[key];
    if (v === null) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${(p.x * w).toFixed(1)} ${((1 - v) * h).toFixed(1)}`;
    pen = true;
  }
  return d;
}
