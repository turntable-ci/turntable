#!/usr/bin/env bun
/**
 * CI speed comparison: queue time and wall time, p50 and p95, per runner.
 *
 * Usage:
 *   bun scripts/bench-ci-speed.ts collect --repo owner/name --workflow ci.yml \
 *     --label github-2core --runs 20 [--sha <commit>] > samples-github.json
 *   bun scripts/bench-ci-speed.ts report samples-*.json [--json]
 *
 * `collect` reads finished workflow runs through the GitHub REST API (token from
 * GH_TOKEN or GITHUB_TOKEN, read-only is enough) and records, per run, queue time
 * (first job created_at to started_at) and wall time (run started_at to the last
 * job completed_at). Use it for the GitHub and Blacksmith rows. For Turntable,
 * write the same JSON from the run records. A samples file is:
 *   { "label": string, "repo": string, "samples": [{ "queueS": number, "wallS": number }] }
 * `report` prints one table with p50 and p95 per label and repo. Percentiles use
 * the nearest-rank method, so the output is deterministic.
 */

export interface Sample {
  queueS: number;
  wallS: number;
}

export interface SampleSet {
  label: string;
  repo: string;
  samples: Sample[];
}

export interface Row {
  label: string;
  repo: string;
  n: number;
  queueP50: number;
  queueP95: number;
  wallP50: number;
  wallP95: number;
}

/** Nearest-rank percentile (p in 0..100). Throws on an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) throw new Error("percentile of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] as number;
}

export function summarize(set: SampleSet): Row {
  const q = set.samples.map((s) => s.queueS);
  const w = set.samples.map((s) => s.wallS);
  return {
    label: set.label,
    repo: set.repo,
    n: set.samples.length,
    queueP50: percentile(q, 50),
    queueP95: percentile(q, 95),
    wallP50: percentile(w, 50),
    wallP95: percentile(w, 95),
  };
}

export function formatTable(rows: Row[]): string {
  const f = (n: number): string => n.toFixed(1);
  const out = [
    "| Runner | Repo | N | Queue p50 (s) | Queue p95 (s) | Wall p50 (s) | Wall p95 (s) |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const r of rows) {
    out.push(
      `| ${r.label} | ${r.repo} | ${r.n} | ${f(r.queueP50)} | ${f(r.queueP95)} | ${f(r.wallP50)} | ${f(r.wallP95)} |`,
    );
  }
  return out.join("\n");
}

interface GhJob {
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

const secs = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 1000;

async function gh<T>(path: string, token: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path}`);
  return (await res.json()) as T;
}

/** Turns one run's jobs into a sample, or null when the run is incomplete. */
export function sampleFromJobs(jobs: GhJob[]): Sample | null {
  if (jobs.length === 0 || jobs.some((j) => !j.started_at || !j.completed_at)) return null;
  const first = jobs.reduce((a, b) =>
    Date.parse(a.created_at) <= Date.parse(b.created_at) ? a : b,
  );
  const start = jobs.reduce((a, b) =>
    Date.parse(a.started_at as string) <= Date.parse(b.started_at as string) ? a : b,
  );
  const end = jobs.reduce((a, b) =>
    Date.parse(a.completed_at as string) >= Date.parse(b.completed_at as string) ? a : b,
  );
  return {
    queueS: secs(first.created_at, start.started_at as string),
    wallS: secs(start.started_at as string, end.completed_at as string),
  };
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function collect(args: string[]): Promise<void> {
  const repo = arg(args, "repo");
  const workflow = arg(args, "workflow");
  const label = arg(args, "label");
  const want = Number(arg(args, "runs") ?? "20");
  const sha = arg(args, "sha");
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!repo || !workflow || !label || !token) {
    throw new Error("collect needs --repo, --workflow, --label and GH_TOKEN");
  }
  const q = `status=completed&per_page=100${sha ? `&head_sha=${encodeURIComponent(sha)}` : ""}`;
  const runs = await gh<{ workflow_runs: { id: number; conclusion: string | null }[] }>(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${q}`,
    token,
  );
  const samples: Sample[] = [];
  for (const run of runs.workflow_runs) {
    if (samples.length >= want) break;
    if (run.conclusion !== "success") continue;
    const { jobs } = await gh<{ jobs: GhJob[] }>(
      `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
      token,
    );
    const s = sampleFromJobs(jobs);
    if (s) samples.push(s);
  }
  if (samples.length < want) {
    console.error(`warning: only ${samples.length} of ${want} successful runs found`);
  }
  console.log(JSON.stringify({ label, repo, samples } satisfies SampleSet, null, 2));
}

async function report(args: string[]): Promise<void> {
  const files = args.filter((a) => !a.startsWith("--"));
  if (files.length === 0) throw new Error("report needs at least one samples file");
  const rows: Row[] = [];
  for (const file of files) rows.push(summarize((await Bun.file(file).json()) as SampleSet));
  console.log(args.includes("--json") ? JSON.stringify(rows, null, 2) : formatTable(rows));
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "collect") await collect(rest);
    else if (cmd === "report") await report(rest);
    else throw new Error("usage: bench-ci-speed.ts collect|report ...");
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
