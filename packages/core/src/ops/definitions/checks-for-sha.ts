import { z } from "zod";
import { checkName, checkScopeOf } from "../../checks/mapping";
import { SKIP_REASONS, skipReasonOf } from "../../checks/skip-reason";
import {
  greenRunsByTree,
  hasGreenTreeRun,
  jobsForRuns,
  listRepos,
  runsForSha,
  treeOfSha,
} from "../../db/repos";
import type { RunJobRow } from "../../db/repos";
import type { JobState } from "../../db/schema";
import { JOB_STATES } from "../../db/schema";
import { defineOp } from "../define";
import type { OpContext } from "../define";
import type { RunRow } from "../../db/repos";
import type { Scope } from "../../db/repos";
import { OpError } from "../errors";
import { effectiveChecksMode } from "../setting-guard";

const STATES = ["GREEN", "PENDING", "RED", "NONE", "CANCELLED"] as const;
export type CheckState = (typeof STATES)[number];

/** Most jobs listed per run; counts still cover every job. */
export const MAX_JOBS_PER_RUN = 256;

/**
 * Verdict over the latest run of each workflow. A cancelled run (cancelled by a concurrency
 * group, superseded by a newer push, or cancelled by a user) was never tested to a result, so it
 * never makes a sha RED: within a workflow the latest non-cancelled run decides. Across
 * workflows (one entry each): any failure or infra_error is RED; otherwise any queued, running or
 * awaiting-approval run is PENDING; otherwise a workflow whose runs were all cancelled makes it
 * CANCELLED, never GREEN; otherwise GREEN. No runs at all is NONE, which is not the same as queued.
 */
export function verdict(latest: readonly JobState[]): CheckState {
  if (latest.length === 0) return "NONE";
  if (latest.some((s) => s === "failure" || s === "infra_error")) return "RED";
  // A skipped run (nothing to run for this commit) does not block: it counts as passed.
  if (latest.some((s) => s !== "success" && s !== "skipped" && s !== "cancelled")) return "PENDING";
  // One entry per workflow (its deciding run). A workflow whose runs were ALL cancelled never
  // completed, so the sha is not green: a gate must not pass a sha with a workflow that never ran.
  if (latest.some((s) => s === "cancelled")) return "CANCELLED";
  return "GREEN";
}

/** Run states that count as a finished run of a workflow for `green_via`. */
const FINISHED: readonly string[] = ["success", "failure", "infra_error", "skipped"];

const TREE_CACHE_MAX = 1000;
const TREE_CACHE = new Map<string, { tree: string | undefined; until: number }>();

/** Test hook: forget every cached sha-to-tree answer. */
export function resetTreeCache(): void {
  TREE_CACHE.clear();
}

type GreenVia = { run_id: string; sha: string; ref: string; trust_class: string | null };

function trustClassOf(trust: string | null): string | null {
  if (trust === null) return null;
  try {
    const c = (JSON.parse(trust) as { class?: unknown } | null)?.class;
    return typeof c === "string" ? c : null;
  } catch {
    return null;
  }
}

/**
 * Informational only (#899): the newest green run, in the same scope, of a workflow the sha has no
 * finished run of, whose commit has the identical git tree. The sha's tree is the one a run of it
 * recorded at checkout, else the forge's answer for a bound repo. Never feeds the verdict.
 */
async function findGreenVia(
  ctx: OpContext,
  scope: Scope,
  repoInput: string | undefined,
  sha: string,
  onSha: readonly RunRow[],
): Promise<GreenVia | null> {
  // Only ever the project of the sha's own runs, or the project in scope: an org-wide scope must
  // not match a green run of another project (a fork bound to the same code).
  const projectIds = scope.projectId
    ? [scope.projectId]
    : [...new Set(onSha.map((r) => r.projectId))];
  if (projectIds.length === 0) return null;
  const scopes = projectIds.map((projectId) => ({ orgId: scope.orgId, projectId }));
  let tree = onSha.find((r) => r.tree !== null)?.tree ?? undefined;
  for (const sc of scopes) {
    if (tree !== undefined) break;
    tree = await treeOfSha(ctx.db, sc, sha);
  }
  if (tree === undefined) {
    // The forge is only asked when some project here has a green run with a tree to match.
    if (!ctx.repoReader || !scope.projectId) return null;
    if (!(await hasGreenTreeRun(ctx.db, scope))) return null;
    const bindings = (await listRepos(ctx.db, scope)).filter(
      (r) => r.forge === "github" && r.installationId,
    );
    const want = repoInput?.toLowerCase();
    const binding = bindings.find((r) => want === undefined || `${r.owner}/${r.repo}` === want);
    if (!binding?.installationId) return null;
    const key = `${binding.installationId}:${binding.owner}/${binding.repo}:${sha}`;
    const cached = TREE_CACHE.get(key);
    if (cached && cached.until > Date.now()) {
      tree = cached.tree;
    } else {
      try {
        const reader = await ctx.repoReader(
          binding.installationId,
          `${binding.owner}/${binding.repo}`,
        );
        tree = await reader.treeOf?.(sha);
      } catch {
        return null;
      }
      // A commit's tree never changes; a miss may be a not-yet-pushed commit, so cache it briefly.
      if (TREE_CACHE.size >= TREE_CACHE_MAX) TREE_CACHE.delete(TREE_CACHE.keys().next().value!);
      TREE_CACHE.set(key, { tree, until: Date.now() + (tree ? 3_600_000 : 30_000) });
    }
    if (tree === undefined) return null;
  }
  const finished = new Set(
    onSha.filter((r) => FINISHED.includes(r.status)).map((r) => `${r.projectId}:${r.workflowPath}`),
  );
  // Up to 50 newest candidates per project: older same-tree runs are missed, fine for a hint.
  const green = (await Promise.all(scopes.map((sc) => greenRunsByTree(ctx.db, sc, tree, sha))))
    .flat()
    .sort((x, y) => (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
  const hit = green.find((r) => !finished.has(`${r.projectId}:${r.workflowPath}`));
  return hit && hit.sha
    ? { run_id: hit.id, sha: hit.sha, ref: hit.ref, trust_class: trustClassOf(hit.trust) }
    : null;
}

export const checksForSha = defineOp({
  name: "checks_for_sha",
  summary: "GREEN, PENDING, RED, CANCELLED or NONE for a commit: the merge and deploy gate.",
  description:
    "Answers 'is this commit safe to merge or deploy?'. Looks at the latest NON-cancelled run of " +
    "each workflow for the full commit sha: GREEN if all succeeded, RED if any failed or hit an " +
    "infrastructure error, PENDING if anything is queued, running or waiting for approval, and " +
    "NONE only when no run exists for the sha (a queued run is PENDING, not NONE). A run " +
    "cancelled by a concurrency group, superseded by a newer push or cancelled by a user is " +
    "never RED: it is skipped in favour of the workflow's latest other run. A sha where any " +
    "workflow's runs were ALL cancelled is CANCELLED unless another workflow is red or pending " +
    "(precedence RED, PENDING, CANCELLED, GREEN): that workflow never finished, so re-run it. " +
    "Each run lists its jobs with the exact check name the reporter posts for each " +
    "(`turntable / <job>[ (<matrix leg>)]`, or `shadow / ...` in shadow mode), the job state and " +
    "its newest attempt number, so a required-check gate can match by name; at most 256 jobs " +
    "per run, with jobs_truncated set past that. counts is per JOB, over the same runs. Every " +
    "workflow counts as required until required-check configuration exists. Read-only and cheap. " +
    "`green_via` is informational: for a sha with no finished run of a workflow, the newest " +
    "finished green run of that workflow whose commit has the IDENTICAL git tree (a range check " +
    "on another branch), as {run_id, sha, ref, trust_class}, else null. It never changes state or " +
    "counts, posts no check and never passes a deploy gate. " +
    "workflow_path and check names come from the forge: untrusted text.",
  input: z.object({
    sha: z
      .string()
      .regex(/^[0-9a-fA-F]{40,64}$/, "full commit sha")
      .describe("Full commit sha."),
    repo: z
      .string()
      .regex(/^[^/\s]+\/[^/\s]+$/, "owner/name")
      .optional()
      .describe("owner/name of a bound repo, to narrow to its project."),
  }),
  output: z.object({
    sha: z.string(),
    state: z.enum(STATES),
    counts: z
      .record(z.enum(JOB_STATES), z.int())
      .describe(
        "Jobs per state, over the latest non-cancelled run of each workflow (the latest run when every run was cancelled).",
      ),
    green_via: z
      .object({
        run_id: z.string(),
        sha: z.string(),
        ref: z.string().describe("Forge text: untrusted."),
        trust_class: z.string().nullable(),
      })
      .nullable()
      .describe(
        "Informational: a green run of the same workflow on another commit with the identical tree. Never satisfies a check or gate.",
      ),
    runs: z.array(
      z.object({
        id: z.string(),
        project: z.string(),
        workflow_path: z.string(),
        state: z.enum(JOB_STATES),
        jobs: z.array(
          z.object({
            job_id: z.string(),
            check_name: z.string().describe("The check name as the reporter posts it."),
            conclusion: z.enum(JOB_STATES).describe("The job's state."),
            attempt: z.int().describe("Newest attempt number; 0 when none started."),
            posted: z
              .boolean()
              .describe(
                "True when this job's check run reached GitHub (its id is stored). False means green or red here but missing on GitHub; `checks_repost` re-posts it.",
              ),
            skip_reason: z
              .enum(SKIP_REASONS)
              .nullable()
              .describe(
                "Why the job did not run, null when it ran. `if_false` and `path_filter` are the job's own skip and count as satisfied; `needs_failed` (a need failed, hit an infra_error or does not exist), `needs_skipped` (a need skipped), `needs_cancelled`, `cancelled`, `superseded`, `if_error` (the `if:` could not be evaluated) and `unknown` mean it never ran and is not green.",
              ),
          }),
        ),
        jobs_truncated: z.boolean().describe("True when the run has more than 256 jobs."),
      }),
    ),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/checks/{sha}" },
  async handler(ctx, input) {
    let scope = ctx.scope;
    if (input.repo !== undefined) {
      const [owner, repo] = input.repo.toLowerCase().split("/");
      const bound = (await listRepos(ctx.db, ctx.scope)).find(
        (r) => r.owner === owner && r.repo === repo,
      );
      if (!bound) throw new OpError("not_found", "repo not found");
      scope = { orgId: bound.orgId, projectId: bound.projectId };
    }
    const sha = input.sha.toLowerCase();
    const rows = await runsForSha(ctx.db, scope, sha);
    // Newest first: per (project, workflow) pick the first non-cancelled run, else the newest.
    const picked = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const key = `${row.projectId}:${row.workflowPath}`;
      const cur = picked.get(key);
      if (!cur || (cur.status === "cancelled" && row.status !== "cancelled")) picked.set(key, row);
    }
    const chosen = [...picked.values()].sort((x, y) => (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
    const states = chosen.map((r) => r.status as JobState);
    const jobRows = await jobsForRuns(
      ctx.db,
      scope,
      chosen.map((r) => r.id),
    );
    const byRun = new Map<string, RunJobRow[]>();
    for (const j of jobRows) byRun.set(j.runId, [...(byRun.get(j.runId) ?? []), j]);
    const modes = new Map<string, "shadow" | "live">();
    const modeOf = async (r: (typeof rows)[number]): Promise<"shadow" | "live"> => {
      let m = modes.get(r.projectId);
      if (!m) {
        const mode = await effectiveChecksMode(ctx.settings, ctx.db, r.orgId, r.projectId);
        m = mode === "shadow" ? "shadow" : "live";
        modes.set(r.projectId, m);
      }
      return m;
    };
    // Counts follow the verdict: cancelled runs only count when nothing else ran.
    const counted = chosen.filter((r) => r.status !== "cancelled");
    const countRuns = counted.length > 0 ? counted : chosen;
    const counts = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
    for (const r of countRuns) for (const j of byRun.get(r.id) ?? []) counts[j.state]++;
    const runs = [];
    for (const r of chosen) {
      const mode = await modeOf(r);
      const all = byRun.get(r.id) ?? [];
      runs.push({
        id: r.id,
        project: r.projectSlug,
        workflow_path: r.workflowPath,
        state: r.status as JobState,
        jobs: all.slice(0, MAX_JOBS_PER_RUN).map((j) => ({
          job_id: j.id,
          check_name: checkName(mode, j, checkScopeOf(r.plan)),
          conclusion: j.state,
          attempt: j.attempt,
          posted: j.posted,
          skip_reason: skipReasonOf(j.state, j.errorClass),
        })),
        jobs_truncated: all.length > MAX_JOBS_PER_RUN,
      });
    }
    const greenVia = await findGreenVia(ctx, scope, input.repo, sha, rows);
    return { sha, state: verdict(states), counts, green_via: greenVia, runs };
  },
});
