// `workflow_dispatch`: a person (or token) with the project role asks for one workflow to run at
// one ref with inputs. Everything the run trusts is decided here, from the forge and the stored
// project config, never from the caller:
//  - the ref (a branch or tag, never a bare sha, as on GitHub) is resolved to a commit sha NOW,
//    in this repository only (a fork's branch and an unknown name are refused), and the run is
//    for exactly that sha;
//  - all forge round trips and validation come first and write nothing; the run, its jobs and
//    the dedupe marker are then written in ONE transaction (createPolledRun), so a failure
//    leaves nothing behind;
//  - the workflow is read at that sha and must declare `on.workflow_dispatch`; the inputs are
//    validated against its declaration;
//  - the class comes from `decideRun`, the same decision every run gets: the default branch (and
//    the project's protected refs) is protected, any other branch is trusted_pr, a tag matching
//    the project's release patterns is a release. A release run is always HELD for approval (the
//    sha and workflow bound approval a tag push needs when no ruleset protects the tag): a
//    dispatch never skips an approval a push or tag would need.
import { workflowReadiness } from "../scheduler/workflow-readiness";
import {
  githubContext,
  matchesPatterns,
  MAX_WORKFLOW_BYTES,
  planWorkflow,
  workflowHeadCheckouts,
  workflowTooLargeMessage,
  type Value,
} from "@turntable/act-runner";
import { createHash, randomUUID } from "node:crypto";
import {
  countPolledSince,
  countWaitingRuns,
  createPolledRun,
  findIdempotentRun,
  idempotencyEvent,
  IDEMPOTENCY_SHA,
  getProjectEgress,
  markPollSkipped,
  pollMarkerRunId,
  pollMarkerRun,
  type PolledJob,
  type Scope,
  type Run,
  type Superseded,
  validateJobGraph,
} from "../db/repos";
import { TERMINAL_STATES } from "../db/job-state";
import { repositoryObject } from "../run/repository-facts";
import { assertRepoRelative } from "../run/safe-read";
import { effectiveConcurrencyQueueMax } from "../ops/setting-guard";
import type { RunDispatchAgents } from "../settings/definitions";
import { autoReleaseFor } from "./auto-release";
import { classifyRun, decideRun, needsApproval, type TrustClass } from "../trust";
import { checkScopeFor } from "../checks/mapping";
import type { PollRepoConfig } from "./config";
import { validateDispatchInputs } from "./dispatch-inputs";
import { describeWorkflow, fetchLocalActions, type IngestDeps } from "./ingest";
import type { SettingsRuntime } from "../settings/resolve";
import { tryPatchRun } from "./try-patch";

export type DispatchErrorCode =
  "invalid_input" | "not_found" | "conflict" | "rate_limited" | "unavailable" | "forbidden";

/** A refusal with its reason; nothing was created. */
export class DispatchError extends Error {
  readonly code: DispatchErrorCode;
  constructor(code: DispatchErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type DispatchRequest = {
  /** Path under `.github/workflows/`. */
  workflow: string;
  /** A branch or tag name, or its full ref (refs/heads/..., refs/tags/...). */
  ref: string;
  inputs: Record<string, string>;
  /** Who dispatched: stored as the run's actor and in the trust facts. */
  actor: string;
  /** The project role that allowed it, recorded in the trust reasons. */
  role: string;
  /**
   * The project's `run_dispatch_agents` policy, set ONLY when the caller is an agent token (a
   * person's dispatch leaves it unset and is never limited by it).
   */
  agentPolicy?: RunDispatchAgents | undefined;
  /**
   * Set with `agentPolicy` when the project's `release_approval_level` is `auto` (#1070): an
   * agent may then dispatch a release run under `unprivileged`. `none` still refuses it.
   */
  releaseAuto?: boolean | undefined;
  /**
   * A caller-chosen key (#1094): a repeat within 24 h returns the first call's run, creates
   * nothing and sets `replayed`. Scoped to the project, repo, workflow, caller, role and ref.
   */
  idempotencyKey?: string | undefined;
  /**
   * Set ONLY by `run_try` (#737): not a dispatch but a patch try run. `ref` is then the base
   * commit sha, and the run is always untrusted_pr (see poll/try-patch.ts).
   */
  tryPatch?:
    | {
        patch: string;
        jobs?: readonly string[] | undefined;
        event: "push" | "pull_request";
        hold: (policy: string) => boolean;
        settings?: SettingsRuntime | undefined;
      }
    | undefined;
};

const AGENT_NONE_REFUSAL =
  "agent tokens may not dispatch runs in this project (run_dispatch_agents)";
const AGENT_PRIVILEGED_REFUSAL =
  "agent tokens may not dispatch protected or release runs in this project (run_dispatch_agents)";

const isPrivileged = (k: TrustClass): boolean => k === "protected" || k === "release";

/**
 * The refusal an agent's dispatch gets under the project's policy for a run of class `klass`, or
 * undefined. `klass` undefined (the class is not known yet) checks only the `none` policy.
 */
function agentRefusal(req: DispatchRequest, klass: TrustClass | undefined): string | undefined {
  if (req.agentPolicy === undefined || req.agentPolicy === "any") return undefined;
  if (req.agentPolicy === "none") return AGENT_NONE_REFUSAL;
  if (klass === "release" && req.releaseAuto === true) return undefined;
  return klass !== undefined && isPrivileged(klass) ? AGENT_PRIVILEGED_REFUSAL : undefined;
}

/** The class a maintainer's dispatch gets for a ref, from the project's own config (no forge). */
function classOf(cfg: PollRepoConfig, ref: string, isTag: boolean): TrustClass {
  return classifyRun({
    event: "workflow_dispatch",
    ref,
    fork: false,
    authorTrusted: true,
    actorPermission: "maintain",
    protectedRefs: [`refs/heads/${cfg.defaultBranch}`, ...cfg.protectedRefs],
    ...(isTag ? { releaseRefs: cfg.tagRefs } : {}),
  });
}

/**
 * Refuses an agent's dispatch from the ref NAME alone, before any forge call: the class is only
 * known after the ref resolves, so this takes the strictest class the name can have (a bare name
 * may be a branch or a tag). Throws a DispatchError; a person's dispatch always passes.
 */
export function refuseAgentByName(cfg: PollRepoConfig, req: DispatchRequest): void {
  if (req.agentPolicy === undefined) return;
  if (req.tryPatch) {
    // A try run is always untrusted_pr: only the `none` policy refuses an agent.
    const why = agentRefusal(req, "untrusted_pr");
    if (why) throw new DispatchError("forbidden", why);
    return;
  }
  const text = req.ref.trim();
  const asBranch = !text.startsWith("refs/tags/");
  const asTag = !text.startsWith("refs/heads/");
  const name = text.replace(/^refs\/(heads|tags)\//, "");
  const classes: TrustClass[] = [];
  if (asBranch) classes.push(classOf(cfg, `refs/heads/${name}`, false));
  if (asTag) classes.push(classOf(cfg, `refs/tags/${name}`, true));
  const klass = classes.find(isPrivileged) ?? classes[0];
  const why = agentRefusal(req, klass);
  if (why) throw new DispatchError("forbidden", why);
}

export type DispatchResult = {
  runId: string;
  sha: string;
  /** The full ref the run is for. */
  ref: string;
  trustClass: TrustClass;
  /** True when the run waits for approval before any job starts. */
  held: boolean;
  /** Names of the inputs the run got (declared ones, defaults included). */
  inputNames: string[];
  /** Attempts of older runs this one took over (cancel-in-progress) whose sandboxes must stop. */
  superseded: Superseded["running"];
  /** Ids of the older runs this one superseded (cancelled in favour of it). */
  supersededRunIds?: string[] | undefined;
  /**
   * True when no run was created: the idempotency key was seen, or a live run of this release
   * tag and sha already exists (made by ingest or an earlier dispatch). `runId` is that run.
   */
  replayed?: boolean | undefined;
};

/** What the server hands the `run_dispatch` op: the poller's dispatch, for the project's repo. */
export type RunDispatcher = (
  scope: Required<Scope>,
  repo: string | undefined,
  req: DispatchRequest,
) => Promise<DispatchResult & { repo: string }>;

/** The result for a run that already exists, rebuilt from its stored row. */
function replayOf(run: Run): DispatchResult {
  let trust: { class?: TrustClass; facts?: { input_names?: unknown } } = {};
  try {
    trust = JSON.parse(run.trust ?? "{}") as typeof trust;
  } catch {
    // A run without readable trust facts: the class falls back below.
  }
  const names = trust.facts?.input_names;
  return {
    runId: run.id,
    sha: run.sha ?? "",
    ref: run.ref ?? "",
    trustClass: trust.class ?? "untrusted_pr",
    held: run.status === "awaiting_approval",
    inputNames: Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [],
    superseded: [],
    supersededRunIds: [],
    replayed: true,
  };
}

const scopeOf = (s: Required<Scope>) => ({ orgId: s.orgId, projectId: s.projectId });

export const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * A ref to a commit of this repository: `{ ref, sha }`, the ref in full. A branch or a tag ONLY,
 * as on GitHub: a bare commit sha is refused. A name that is both a branch and a tag is refused
 * as ambiguous, so the caller says which.
 */
export async function resolveDispatchRef(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  input: string,
): Promise<{ ref: string; sha: string; kind: "branch" | "tag" }> {
  const repo = cfg.repo;
  const text = input.trim();
  const notARef = () =>
    new DispatchError(
      "invalid_input",
      `ref must be a branch or tag of ${repo}; a bare commit sha is not accepted (as on GitHub)`,
    );
  if (FULL_SHA.test(text)) throw notARef();
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(text) || text.includes("..") || text.endsWith("/")) {
    throw notARef();
  }
  const wantHeads = text.startsWith("refs/heads/");
  const wantTags = text.startsWith("refs/tags/");
  if (text.startsWith("refs/") && !wantHeads && !wantTags) {
    throw notARef();
  }
  const name = wantHeads
    ? text.slice("refs/heads/".length)
    : wantTags
      ? text.slice("refs/tags/".length)
      : text;
  const branch = wantTags ? undefined : await deps.github.refObject(repo, "heads", name);
  const tag = wantHeads ? undefined : await deps.github.refObject(repo, "tags", name);
  if (branch && tag) {
    throw new DispatchError(
      "invalid_input",
      `${name} is both a branch and a tag of ${repo}; give refs/heads/${name} or refs/tags/${name}`,
    );
  }
  if (branch) return { ref: `refs/heads/${name}`, sha: branch.sha, kind: "branch" };
  if (tag) {
    let sha = tag.sha;
    if (tag.type === "tag") {
      const peeled = await deps.github.peelTag(repo, tag.sha);
      if (!peeled)
        throw new DispatchError("invalid_input", `tag ${name} does not point at a commit`);
      sha = peeled.sha;
    }
    return { ref: `refs/tags/${name}`, sha, kind: "tag" };
  }
  throw notARef();
}

/**
 * Creates the run for one dispatch, or throws a DispatchError. `scope` is the project the repo's
 * binding belongs to (the caller checked); the run lands there.
 */
export async function dispatchWorkflow(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  req: DispatchRequest,
): Promise<DispatchResult> {
  if (req.tryPatch) {
    return tryPatchRun(deps, cfg, scope, {
      workflow: req.workflow,
      actor: req.actor,
      role: req.role,
      baseSha: req.ref,
      ...req.tryPatch,
    });
  }
  const now = (deps.now ?? Date.now)();
  const repo = cfg.repo;
  if (!WORKFLOW_PATH.test(req.workflow)) {
    throw new DispatchError(
      "invalid_input",
      "workflow must be a .yml or .yaml file directly under .github/workflows/",
    );
  }
  // The stored key is bound to the caller, role and requested ref, so one caller cannot claim
  // another caller's key (an agent pre-claiming a person's release key).
  const idemKey = req.idempotencyKey
    ? new Bun.CryptoHasher("sha256")
        .update(JSON.stringify([req.actor, req.role, req.ref, req.idempotencyKey]))
        .digest("hex")
    : undefined;
  // A repeated idempotency key replays the first call before any forge round trip.
  if (idemKey) {
    const prior = await findIdempotentRun(deps.db, scopeOf(scope), {
      repo,
      workflowPath: req.workflow,
      key: idemKey,
      now,
    });
    if (prior) return replayOf(prior);
  }
  const target = await resolveDispatchRef(deps, cfg, req.ref);
  const yaml = await deps.github.fileAt(repo, req.workflow, target.sha);
  if (yaml === undefined) {
    throw new DispatchError(
      "not_found",
      `${req.workflow} does not exist at ${target.sha.slice(0, 12)}`,
    );
  }
  if (yaml.length > MAX_WORKFLOW_BYTES) {
    throw new DispatchError("invalid_input", workflowTooLargeMessage(yaml));
  }
  const parsed = validateDispatchInputs(yaml, req.inputs);
  if (!parsed.ok) throw new DispatchError("invalid_input", parsed.reason);

  const isTag = target.kind === "tag";
  const event = { name: "workflow_dispatch", ref: target.ref };
  const workflowName = describeWorkflow(yaml)?.name ?? undefined;
  const scopeName = checkScopeFor(cfg.primary, req.workflow, workflowName);
  const githubExtra: Record<string, Value> = {
    sha: target.sha,
    actor: req.actor,
    ...(workflowName ? { workflow: workflowName } : {}),
    event: {
      inputs: parsed.strings,
      ref: target.ref,
      repository: repositoryObject(cfg) as Value,
    },
  };
  let wp;
  try {
    const localFiles = /uses:\s*['"]?\.\.?\//.test(yaml)
      ? await fetchLocalActions(deps.github, repo, target.sha, yaml)
      : new Map<string, string>();
    wp = planWorkflow(yaml, event, {
      readFile: (p) => {
        assertRepoRelative(p);
        return localFiles.get(p);
      },
      github: githubExtra,
      vars: cfg.vars ?? {},
      inputs: parsed.typed,
      ...(cfg.splits ? { splits: cfg.splits } : {}),
    });
  } catch (err) {
    throw new DispatchError(
      "invalid_input",
      `plan rejected: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!wp.trigger.matched) {
    throw new DispatchError("invalid_input", `not triggered: ${wp.trigger.reason}`);
  }
  if (wp.jobs.length === 0) throw new DispatchError("invalid_input", "workflow has no jobs");
  const jobs: PolledJob[] = wp.jobs.map((n) => ({
    key: n.key,
    name: n.name,
    needs: n.needs,
    ...(n.matrix ? { matrix: n.matrix } : {}),
    planned: n,
  }));
  const invalid = validateJobGraph(jobs);
  if (invalid) throw new DispatchError("invalid_input", invalid);

  // The class: the same decision as any run. The caller's project role is what authorised the
  // dispatch, so it stands in for a maintainer's forge permission; the reason says so.
  const base = decideRun({
    event: "workflow_dispatch",
    ref: target.ref,
    sameRepo: true,
    actor: req.actor,
    permission: "maintain",
    protectedRefs: [`refs/heads/${cfg.defaultBranch}`, ...cfg.protectedRefs],
    // Only tags the project opted in as release refs are releases.
    ...(isTag ? { releaseRefs: cfg.tagRefs } : {}),
    workflowHash: createHash("sha256").update(yaml).digest("hex"),
    now,
  });
  // The class is now known: an agent that looked unprivileged by name but resolved to a protected
  // or release run is refused the same way, and nothing is created.
  const late = agentRefusal(req, base.class);
  if (late) throw new DispatchError("forbidden", late);
  const release = base.class === "release";
  const autoRelease = await autoReleaseFor(deps.db, scope, base.class, release, yaml);
  const decision = {
    ...base,
    reasons: [
      ...base.reasons,
      `dispatched by ${req.actor} with project role ${req.role}`,
      ...(release
        ? [
            autoRelease?.runWaived
              ? "a release ref: not held, the project's release_approval_level is auto (audited as release.auto_released)"
              : "a release ref: held for approval by a release operator, as a tag push no ruleset protects is",
          ]
        : []),
    ],
    facts: {
      ...base.facts,
      ...(isTag ? { tag: target.ref.slice("refs/tags/".length) } : {}),
      // Names only, never values: the values live in the run's plan.
      input_names: Object.keys(parsed.strings),
    },
  };
  const hold = (release && !autoRelease?.runWaived) || needsApproval(decision.class);

  const scopeOnly = scopeOf(scope);
  // A release tag the poller would also run is ONE run per (tag, sha), whoever comes first (#1094):
  // ingest and dispatch share the `tag:<name>` marker. A live run already there is the answer; a
  // finished or skipped one leaves the dispatch free to run again under its own marker.
  const dedupeTag =
    isTag && req.workflow === cfg.workflow && matchesPatterns(cfg.tagRefs, target.ref);
  const tagMarker = dedupeTag
    ? {
        repo,
        workflowPath: cfg.workflow,
        event: `tag:${target.ref.slice("refs/tags/".length)}`,
        sha: target.sha,
      }
    : undefined;
  const liveTagRun = async (): Promise<Run | undefined> => {
    if (!tagMarker) return undefined;
    const hit = await pollMarkerRun(deps.db, scopeOnly, tagMarker);
    // infra_error is retryable but its attempt is over: it must not pin the tag forever.
    const dead =
      hit &&
      (TERMINAL_STATES.includes(hit.run.status as never) || hit.run.status === "infra_error");
    return hit && !dead ? hit.run : undefined;
  };
  // A key replayed onto a live tag run is recorded against it, so a same-key retry after that
  // run finishes still returns it instead of making a second run.
  const rememberKey = async (run: Run): Promise<void> => {
    if (!idemKey) return;
    await markPollSkipped(deps.db, scopeOnly, {
      repo,
      workflowPath: req.workflow,
      event: idempotencyEvent(idemKey),
      sha: IDEMPOTENCY_SHA,
      now,
      runId: run.id,
    });
  };
  const existing = await liveTagRun();
  if (existing) {
    await rememberKey(existing);
    return replayOf(existing);
  }
  // The marker is free (never written), or still points at a finished run or a sentinel: then it
  // is taken over atomically (#1106), so two keyless dispatches cannot both create a run.
  const markerRunId = tagMarker ? await pollMarkerRunId(deps.db, scopeOnly, tagMarker) : undefined;
  const sharesTagMarker = tagMarker !== undefined;
  if (hold) {
    if ((await countWaitingRuns(deps.db, scopeOnly, repo)) >= cfg.maxWaitingRuns) {
      throw new DispatchError("rate_limited", "too many runs are waiting for approval");
    }
  } else if (
    (await countPolledSince(deps.db, scopeOnly, repo, req.workflow, now - 3_600_000)) >=
    cfg.maxRunsPerHour
  ) {
    throw new DispatchError("rate_limited", "hourly run cap reached");
  }

  // A workflow picks its own concurrency group. Only a protected run uses it as written: any
  // other dispatch gets a group of its own ref, so it can never cancel or block the default branch.
  const group = wp.concurrency
    ? decision.class === "protected" && !hold
      ? wp.concurrency.group
      : `dispatch:${target.ref}:${wp.concurrency.group}`
    : undefined;
  const egress = needsApproval(decision.class)
    ? cfg.untrustedEgress
    : (cfg.egress ?? (await getProjectEgress(deps.db, scopeOnly)));
  const headCheckoutJobs = Object.entries(workflowHeadCheckouts(yaml))
    .filter(([, v]) => v.length > 0)
    .map(([k]) => k);
  const created = await createPolledRun(deps.db, scopeOnly, {
    repo,
    provider: deps.provider,
    now,
    jobs,
    hold,
    ...(autoRelease ? { autoRelease } : {}),
    readiness: workflowReadiness,
    // A dispatch is its own run (a unique marker), except a release tag shared with ingest.
    // A finished marker is reclaimed by compare-and-swap on the run it points at.
    seenEvent: sharesTagMarker && tagMarker ? tagMarker.event : `dispatch:${randomUUID()}`,
    ...(markerRunId !== undefined ? { reclaimMarker: { runId: markerRunId } } : {}),
    ...(idemKey ? { idempotencyKey: idemKey } : {}),
    cancelInProgress: wp.concurrency?.cancelInProgress ?? false,
    queueMax: group
      ? await effectiveConcurrencyQueueMax(undefined, deps.db, scopeOnly.orgId, scopeOnly.projectId)
      : 0,
    run: {
      workflowPath: req.workflow,
      event: "workflow_dispatch",
      ref: target.ref,
      sha: target.sha,
      workflowName: workflowName ?? wp.name ?? undefined,
      runName: wp.runName,
      actor: req.actor,
      headBranch: target.ref.replace(/^refs\/(heads|tags)\//, ""),
      plan: JSON.stringify({
        env: wp.env,
        github: githubContext(event, githubExtra),
        vars: cfg.vars ?? {},
        // The typed `inputs` context; `github.event.inputs` (strings) is in `github.event`.
        inputs: parsed.typed,
        ...(wp.splitNotices.length > 0 ? { splitNotices: wp.splitNotices } : {}),
        trust: decision.class,
        egress,
        ...(headCheckoutJobs.length > 0 ? { headCheckouts: headCheckoutJobs } : {}),
        ...(wp.concurrency ? { concurrency: wp.concurrency } : {}),
        // A non-primary workflow's checks are named under its own name (#549).
        ...(scopeName ? { checkScope: scopeName } : {}),
      }),
      ...(group ? { concurrencyGroup: group } : {}),
      trust: JSON.stringify(decision),
    },
  });
  if (!created) {
    // Lost a race: another call took the key or the tag marker between our read and our write.
    if (idemKey) {
      const prior = await findIdempotentRun(deps.db, scopeOnly, {
        repo,
        workflowPath: req.workflow,
        key: idemKey,
        now,
      });
      if (prior) return replayOf(prior);
    }
    const winner = await liveTagRun();
    if (winner) {
      await rememberKey(winner);
      return replayOf(winner);
    }
    throw new DispatchError("conflict", "the run could not be created");
  }
  // A tag dispatched by hand is the poller's tag too: mark (tag, sha) seen for the poller's own
  // workflow so it does not make a second run for it. Only for a listed release ref and only
  // for the workflow the poller would run; a moved tag is still caught by its `tag-moved` guard.
  if (tagMarker) {
    await markPollSkipped(deps.db, scopeOnly, {
      repo,
      workflowPath: cfg.workflow,
      event: tagMarker.event,
      sha: target.sha,
      now,
      runId: created.run.id,
    });
  }
  return {
    runId: created.run.id,
    sha: target.sha,
    ref: target.ref,
    trustClass: decision.class,
    held: hold,
    inputNames: Object.keys(parsed.strings),
    superseded: created.superseded.running,
    supersededRunIds: created.superseded.runIds,
  };
}
