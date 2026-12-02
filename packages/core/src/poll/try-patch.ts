// A patch try run (#737): one workflow of a repo at a base commit plus an uncommitted diff, for an
// agent or person that wants to know whether a change passes without committing and pushing.
//  - it obeys the project's `untrusted_run_approval` exactly as an untrusted pull request does:
//    `human` holds every try run, `no_agents` holds an agent token's (a person's goes straight
//    through) and `any` holds none; a held run starts only through the normal approval;
//  - the class is ALWAYS `untrusted_pr`, whatever the caller's role: the diff is the caller's, not
//    reviewed, so the run gets no secrets, no write token and the untrusted egress;
//  - nothing is posted to the forge: no check, no status, no comment (the checks reporter skips
//    runs with a patch, see checks/reporter.ts), and the run is listed only for its caller;
//  - the workflow is read at the BASE commit and a patch that changes a workflow or action is
//    refused, so the code that decides what runs is never the unreviewed part;
//  - the patch is size capped, checked for paths outside the tree, and applied inside the
//    sandbox by `git apply` (see act-runner's APPLY_PATCH_SH);
//  - starts per principal are rate limited, and a start counts against the project's own
//    untrusted run cap the same as any untrusted run.
import {
  githubContext,
  MAX_WORKFLOW_BYTES,
  planWorkflow,
  workflowTooLargeMessage,
  type Value,
} from "@turntable/act-runner";
import { createHash, randomUUID } from "node:crypto";
import {
  countWaitingRuns,
  createPolledRun,
  type PolledJob,
  type Scope,
  TryLimitReached,
  validateJobGraph,
} from "../db/repos";
import { repositoryObject } from "../run/repository-facts";
import { assertRepoRelative } from "../run/safe-read";
import { MAX_TRIES_PER_HOUR, patchProblem, patchTouchesPlan, tryPlanOf } from "../run/try-run";
import type { TrustDecision } from "../trust";
import { checkScopeFor } from "../checks/mapping";
import type { PollRepoConfig } from "./config";
import {
  type DispatchRequest,
  type DispatchResult,
  DispatchError,
  WORKFLOW_PATH,
} from "./dispatch";
import { describeWorkflow, fetchLocalActions, type IngestDeps } from "./ingest";
import { effectiveApproval } from "../ops/setting-guard";
import type { SettingsRuntime } from "../settings/resolve";

// Starts of one principal run one at a time in this process, so the count inside the creating
// transaction (createPolledRun's tryLimit) is not raced by parallel calls even on a database
// whose transactions do not serialise.
const tryLocks = new Map<string, Promise<unknown>>();
async function withTryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tryLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  tryLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (tryLocks.get(key) === tail) tryLocks.delete(key);
  }
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What a try run needs on top of a dispatch request. */
export type TryRequest = Pick<DispatchRequest, "workflow" | "actor" | "role"> & {
  /** Full commit sha the patch applies to. */
  baseSha: string;
  /** A unified diff, at most MAX_TRY_PATCH_BYTES. */
  patch: string;
  /** Job ids to run (their needs come along). Absent: every job of the workflow. */
  jobs?: readonly string[] | undefined;
  /** The event the workflow sees. Its trigger filters are not applied: the caller chose to run it. */
  event: "push" | "pull_request";
  /**
   * Whether `untrusted_run_approval` holds this caller's run. The op supplies it from
   * `approvalRefusal`, the rule `approve_run` uses, so a try run follows exactly the policy an
   * untrusted pull request does: a caller that may not approve one is held.
   */
  hold: (policy: string) => boolean;
  /** The op's settings runtime, so TOML and env layers of `untrusted_run_approval` count. */
  settings?: SettingsRuntime | undefined;
};

export async function tryPatchRun(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  req: TryRequest,
): Promise<DispatchResult> {
  const now = (deps.now ?? Date.now)();
  const repo = cfg.repo;
  if (!WORKFLOW_PATH.test(req.workflow)) {
    throw new DispatchError(
      "invalid_input",
      "workflow must be a .yml or .yaml file directly under .github/workflows/",
    );
  }
  const baseSha = req.baseSha.trim().toLowerCase();
  if (!FULL_SHA.test(baseSha)) {
    throw new DispatchError("invalid_input", "base_sha must be a full commit sha");
  }
  const bad = patchProblem(req.patch);
  if (bad) throw new DispatchError("invalid_input", bad);

  const scopeOnly = { orgId: scope.orgId, projectId: scope.projectId };
  const hour = 3_600_000;
  const policy = await effectiveApproval(req.settings, deps.db, scope.orgId, scope.projectId);
  const hold = req.hold(policy);
  if (hold && (await countWaitingRuns(deps.db, scopeOnly, repo)) >= cfg.maxWaitingRuns) {
    throw new DispatchError("rate_limited", "too many runs are waiting for approval");
  }

  const yaml = await deps.github.fileAt(repo, req.workflow, baseSha);
  if (yaml === undefined) {
    throw new DispatchError(
      "not_found",
      `${req.workflow} does not exist at ${baseSha.slice(0, 12)} (is the base a commit of ${repo}?)`,
    );
  }
  if (yaml.length > MAX_WORKFLOW_BYTES) {
    throw new DispatchError("invalid_input", workflowTooLargeMessage(yaml));
  }
  const ref = `refs/heads/turntable-try`;
  const event = { name: req.event, ref };
  const workflowName = describeWorkflow(yaml)?.name ?? undefined;
  const scopeName = checkScopeFor(cfg.primary, req.workflow, workflowName);
  const githubExtra: Record<string, Value> = {
    sha: baseSha,
    actor: req.actor,
    ...(workflowName ? { workflow: workflowName } : {}),
    event: { ref, repository: repositoryObject(cfg) as Value },
  };
  let wp;
  try {
    const localFiles = /uses:\s*['"]?\.\.?\//.test(yaml)
      ? await fetchLocalActions(deps.github, repo, baseSha, yaml)
      : new Map<string, string>();
    const touched = patchTouchesPlan(req.patch, req.workflow, localFiles.keys());
    if (touched) throw new DispatchError("invalid_input", touched);
    wp = planWorkflow(yaml, event, {
      readFile: (p) => {
        assertRepoRelative(p);
        return localFiles.get(p);
      },
      github: githubExtra,
      vars: cfg.vars ?? {},
      ...(cfg.splits ? { splits: cfg.splits } : {}),
    });
  } catch (err) {
    throw new DispatchError(
      "invalid_input",
      `plan rejected: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let planned = wp.jobs;
  if (req.jobs && req.jobs.length > 0) {
    const known = new Set(planned.map((j) => j.id));
    const unknown = req.jobs.filter((j) => !known.has(j));
    if (unknown.length > 0) {
      throw new DispatchError(
        "invalid_input",
        `no such job in ${req.workflow}: ${unknown.join(", ")} (jobs: ${[...known].join(", ")})`,
      );
    }
    // The chosen jobs and everything they wait for.
    const keep = new Set(req.jobs);
    for (let grew = true; grew;) {
      grew = false;
      for (const j of planned) {
        if (!keep.has(j.id)) continue;
        for (const n of j.needsIds) {
          if (!keep.has(n)) {
            keep.add(n);
            grew = true;
          }
        }
      }
    }
    planned = planned.filter((j) => keep.has(j.id));
  }
  if (planned.length === 0) throw new DispatchError("invalid_input", "workflow has no jobs");
  const jobs: PolledJob[] = planned.map((n) => ({
    key: n.key,
    name: n.name,
    needs: n.needs,
    ...(n.matrix ? { matrix: n.matrix } : {}),
    planned: n,
  }));
  const invalid = validateJobGraph(jobs);
  if (invalid) throw new DispatchError("invalid_input", invalid);

  // Decided here and nowhere else: not computed from the caller's role or the ref.
  const decision: TrustDecision = {
    class: "untrusted_pr",
    reasons: [
      `a patch try run by ${req.actor} (project role ${req.role}): always untrusted, whatever the role`,
    ],
    facts: { event: req.event, ref, sameRepo: false, actor: req.actor },
    workflowHash: createHash("sha256").update(yaml).digest("hex"),
    decidedAt: now,
  };
  const created = await withTryLock(req.actor, () =>
    createPolledRun(deps.db, scopeOnly, {
      repo,
      provider: deps.provider,
      now,
      jobs,
      // Held by the project's policy, as an untrusted pull request is.
      hold,
      tryLimit: { actor: req.actor, since: now - hour, max: MAX_TRIES_PER_HOUR },
      seenEvent: `try:${randomUUID()}`,
      cancelInProgress: false,
      run: {
        workflowPath: req.workflow,
        event: req.event,
        ref,
        sha: baseSha,
        workflowName: workflowName ?? wp.name ?? undefined,
        runName: wp.runName,
        actor: req.actor,
        headBranch: "turntable-try",
        // `tryPatch` FIRST (SQL's coarse filter, run/try-run.ts); the typed field is what decides.
        plan: JSON.stringify({
          tryPatch: { patch: req.patch, approvalExempt: !hold },
          env: wp.env,
          github: githubContext(event, githubExtra),
          vars: cfg.vars ?? {},
          inputs: {},
          ...(wp.splitNotices.length > 0 ? { splitNotices: wp.splitNotices } : {}),
          trust: "untrusted_pr",
          egress: cfg.untrustedEgress,
          ...(scopeName ? { checkScope: scopeName } : {}),
        }),
        trust: JSON.stringify(decision),
      },
    }),
  ).catch((err: unknown) => {
    if (err instanceof TryLimitReached) {
      throw new DispatchError(
        "rate_limited",
        `patch try limit reached: ${MAX_TRIES_PER_HOUR} per hour; resets at ${new Date(err.oldest + hour).toISOString()}`,
      );
    }
    throw err;
  });
  if (!created) throw new DispatchError("conflict", "the run could not be created");
  if (tryPlanOf(created.run.plan)?.approvalExempt !== !hold) {
    throw new Error("a try run was stored without its marker");
  }
  return {
    runId: created.run.id,
    sha: baseSha,
    ref,
    trustClass: "untrusted_pr",
    held: hold,
    inputNames: [],
    superseded: created.superseded.running,
  };
}
