import type { InsightsBreakdown, InsightsBucket } from "@/api/types";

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

export type StackSegment = { key: string; label: string; ms: number };

/** The phases of one bucket's average attempt, in the order they happen; queue is split by reason. */
export function stackSegments(b: InsightsBreakdown): StackSegment[] {
  const queue = Object.entries(b.queueByReasonMs).map(([k, ms]) => ({
    key: `queue:${k}`,
    label: `queue (${k})`,
    ms,
  }));
  const cap = Math.min(b.createCapacityMs ?? 0, b.createMs ?? 0);
  const rest: StackSegment[] = [
    // Provider capacity wait is part of create: draw it apart and keep the rest as create.
    { key: "capacity", label: "provider capacity wait", ms: cap },
    { key: "create", label: "sandbox create", ms: Math.max(0, (b.createMs ?? 0) - cap) },
    { key: "setup", label: "setup", ms: b.setupMs ?? 0 },
    { key: "steps", label: "steps", ms: b.stepsMs ?? 0 },
    { key: "post", label: "post steps", ms: b.postMs ?? 0 },
    { key: "teardown", label: "teardown", ms: b.teardownMs ?? 0 },
  ];
  return [...queue, ...rest].filter((s) => s.ms > 0);
}

/** The segments of every bucket as shares of the tallest stack (0..1), for drawing. */
export function stackHeights(
  series: InsightsBucket[],
): { segs: (StackSegment & { h: number })[] }[] {
  const all = series.map((b) => stackSegments(b.breakdown));
  const top = Math.max(1, ...all.map((s) => s.reduce((n, x) => n + x.ms, 0)));
  return all.map((segs) => ({ segs: segs.map((s) => ({ ...s, h: s.ms / top })) }));
}

const PHASE_COLOURS: Record<string, string> = {
  capacity: "bg-st-approval/50",
  create: "bg-st-approval",
  setup: "bg-st-infra",
  steps: "bg-st-success",
  post: "bg-st-cancelled",
  teardown: "bg-st-skipped",
};
// Three hues in three strengths: nine distinct queue reasons before a colour repeats.
const QUEUE_COLOURS = [
  "bg-st-queued",
  "bg-st-running",
  "bg-st-failure",
  "bg-st-queued/60",
  "bg-st-running/60",
  "bg-st-failure/60",
  "bg-st-queued/30",
  "bg-st-running/30",
  "bg-st-failure/30",
];

/** A colour class per segment: one per phase, and a distinct one per queue reason. */
export function segmentColour(key: string, queueIndex: number): string {
  return PHASE_COLOURS[key] ?? QUEUE_COLOURS[queueIndex % QUEUE_COLOURS.length]!;
}
