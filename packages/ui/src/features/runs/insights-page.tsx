import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { getBackend } from "@/api";
import type { InsightsBucket, RunInsights } from "@/api/types";
import { ErrorState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useScope } from "@/features/shell/scope";
import { formatDuration } from "@/lib/format";
import {
  chartPoints,
  INSIGHT_CONCLUSIONS,
  INSIGHT_EVENTS,
  INSIGHT_RANGES,
  type InsightsSearch,
  linePath,
  segmentColour,
  stackHeights,
} from "@/lib/insights";
import { useAsync } from "@/lib/use-async";
import { RunLink } from "./common";

const W = 600;
const H = 160;

/** Stacked time per attempt for each bucket: queue by reason, create, setup, steps, post steps, teardown. */
export function BreakdownChart({
  data,
  selected,
  onPick,
}: {
  data: RunInsights;
  selected: string | undefined;
  onPick: (start: string) => void;
}) {
  const stacks = stackHeights(data.series);
  const legend = new Map<string, { label: string; colour: string }>();
  // One colour per queue reason across the whole series, so a bar and the legend agree.
  const reasonIndex = new Map<string, number>();
  for (const k of [...new Set(stacks.flatMap((st) => st.segs.map((s) => s.key)))].sort()) {
    if (k.startsWith("queue:")) reasonIndex.set(k, reasonIndex.size);
  }
  const colourFor = (segs: { key: string; label: string }[]) => {
    return segs.map((s) => {
      const colour = segmentColour(s.key, reasonIndex.get(s.key) ?? 0);
      if (!legend.has(s.key)) legend.set(s.key, { label: s.label, colour });
      return colour;
    });
  };
  const cols = stacks.map((st) => colourFor(st.segs));
  return (
    <figure className="m-0">
      <ol
        className="m-0 flex list-none items-end p-0 border-b border-line"
        style={{ height: H }}
        aria-label={`Average time per attempt, per ${data.bucket}, stacked by phase.`}
      >
        {data.series.map((b, i) => {
          const st = stacks[i]!;
          const total = st.segs.reduce((n, s) => n + s.ms, 0);
          const detail = st.segs.map((s) => `${s.label} ${formatDuration(s.ms)}`).join(", ");
          return (
            <li key={b.start} className="flex h-full min-w-0 flex-1 items-end px-px">
              <button
                type="button"
                aria-pressed={selected === b.start}
                aria-label={`${label(b, data.bucket)}: ${formatDuration(total)} per attempt over ${b.breakdown.attempts} attempts. ${detail}. Show runs.`}
                title={`${label(b, data.bucket)}\n${detail.split(", ").join("\n")}`}
                className="flex h-full w-full cursor-pointer flex-col-reverse justify-start"
                onClick={() => onPick(b.start)}
              >
                {st.segs.map((s, j) => (
                  <span
                    key={s.key}
                    className={`block w-full ${cols[i]![j]}`}
                    style={{ height: `${(s.h * 100).toFixed(2)}%` }}
                  />
                ))}
              </button>
            </li>
          );
        })}
      </ol>
      <figcaption className="mt-2 flex flex-wrap gap-x-4 text-xs text-dim">
        {[...legend.entries()].map(([k, v]) => (
          <span key={k}>
            <span className={`mr-1 inline-block h-2 w-3 align-middle ${v.colour}`} />
            {v.label}
          </span>
        ))}
        <span>Average per attempt, by when its runs were created.</span>
      </figcaption>
    </figure>
  );
}

const money = (n: number | null): string => (n === null ? "n/a" : n.toFixed(2));

const label = (b: InsightsBucket, bucket: "hour" | "day"): string =>
  bucket === "day" ? b.start.slice(5, 10) : `${b.start.slice(5, 10)} ${b.start.slice(11, 16)}`;

/** p50 and p95 lines over time; each bucket is a button that lists the runs behind it. */
export function InsightsChart({
  data,
  kind,
  selected,
  onPick,
}: {
  data: RunInsights;
  kind: "runs" | "jobs";
  selected: string | undefined;
  onPick: (start: string) => void;
}) {
  const pts = chartPoints(data.series, kind);
  const peak = Math.max(0, ...data.series.map((b) => b[kind].p95Ms ?? b[kind].p50Ms ?? 0));
  const summary = `${kind === "runs" ? "Run" : "Job"} duration p50 and p95 per ${data.bucket}, ${data.series.length} buckets, highest ${formatDuration(peak)}.`;
  return (
    <figure className="m-0">
      <div className="relative" style={{ height: H }}>
        <svg
          role="img"
          aria-label={summary}
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full overflow-visible border-b border-line"
        >
          <path
            d={linePath(pts, "p95", W, H)}
            fill="none"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            className="stroke-st-failure"
          />
          <path
            d={linePath(pts, "p50", W, H)}
            fill="none"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            className="stroke-foreground"
          />
        </svg>
        <ol className="absolute inset-0 m-0 flex list-none p-0">
          {data.series.map((b) => (
            <li key={b.start} className="min-w-0 flex-1">
              <button
                type="button"
                aria-pressed={selected === b.start}
                aria-label={`${label(b, data.bucket)}: p50 ${formatDuration(b[kind].p50Ms)}, p95 ${formatDuration(b[kind].p95Ms)}, ${b[kind].count} ${kind}. Show runs.`}
                title={`${label(b, data.bucket)}\np50 ${formatDuration(b[kind].p50Ms)}\np95 ${formatDuration(b[kind].p95Ms)}\n${b[kind].count} ${kind}${b.partial ? " (partial)" : ""}`}
                className={`h-full w-full cursor-pointer hover:bg-foreground/10 ${selected === b.start ? "bg-foreground/15" : ""}`}
                onClick={() => onPick(b.start)}
              />
            </li>
          ))}
        </ol>
      </div>
      <figcaption className="mt-2 flex flex-wrap gap-x-4 text-xs text-dim">
        <span>
          <span className="inline-block h-0.5 w-4 bg-foreground align-middle" /> p50
        </span>
        <span>
          <span className="inline-block h-0.5 w-4 bg-st-failure align-middle" /> p95
        </span>
        <span>Start to finish, queue time excluded. Buckets are UTC.</span>
      </figcaption>
    </figure>
  );
}

function Select({
  name,
  value,
  options,
  onChange,
}: {
  name: string;
  value: string | undefined;
  options: readonly string[];
  onChange: (v: string | undefined) => void;
}) {
  return (
    <label className="flex flex-col gap-1 text-xs text-dim">
      {name}
      <select
        className="h-8 rounded-md border border-line bg-surface px-2 text-sm text-foreground"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || undefined)}
      >
        <option value="">any</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}

function TextFilter({
  name,
  value,
  onCommit,
}: {
  name: string;
  value: string | undefined;
  onCommit: (v: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(value ?? "");
  // Follow the URL (back and forward) so a blur never writes a stale value back.
  useEffect(() => setDraft(value ?? ""), [value]);
  return (
    <label className="flex flex-col gap-1 text-xs text-dim">
      {name}
      <Input
        className="h-8 w-40"
        value={draft}
        placeholder="any"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => onCommit(draft.trim() || undefined)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onCommit(draft.trim() || undefined);
        }}
      />
    </label>
  );
}

/** Run and job duration over time for one project. Filters and the picked bucket live in the URL. */
export function InsightsPage() {
  const scope = useScope();
  const { api } = getBackend();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as InsightsSearch;
  const days = search.days ?? 7;
  const bucket = search.bucket ?? (days <= 7 ? "hour" : "day");
  const [kind, setKind] = useState<"runs" | "jobs">("runs");
  const project = scope.projectSlug;
  const set = (patch: Partial<InsightsSearch>) =>
    void navigate({
      to: ".",
      search: ((prev: InsightsSearch) => ({ ...prev, at: undefined, ...patch })) as never,
    });
  const q = useAsync(
    () =>
      api.runInsights({
        project: project ?? "",
        days,
        bucket,
        workflow: search.workflow,
        job: search.job,
        event: search.event,
        branch: search.branch,
        conclusion: search.conclusion,
        bucketStart: search.at,
      }),
    [
      scope.orgSlug,
      project,
      days,
      bucket,
      search.workflow,
      search.job,
      search.event,
      search.branch,
      search.conclusion,
      search.at,
    ],
  );
  const totals = q.data?.totals[kind];

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">Insights</h1>
        <div role="group" aria-label="Range" className="flex gap-1">
          {INSIGHT_RANGES.map((r) => (
            <Button
              key={r}
              size="sm"
              variant={days === r ? "default" : "ghost"}
              aria-pressed={days === r}
              onClick={() => set({ days: r })}
            >
              {r} days
            </Button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <Select
          name="Bucket"
          value={bucket}
          options={["hour", "day"]}
          onChange={(v) => set({ bucket: v as "hour" | "day" | undefined })}
        />
        <TextFilter
          name="Workflow"
          value={search.workflow}
          onCommit={(v) => set({ workflow: v })}
        />
        <TextFilter name="Job" value={search.job} onCommit={(v) => set({ job: v })} />
        <Select
          name="Event"
          value={search.event}
          options={INSIGHT_EVENTS}
          onChange={(v) => set({ event: v })}
        />
        <TextFilter name="Branch" value={search.branch} onCommit={(v) => set({ branch: v })} />
        <Select
          name="Conclusion"
          value={search.conclusion}
          options={INSIGHT_CONCLUSIONS}
          onChange={(v) => set({ conclusion: v })}
        />
      </div>
      {q.error && !q.data ? (
        <ErrorState title="Could not load insights" message={q.error} onRetry={q.reload} />
      ) : !q.data ? (
        <div role="status" aria-label="Loading" className="space-y-3">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-44 w-full" />
        </div>
      ) : (
        <section className="rounded-xl border border-line bg-surface p-4">
          <div role="group" aria-label="Measure" className="mb-3 flex gap-1">
            {(["runs", "jobs"] as const).map((k) => (
              <Button
                key={k}
                size="sm"
                variant={kind === k ? "default" : "ghost"}
                aria-pressed={kind === k}
                onClick={() => setKind(k)}
              >
                {k === "runs" ? "Runs" : "Jobs"}
              </Button>
            ))}
          </div>
          <p className="mb-4 text-sm text-dim">
            {totals?.count ?? 0} {kind} in the last {days} days: p50 {formatDuration(totals?.p50Ms)}
            , p95 {formatDuration(totals?.p95Ms)}.
            {q.data.truncated
              ? ` Showing data from ${q.data.coveredFrom.slice(0, 16).replace("T", " ")} UTC only: narrow the range or filters.`
              : ""}
          </p>
          {q.data.series.length === 0 ? (
            <p className="py-8 text-center text-sm text-dim">No runs match these filters.</p>
          ) : (
            <InsightsChart
              data={q.data}
              kind={kind}
              selected={search.at}
              onPick={(start) => set({ at: start })}
            />
          )}
          {q.data.series.length > 0 ? (
            <div className="mt-6">
              <h2 className="mb-2 text-sm font-medium">Where the time goes</h2>
              <BreakdownChart
                data={q.data}
                selected={search.at}
                onPick={(start) => set({ at: start })}
              />
              <p className="mt-3 text-sm text-dim">
                Sandbox time: {q.data.totals.sandbox.minutes.toFixed(1)} min over{" "}
                {q.data.totals.sandbox.attempts} attempts
                {q.data.totals.sandbox.estimatedAttempts > 0
                  ? ` (${q.data.totals.sandbox.estimatedAttempts} still running, estimated)`
                  : ""}
                . Estimated cost:{" "}
                {q.data.totals.sandbox.cost === null
                  ? "not set (the instance admin sets sandbox_cost_per_vcpu_minute)"
                  : money(q.data.totals.sandbox.cost)}
                .
              </p>
            </div>
          ) : null}
          {search.at && q.data.drilldown ? (
            <div className="mt-5">
              <h2 className="mb-2 text-sm font-medium">
                Runs from {search.at.slice(0, 16).replace("T", " ")} UTC
              </h2>
              {q.data.drilldown.length === 0 ? (
                <p className="text-sm text-dim">No runs to show for this bucket.</p>
              ) : (
                <ul className="m-0 list-none divide-y divide-line p-0 text-sm">
                  {q.data.drilldown.map((r) => (
                    <li key={r.runId} className="flex flex-wrap items-center gap-x-3 py-1.5">
                      <RunLink
                        orgSlug={scope.orgSlug ?? ""}
                        projectSlug={project ?? ""}
                        runId={r.runId}
                        className="font-mono underline"
                      >
                        {r.runId.slice(-8)}
                      </RunLink>
                      <span className="truncate">{r.workflowPath}</span>
                      <span className="text-dim">{r.event}</span>
                      <span className="text-dim">{r.state}</span>
                      <span className="ml-auto tabular-nums">{formatDuration(r.durationMs)}</span>
                      <span className="tabular-nums text-dim">
                        {r.sandboxMinutes.toFixed(1)} min
                        {r.cost === null ? "" : `, ${money(r.cost)}`}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}
