import {
  githubContext,
  localActionDir,
  MAX_WORKFLOW_BYTES,
  matchesPatterns,
  planWorkflow,
  workflowHeadCheckouts,
  workflowTooLargeMessage,
  type Value,
  type WorkflowEvent,
  buildChangedFiles,
} from "@turntable/act-runner";
import { workflowReadiness } from "../scheduler/workflow-readiness";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import type { Db } from "../db";
import {
  appendAudit,
  cancelRunJobs,
  listActivePrRuns,
  listActivePushRuns,
  bindRepo,
  findRepoBindingByName,
  countPolledSince,
  countWaitingRuns,
  approvedPrWorkflowHashes,
  getProjectEgress,
  createPolledRun,
  lastPolledSha,
  scheduleMarks,
  clearPollMarker,
  markPollSkipped,
  pollMarkedAt,
  listPollMarkerShas,
  pollMarkerEvent,
  pollSeen,
  type Superseded,
  ensureLocalTenant,
  getOrgBySlug,
  getProjectBySlug,
  listRepos,
  type PolledJob,
  type Scope,
  validateJobGraph,
} from "../db/repos";
import { effectiveConcurrencyQueueMax } from "../ops/setting-guard";
import { repositoryObject } from "../run/repository-facts";
import { assertRepoRelative, MAX_REPO_FILE_BYTES } from "../run/safe-read";
import { checkScopeFor } from "../checks/mapping";
import {
  pushBranchConflict,
  pushBranchForbidden,
  pushBranchRef,
  type PollConfig,
  type PollRepoConfig,
} from "./config";
import { autoReleaseFor } from "./auto-release";
import { decideRun, type ForgePermission, needsApproval } from "../trust";
import {
  type GithubClient,
  type PullRequest,
  RateLimited,
  REF_NAME_RE,
  type TagRuleset,
} from "./github";
import { patternProtected, protectingRulesets, type TagProtection } from "./tag-protection";
import type { PollAuthMode } from "./status";
import { releaseLabelApprovals } from "./label-approval";
import type { PrNoticeWriter } from "./pr-notices";
import { dueSchedule, SCHEDULE_BASELINE_EVENT, scheduleEvent, workflowCrons } from "./schedule";
import {
  effectiveApproval,
  effectiveSchedulesOn,
  effectivePrApprovalLabel,
} from "../ops/setting-guard";

export type Candidate = {
  /** For a pull request: the base branch it targets. */
  baseRef?: string;
  /** The base branch commit at poll time, stored on the run for `github.event`. */
  baseSha?: string;
  event: "push" | "pull_request" | "merge_group" | "schedule";
  ref: string;
  sha: string;
  actor: string | null;
  message: string;
  headBranch: string;
  prNumber?: number;
  /** For a pull request: the PR object's facts for `github.event.pull_request` (data only). */
  pr?: PullRequest;
  /** The activity type of a draft transition seen at an already handled head (#633). */
  action?: "ready_for_review" | "converted_to_draft" | "labeled" | "unlabeled";
  /** For a `labeled` / `unlabeled` action: the key of the label set seen (one run per head and set). */
  labelKey?: string;
  /** Forge facts for the trust decision, re-fetched at ingest. */
  sameRepo?: boolean;
  permission?: ForgePermission | "unknown";
  allowlisted?: boolean;
  /** A merge group of an outside contribution admitted on a recorded approval (untrusted_pr, not held). */
  outsideQueue?: { by: string; headSha: string; prNumber: number; workflowHashes: string[] };
  forgeProtected?: boolean;
  /** The tag name, for a run made from a tag ref. */
  tag?: string;
  /** The branch name, for a push run made from a `pushBranches` branch. */
  pushBranch?: string;
  /** Whether a ruleset restricts creating this tag; a tag that is not protected waits for approval. */
  tagProtection?: TagProtection;
  /** The annotated tag's tagger name: display only (see `facts.taggerLabel`), never the actor. */
  taggerLabel?: string;
  /** For a schedule run: the cron entry that ticked, for `github.event.schedule`. */
  cron?: string;
  /** For a schedule run: the tick (epoch ms), part of the marker so a tick runs once. */
  tick?: number;
  /** A push's `before` and where it came from (see `resolveBefore`). */
  before?: string | undefined;
  beforeSource?: BeforeSource;
};

/** Most missed default-branch pushes one poll turns into runs when `everyPush` is on. */
const MAX_GAP_PUSHES = 5;

/** Where a push run's `before` came from, recorded in the run's trust facts. */
export type BeforeSource = "events" | "first_parent" | "last_polled" | "none";

/**
 * GitHub's `before` for a default-branch push to `sha`, as close as the API lets us get, in order:
 * (a) the events API's PushEvent for that head (GitHub's own value, but delayed and bounded);
 * (b) the commit's first parent when it has exactly one (right for a one-commit push, the squash
 *     merge case; a multi-commit fast-forward would have an older `before`);
 * (c) the last sha the poller handled for the repo, which spans every push it missed.
 * The source is recorded so a divergence from GitHub can be told apart.
 */
async function resolveBefore(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  events: () => Promise<{ ref: string; head: string; before: string }[]>,
  sha: string,
): Promise<{ before: string | undefined; source: BeforeSource }> {
  const ref = `refs/heads/${cfg.defaultBranch}`;
  const ev = (await events()).find((e) => e.ref === ref && e.head === sha.toLowerCase());
  if (ev) return { before: ev.before, source: "events" };
  const info = await deps.github.commitInfo(cfg.repo, sha);
  if (info.parents.length === 1) return { before: info.parents[0], source: "first_parent" };
  const last = await lastPolledSha(deps.db, scope, cfg.repo, cfg.workflow, "push");
  return last && last !== sha
    ? { before: last, source: "last_polled" }
    : { before: undefined, source: "none" };
}

export type GateVerdict = { ok: true } | { ok: false; reason: string };

const lower = (s: string | null | undefined): string => (s ?? "").toLowerCase();

/** Narrows open pull requests to `prNumbers` when the config lists them. */
const onlyListed = <T extends { number: number }>(
  cfg: Pick<PollRepoConfig, "prNumbers">,
  prs: T[],
): T[] =>
  cfg.prNumbers === undefined ? prs : prs.filter((p) => cfg.prNumbers!.includes(p.number));

const MARKER_PR_MODE = { event: "pr-mode-enabled", sha: "since" } as const;

/**
 * The open pull requests this poll may ingest. On the first poll with PR mode on (no persisted
 * `pr-mode-enabled` marker) every open PR's current head is recorded as seen (run id `baseline`),
 * the marker is set, and nothing is ingested, except PRs named in `prNumbers`, an explicit
 * operator choice. After that a (PR, head) pair runs only when it is not already seen, so a push
 * or a newly opened PR runs, and a comment or label (same head) does not. No time is used. The
 * marker survives restarts and is cleared while PR mode is off, so turning it on again takes a
 * new baseline.
 */
async function openPullsFor(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Scope,
  now: number,
): Promise<PullRequest[]> {
  const marker = { repo: cfg.repo, workflowPath: cfg.workflow, ...MARKER_PR_MODE };
  const all = await deps.github.openPulls(cfg.repo);
  if (!cfg.prBaseline || (await pollMarkedAt(deps.db, scope, marker)) !== undefined) {
    return onlyListed(cfg, all);
  }
  for (const pr of all) {
    if (cfg.prNumbers?.includes(pr.number)) continue;
    await markPollSkipped(deps.db, scope, {
      repo: cfg.repo,
      workflowPath: cfg.workflow,
      event: "pull_request",
      sha: pr.headSha,
      now,
      runId: "baseline",
    });
  }
  // Set last: a poll that fails part way takes the baseline again.
  await markPollSkipped(deps.db, scope, { ...marker, now });
  return cfg.prNumbers === undefined ? [] : onlyListed(cfg, all);
}

/**
 * The draft state a head was last ingested in, kept as a poll_seen marker so no table changes.
 * Flipping draft does not move the head sha, so the plain (event, sha) key alone would hide a
 * `ready_for_review` / `converted_to_draft` forever.
 */
const draftMarker = (cfg: PollRepoConfig, pr: PullRequest, draft: boolean) => ({
  repo: cfg.repo,
  workflowPath: cfg.workflow,
  event: `pr-draft:${draft}`,
  sha: pr.headSha,
});

type PrAction = "ready_for_review" | "converted_to_draft" | "labeled" | "unlabeled";

const LABELS_CURRENT = "pr-labels-current:";

/** The sorted, distinct label names of a PR, and the short key that names that set. */
function labelSet(pr: PullRequest): { names: string[]; key: string } {
  const names = [...new Set(pr.labels)].sort();
  const key = createHash("sha256").update(JSON.stringify(names)).digest("hex").slice(0, 16);
  return { names, key };
}

/**
 * A bounded form of a label set for the rolling marker: `poll_seen.event` is in a primary key, so
 * raw names could overflow a Postgres btree row. 8 hex chars per label, at most 150 labels.
 */
function labelHashes(names: string[]): string[] {
  return names
    .map((n) => createHash("sha256").update(n).digest("hex").slice(0, 8))
    .sort()
    .slice(0, 150);
}

/** Whether a workflow's text reads the PR's labels (the trigger then ignores `types` for a label change). */
const readsLabels = (yaml: string): boolean =>
  /github\.event\.(pull_request\.labels|label)\b/.test(yaml);

const labelKeyMarker = (cfg: PollRepoConfig, pr: PullRequest, key: string) => ({
  repo: cfg.repo,
  workflowPath: cfg.workflow,
  event: `pr-labels:${key}`,
  sha: pr.headSha,
});

/**
 * Records the label set a PR head was last judged with: a permanent per-set marker (so toggling
 * back to a set that already ran does not run it again) and one rolling marker holding the set
 * itself (so the next change can be told `labeled` from `unlabeled`). Allowlist mode only.
 */
async function markLabelState(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Scope,
  pr: PullRequest,
  now: number,
): Promise<void> {
  if (cfg.prMode !== "allowlist") return;
  const { names, key } = labelSet(pr);
  await markPollSkipped(deps.db, scope, { ...labelKeyMarker(cfg, pr, key), now });
  const cur = {
    repo: cfg.repo,
    workflowPath: cfg.workflow,
    sha: pr.headSha,
  };
  const old = await pollMarkerEvent(deps.db, scope, { ...cur, prefix: LABELS_CURRENT });
  const event = `${LABELS_CURRENT}${labelHashes(names).join(",")}`;
  if (old === event) return;
  if (old !== undefined) await clearPollMarker(deps.db, scope, { ...cur, event: old });
  await markPollSkipped(deps.db, scope, { ...cur, event, now });
}

/**
 * Whether the poller is done with this PR head. A head already handled is seen, except when its
 * draft flag is now the opposite of the state it was ingested in (a ready_for_review or
 * converted_to_draft), or, in allowlist mode, its label set is one not yet judged at this head (a
 * labeled or unlabeled, #838). Each runs once per head (and label set); the workflow's `types`
 * decide, at plan time.
 */
async function prHandled(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Scope,
  pr: PullRequest,
  now: number,
): Promise<{ seen: boolean; action?: PrAction; labelKey?: string }> {
  const plain = {
    repo: cfg.repo,
    workflowPath: cfg.workflow,
    event: "pull_request",
    sha: pr.headSha,
  };
  if (!(await pollSeen(deps.db, scope, plain))) return { seen: false };
  const draft = pr.draft === true;
  if (
    (await pollSeen(deps.db, scope, draftMarker(cfg, pr, !draft))) &&
    !(await pollSeen(deps.db, scope, draftMarker(cfg, pr, draft)))
  ) {
    const action = draft ? "converted_to_draft" : "ready_for_review";
    if (!(await pollSeen(deps.db, scope, { ...plain, event: `pull_request:${action}` }))) {
      return { seen: false, action };
    }
  }
  if (cfg.prMode !== "allowlist") return { seen: true };
  const { names, key } = labelSet(pr);
  if (await pollSeen(deps.db, scope, labelKeyMarker(cfg, pr, key))) {
    // Keep the rolling baseline on the set now shown, so the next change is diffed against it.
    await markLabelState(deps, cfg, scope, pr, now);
    return { seen: true };
  }
  const prev = await pollMarkerEvent(deps.db, scope, {
    repo: cfg.repo,
    workflowPath: cfg.workflow,
    sha: pr.headSha,
    prefix: LABELS_CURRENT,
  });
  if (prev === undefined) {
    // A head handled before labels were tracked: take its labels as the baseline, no run.
    await markLabelState(deps, cfg, scope, pr, now);
    return { seen: true };
  }
  const before = prev.slice(LABELS_CURRENT.length).split(",");
  const action = labelHashes(names).some((h) => !before.includes(h)) ? "labeled" : "unlabeled";
  return { seen: false, action, labelKey: key };
}

const allowed = (cfg: Pick<PollRepoConfig, "authors">, login: string | null): boolean =>
  login !== null && cfg.authors.some((a) => lower(a) === lower(login));

/**
 * First half of the pull request gate, from the PR list alone: the head repo must BE the
 * configured repo (never a fork, never a deleted fork), the base must be it too, and whoever
 * opened the PR must be on the allowlist. Facts come from the API response, never from PR text.
 * A bot is allowed only if its exact login is listed.
 */
export function gatePullRequestOpener(
  cfg: Pick<PollRepoConfig, "repo" | "prMode" | "authors">,
  pr: { headRepo: string | null; baseRepo: string; author: string | null },
): GateVerdict {
  if (cfg.prMode !== "allowlist") return { ok: false, reason: "pull requests are off" };
  const repo = lower(cfg.repo);
  if (lower(pr.baseRepo) !== repo)
    return { ok: false, reason: "base repo is not the configured repo" };
  if (pr.headRepo === null) return { ok: false, reason: "head repo is gone (deleted fork)" };
  if (lower(pr.headRepo) !== repo) return { ok: false, reason: "head repo is a fork" };
  if (pr.author === null) return { ok: false, reason: "no author login" };
  if (!allowed(cfg, pr.author)) return { ok: false, reason: "author is not on the allowlist" };
  return { ok: true };
}

/**
 * Second half: whoever AUTHORED the head commit must also be on the allowlist. The opener can be
 * trusted while the commit that would run was written by someone else (someone pushed to the
 * branch, or the PR was opened by a maintainer for another's work). GitHub linking no account
 * to the commit (null) is refused: we cannot say who wrote the code we would run.
 *
 * This is defense in depth, NOT identity. A commit's author is whatever name and email the
 * committer put in it, and GitHub links an account by matching that email, so anyone who can
 * push can write a commit "authored by" an allowlisted user. The real anchors of the gate are:
 * (a) the head repo is the configured repo, because pushing a branch there needs write access;
 * and (b) the PR opener, an authenticated GitHub identity. Hosted mode will need verified
 * (signed) commits or per-sha approval; tracked on #17. The check stays because it is cheap and
 * catches honest mistakes, such as a maintainer opening a PR for someone else's branch.
 */
export function gateHeadCommit(
  cfg: Pick<PollRepoConfig, "authors">,
  headAuthor: string | null,
): GateVerdict {
  if (headAuthor === null) return { ok: false, reason: "head commit has no linked GitHub account" };
  if (!allowed(cfg, headAuthor))
    return { ok: false, reason: "head commit author is not on the allowlist" };
  return { ok: true };
}

/** The whole gate, given the head commit's author. */
export function gatePullRequest(
  cfg: Pick<PollRepoConfig, "repo" | "prMode" | "authors">,
  pr: {
    headRepo: string | null;
    baseRepo: string;
    author: string | null;
    headAuthor: string | null;
  },
): GateVerdict {
  const opener = gatePullRequestOpener(cfg, pr);
  return opener.ok ? gateHeadCommit(cfg, pr.headAuthor) : opener;
}

/** Job keys, display name and `needs` of a workflow, or undefined when it does not parse. */
export function describeWorkflow(
  yaml: string,
): { name: string | null; jobs: PolledJob[] } | undefined {
  let doc: unknown;
  try {
    doc = parse(yaml, { merge: true });
  } catch {
    return undefined;
  }
  if (doc === null || typeof doc !== "object") return undefined;
  const root = doc as { name?: unknown; jobs?: unknown };
  if (root.jobs === null || typeof root.jobs !== "object") return undefined;
  const jobs: PolledJob[] = Object.entries(root.jobs as Record<string, unknown>).map(
    ([key, def]) => {
      const j = (def ?? {}) as { name?: unknown; needs?: unknown };
      const needs =
        typeof j.needs === "string"
          ? [j.needs]
          : Array.isArray(j.needs)
            ? j.needs.filter((n): n is string => typeof n === "string")
            : [];
      return { key, name: typeof j.name === "string" ? j.name : key, needs };
    },
  );
  return { name: typeof root.name === "string" ? root.name : null, jobs };
}

export type IngestDeps = {
  db: Db;
  github: GithubClient;
  provider: string;
  now?: () => number;
  log?: (message: string) => void;
  /**
   * Head shas skipped because the repo's waiting cap was full, kept by the long-lived poller so a
   * full queue is not re-examined (and re-reported) every poll. Cleared once room opens up.
   */
  overCap?: Set<string>;
  /** Tag facts kept between polls by the long-lived poller. A poll with none keeps its own. */
  tagCaches?: TagCaches;
  /** Protected-branch verdicts (key: repo, branch, sha; value: expiry ms) kept between polls. */
  protectedVerdicts?: Map<string, number>;
  /**
   * Called with the running attempts a poll cancelled when the poll then throws (a rate limit), so
   * their sandboxes are still destroyed. A normal return carries them in `result.superseded`.
   */
  onSuperseded?: (running: Superseded["running"]) => void;
  /**
   * How the poll's client authenticates. An `anonymous` poll (60 requests per hour) skips the
   * closed-PR check, whose per-PR reads would starve ingest. Left unset by direct callers.
   */
  authMode?: PollAuthMode;
  /**
   * The App's `issues: write` access to remove a stale approval label and comment once. Minted
   * only when a label turns out stale; unset means no removal or comment (the run still waits).
   */
  notices?: () => Promise<PrNoticeWriter | undefined>;
  /**
   * Called when a bound workflow's event matched but its `paths`/`paths-ignore` filter excluded
   * the change (#729), so the reporter can post `skipped` checks. An error is logged, never
   * thrown into ingest.
   */
  onPathFiltered?: (info: PathFilteredWorkflow) => Promise<void>;
  /**
   * A candidate on a sha that already carries a posted skip ended without a check of its own (held,
   * capped, refused or not triggered): replace the skip with a pending check so it cannot satisfy
   * a required check. Failures are logged, never thrown into ingest.
   */
  onPathFilterRevoke?: (info: PathFilteredWorkflow) => Promise<void>;
  /**
   * A merge queue branch was refused: post a failing check on the group sha naming the reason, so
   * the queue fails fast instead of timing out. Once per (sha, reason). An error is logged only.
   */
  onQueueRefused?: (info: QueueRefusal) => Promise<QueueRefusalOutcome>;
};

/** `unavailable`: checks are off or the repo has no binding, so it can be reported later. */
export type QueueRefusalOutcome = "posted" | "exists" | "unavailable";

export type QueueRefusal = {
  scope: Required<Scope>;
  repo: string;
  sha: string;
  /** Poller-built text (it may carry a PR number and a short sha, never PR text). */
  reason: string;
};

/**
 * Poll marker written before a path-filter skip is posted (a marker with no skip is harmless), and
 * the one that says its revoke is still due. Both are constant so the primary key stays small.
 */
const SKIP_POSTED = "pathskip:";
const REVOKE_DUE = "pathrevoke:";

export type PathFilteredWorkflow = {
  scope: Required<Scope>;
  repo: string;
  sha: string;
  /** The workflow's check scope (non-primary workflows), as for its runs. */
  checkScope: string | undefined;
  /** The filter that excluded the change, for the check summary. */
  reason: string;
  jobs: { name: string; matrix: string | null }[];
};

export async function targetScope(db: Db, cfg: PollRepoConfig): Promise<Required<Scope>> {
  if (cfg.org === "local" && cfg.project === "local") return ensureLocalTenant(db);
  const org = await getOrgBySlug(db, cfg.org);
  if (!org) throw new Error(`poll config: no org ${cfg.org}`);
  const project = await getProjectBySlug(db, { orgId: org.id }, cfg.project);
  if (!project) throw new Error(`poll config: no project ${cfg.project} in org ${cfg.org}`);
  return { orgId: org.id, projectId: project.id };
}

/** What a poll found and what it did. */
export type IngestResult = {
  created: string[];
  refused: { what: string; reason: string }[];
  /** Attempts of older runs that a cancel-in-progress run took over while running. */
  superseded: Superseded["running"];
  /** Set when the repo was not polled because another project holds its binding. */
  skipped?: string;
  /** Runs released by an approval label this poll. */
  released?: string[];
};

/**
 * The `github.event` payload: what `if:` expressions see at plan time, and what act is given for
 * the job. Forge facts only, each fetched at poll time.
 */
function eventPayload(c: Candidate, repo: string, repository: Value, before?: string): Value {
  if (c.event === "pull_request") {
    const pr = c.pr;
    const headRepo = pr ? pr.headRepo : repo;
    const fork =
      pr?.headFork ?? (headRepo !== null && headRepo.toLowerCase() !== repo.toLowerCase());
    return {
      ...(c.action ? { action: c.action } : {}),
      ...(c.prNumber === undefined ? {} : { number: c.prNumber }),
      pull_request: {
        ...(c.prNumber === undefined ? {} : { number: c.prNumber }),
        base: { ref: c.baseRef ?? "", ...(c.baseSha ? { sha: c.baseSha } : {}), repo: repository },
        head: {
          ref: c.headBranch,
          sha: c.sha,
          ...(headRepo === null ? {} : { repo: { full_name: headRepo, fork } }),
        },
        draft: pr?.draft === true,
        ...(pr
          ? {
              title: pr.title,
              body: pr.body,
              labels: pr.labels.map((name) => ({ name })),
              ...(pr.author === null
                ? {}
                : {
                    user: { login: pr.author, ...(pr.authorType ? { type: pr.authorType } : {}) },
                  }),
            }
          : {}),
      },
      ...(pr?.author
        ? { sender: { login: pr.author, ...(pr.authorType ? { type: pr.authorType } : {}) } }
        : {}),
      repository,
    };
  }
  if (c.event === "schedule") return { schedule: c.cron ?? "", repository };
  if (c.event === "merge_group") {
    return {
      action: "checks_requested",
      merge_group: {
        head_sha: c.sha,
        head_ref: c.ref,
        base_ref: `refs/heads/${c.baseRef ?? ""}`,
        base_sha: c.baseSha ?? "",
        head_commit: { id: c.sha, message: c.message },
      },
      repository,
    };
  }
  return {
    ref: c.ref,
    ...(before ? { before } : {}),
    after: c.sha,
    repository,
  };
}

/** Parsed crons per (repo, workflow, sha), least recently used evicted first; one cache per database handle. */
const cronCaches = new WeakMap<object, Map<string, string[]>>();
const CRON_CACHE_MAX = 512;
let cronCacheMax = CRON_CACHE_MAX;

/** Test seam: the cache size, so a test needs no 512 workflows. Returns the previous size. */
export function setScheduleCronCacheMax(n: number): number {
  const old = cronCacheMax;
  cronCacheMax = n;
  return old;
}

/** Test seam: forget the cached cron lists of one database handle. */
export function resetScheduleCronCache(db: object): void {
  cronCaches.delete(db);
}

/**
 * Adds the default branch tip as a `schedule` candidate when the workflow's cron has a tick due
 * (see schedule.ts). Nothing when the project turned schedules off. Best effort: a failed read of
 * the workflow only skips the schedule, never the push candidate.
 */
async function scheduleCandidate(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  head: { sha: string; author: string | null; message: string },
  forgeProtected: boolean | undefined,
  now: number,
  candidates: Candidate[],
  readWorkflow: (sha: string) => Promise<string | undefined>,
): Promise<void> {
  const log = deps.log ?? (() => {});
  // The file at a sha never changes, so its crons are read once per (repo, workflow, sha). A
  // steady-state poll with an unchanged head makes no contents request.
  let cronCache = cronCaches.get(deps.db);
  if (!cronCache) cronCaches.set(deps.db, (cronCache = new Map()));
  const key = `${cfg.repo}\0${cfg.workflow}\0${head.sha}`;
  let crons = cronCache.get(key);
  if (crons !== undefined) {
    // Refresh on a hit: the Map keeps insertion order, so re-insert to make it the newest.
    cronCache.delete(key);
    cronCache.set(key, crons);
  } else {
    let yaml: string | undefined;
    try {
      yaml = await readWorkflow(head.sha);
    } catch (err) {
      log(
        `poll ${cfg.repo}: could not read ${cfg.workflow} for schedules: ${(err as Error).message}`,
      );
      return;
    }
    // A cheap text test first: most workflows have no schedule.
    crons =
      yaml === undefined || !/\bschedule\b/.test(yaml)
        ? []
        : workflowCrons(yaml, (cron, why) =>
            log(`poll ${cfg.repo}: ignoring cron "${cron}" in ${cfg.workflow}: ${why}`),
          );
    if (cronCache.size >= cronCacheMax) cronCache.delete(cronCache.keys().next().value as string);
    cronCache.set(key, crons);
  }
  if (crons.length === 0) return;
  if (!(await effectiveSchedulesOn(undefined, deps.db, scope.orgId, scope.projectId))) return;
  const marks = await scheduleMarks(deps.db, scope, cfg.repo, cfg.workflow, now);
  if (marks.tick === undefined && marks.baseline === undefined) {
    // First sight: fire nothing, remember now, so the next tick after it fires at any interval.
    await markPollSkipped(deps.db, scope, {
      repo: cfg.repo,
      workflowPath: cfg.workflow,
      event: SCHEDULE_BASELINE_EVENT,
      sha: "baseline",
      runId: "baseline",
      now,
    });
    return;
  }
  const due = dueSchedule(crons, now, marks);
  if (!due) return;
  candidates.push({
    event: "schedule",
    ref: `refs/heads/${cfg.defaultBranch}`,
    sha: head.sha,
    actor: head.author,
    message: head.message,
    headBranch: cfg.defaultBranch,
    sameRepo: true,
    cron: due.cron,
    tick: due.tick,
    ...(forgeProtected === undefined ? {} : { forgeProtected }),
  });
}

/** Most local action directories read while planning one workflow. */
const MAX_LOCAL_ACTIONS = 20;
const MAX_LOCAL_ACTION_DEPTH = 5;

/** `uses: ./dir` references in a workflow or composite action document. */
function localUses(text: string): string[] {
  let doc: unknown;
  try {
    doc = parse(text, { merge: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (k === "uses" && typeof v === "string" && (v.startsWith("./") || v.startsWith("../"))) {
          out.push(v.trim());
        } else walk(v);
      }
    }
  };
  walk(doc);
  return out;
}

/**
 * Fetches the local composite actions a workflow uses (`uses: ./dir`, and the ones those use,
 * to a bounded depth and count) through the read-only GitHub client, so the planner can see
 * a docker step hidden inside one. Paths go through the same repo-relative check as host
 * reads: anything absolute or climbing out is never requested (the planner marks that job
 * unsupported). Files over the safe reader's size cap are ignored.
 */
export async function fetchLocalActions(
  github: GithubClient,
  repo: string,
  sha: string,
  workflowYaml: string,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const seen = new Set<string>();
  let level = localUses(workflowYaml);
  for (let depth = 0; depth < MAX_LOCAL_ACTION_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const uses of level) {
      const dir = localActionDir(uses);
      if (dir === undefined || seen.has(dir) || seen.size >= MAX_LOCAL_ACTIONS) continue;
      seen.add(dir);
      for (const name of ["action.yml", "action.yaml"]) {
        const path = dir === "" ? name : `${dir}/${name}`;
        assertRepoRelative(path);
        const text = await github.fileAt(repo, path, sha);
        if (text === undefined) continue;
        if (text.length <= MAX_REPO_FILE_BYTES) {
          files.set(path, text);
          next.push(...localUses(text));
        }
        break;
      }
    }
    level = next;
  }
  return files;
}

/** True when the workflow has a path filter, so changed files are worth an API call. */
const hasPathFilter = (yaml: string): boolean => /^\s*paths(-ignore)?\s*:/m.test(yaml);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Merge queue candidates. A queue branch is only a name anyone with write access can create, so
 * a run is made for one only when all of this holds, each fact fetched now: the name is
 * `gh-readonly-queue/<default branch>/pr-<n>-<base sha>`; the branch tip's commit is signed and
 * verified by GitHub and committed by GitHub's own address; PR n is open and either (a) in this
 * repo (base and head) and opened by a listed author, or (b) an outside contribution (a fork or
 * an author off the list) for which Turntable holds a recorded approval of a run of that PR at its
 * current head sha with the same workflow. Enqueuing is itself a maintainer act (it needs write
 * access). The class for (a) is decided by the trust module as for any merge_group (trusted_pr:
 * no secrets, no write token). For (b) it is `untrusted_pr`, because the group tree holds the
 * outside author's code: no secrets, no token, untrusted isolation and egress. That run is not
 * held again, since the approval already covers this head. Every refusal is reported through
 * `onQueueRefused` so the queue fails fast instead of timing out.
 */
async function queueCandidates(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  out: Candidate[],
  result: IngestResult,
): Promise<void> {
  const repo = cfg.repo;
  const re = new RegExp(
    `^refs/heads/gh-readonly-queue/${escapeRe(cfg.defaultBranch)}/pr-(\\d{1,9})-([0-9a-f]{40,64})$`,
  );
  // All branches feed the ahead-of-me lookup; only the first 20 are made into runs.
  const allBranches = await deps.github.queueBranches(repo, cfg.defaultBranch);
  const branches = allBranches.slice(0, 20);
  let pulls: Awaited<ReturnType<GithubClient["openPulls"]>> | undefined;
  // One commit cache and one call budget for every walk of this poll, so look-alike branches
  // cannot multiply the forge calls (the walks of groups on the same history share fetches).
  const walk: QueueWalk = { cache: new Map(), calls: 0 };
  for (const b of branches) {
    const m = re.exec(b.ref);
    if (!m) continue;
    const what = `merge_group ${b.sha.slice(0, 7)}`;
    if (
      await pollSeen(deps.db, scope, {
        repo,
        workflowPath: cfg.workflow,
        event: "merge_group",
        sha: b.sha,
      })
    ) {
      continue;
    }
    const refuse = async (reason: string): Promise<void> => {
      result.refused.push({ what, reason });
      await reportQueueRefusal(deps, cfg, scope, b.sha, reason);
    };
    // Verified first, so a refusal check is never posted for a commit GitHub did not make.
    const commit = await deps.github.queueCommit(repo, b.sha);
    if (!commit.verified || lower(commit.committerEmail) !== "noreply@github.com") {
      result.refused.push({ what, reason: "queue commit is not a verified GitHub commit" });
      continue;
    }
    const number = Number(m[1]);
    pulls ??= await deps.github.openPulls(repo);
    const pr = pulls.find((p) => p.number === number);
    if (!pr) {
      await refuse(`pr #${number} is not open`);
      continue;
    }
    const opener = gatePullRequestOpener({ ...cfg, prMode: "allowlist" }, pr);
    let outside: Candidate["outsideQueue"];
    if (!opener.ok) {
      // An outside contribution: only with an approval at the head as it is now. A different base
      // repo is never admitted.
      const hashes =
        lower(pr.baseRepo) === lower(repo)
          ? await approvedPrWorkflowHashes(deps.db, scope, {
              repo,
              prNumber: number,
              sha: pr.headSha,
              workflowPath: cfg.workflow,
            })
          : [];
      if (hashes.length === 0) {
        await refuse(
          `pr #${number}: ${opener.reason}, and no recorded approval of its current head ${pr.headSha.slice(0, 7)}`,
        );
        continue;
      }
      outside = {
        by: "recorded approval",
        headSha: pr.headSha,
        prNumber: number,
        workflowHashes: hashes,
      };
    } else {
      // GitHub builds each group on the entries queued ahead of it, so this group's tree holds
      // their code. It keeps the trusted class only when every entry ahead is itself a
      // same-repo PR by a listed author; otherwise it fails fast instead of running outside code
      // with trusted secrets, isolation and cache access.
      const bad = await queueEntriesAhead(
        deps,
        repo,
        m[2] as string,
        commit.parents[0],
        allBranches,
        re,
        pulls,
        cfg,
        walk,
      );
      if (bad === QUEUE_WALK_DEFERRED) {
        // Not a verdict: left unseen and unreported, so a later poll walks it with a fresh budget.
        (deps.log ?? (() => {}))(`poll ${repo}: queue walk budget used up, ${what} waits`);
        continue;
      }
      if (bad) {
        await refuse(bad);
        continue;
      }
    }
    out.push({
      event: "merge_group",
      ref: b.ref,
      sha: b.sha,
      actor: pr.author,
      message: commit.message,
      headBranch: b.ref.slice("refs/heads/".length),
      baseRef: cfg.defaultBranch,
      baseSha: m[2] as string,
      sameRepo: outside === undefined,
      allowlisted: outside === undefined,
      ...(outside ? { outsideQueue: outside } : {}),
    });
  }
}

/**
 * Why a group built on other queue entries cannot keep the trusted class, or undefined when it
 * may. Walks the first-parent chain through other queue branches (at most 20 deep): each must be
 * a same-repo PR open and opened by a listed author. A group not built on another entry must have
 * the base sha its branch name claims.
 */
async function queueEntriesAhead(
  deps: IngestDeps,
  repo: string,
  nameBase: string,
  firstParent: string | undefined,
  branches: { ref: string; sha: string }[],
  re: RegExp,
  pulls: Awaited<ReturnType<GithubClient["openPulls"]>>,
  cfg: PollRepoConfig,
  walk: QueueWalk,
): Promise<string | undefined> {
  if (!firstParent) return "queue commit has no parent";
  const fetchCommit = async (sha: string): Promise<QueueCommit | undefined> => {
    let c = walk.cache.get(sha);
    if (!c) {
      if (walk.calls >= MAX_QUEUE_WALK_CALLS_PER_POLL) return undefined;
      walk.calls++;
      c = await deps.github.queueCommit(repo, sha);
      walk.cache.set(sha, c);
    }
    return c;
  };
  const bySha = new Map(branches.map((x) => [x.sha.toLowerCase(), x.ref]));
  // Shas that end the walk: the base in this group's name, plus the base in the name of each
  // entry passed on the way (a stacked group is built on the entry ahead of it).
  const bases = new Set([nameBase.toLowerCase()]);
  let cur = firstParent.toLowerCase();
  let ahead = 0;
  // The budget is per run of commits between entries (reset at each entry; at most 20 entries).
  let steps = 0;
  while (steps++ < MAX_QUEUE_WALK) {
    const ref = bySha.get(cur);
    if (!ref && bases.has(cur)) return undefined;
    if (ref) {
      if (++ahead > 20) return "too many queue entries ahead";
      const n = re.exec(ref);
      const other = n ? pulls.find((p) => p.number === Number(n[1])) : undefined;
      if (
        !n ||
        !other ||
        lower(other.baseRepo) !== lower(repo) ||
        !gatePullRequestOpener({ ...cfg, prMode: "allowlist" }, other).ok
      ) {
        return "an outside or unknown entry is queued ahead of this one, so the group holds code that was not approved to run as trusted";
      }
      bases.add((n[2] as string).toLowerCase());
      steps = 1;
    }
    // A queue tip's own commits, or the rebased commits of this PR (rebase merge method), sit
    // between tips: each must be a GitHub-made commit, and the walk must end at a known base.
    const c = await fetchCommit(cur);
    if (!c) return QUEUE_WALK_DEFERRED;
    if (!c.verified || lower(c.committerEmail) !== "noreply@github.com" || !c.parents[0]) {
      return ref
        ? "an entry queued ahead is not a verified GitHub commit"
        : "queue commit is not built on the base sha in its branch name";
    }
    cur = c.parents[0].toLowerCase();
  }
  return "queue commit is not built on the base sha in its branch name";
}

/**
 * Most commits `queueEntriesAhead` walks along first parents between two entries (a rebase-method
 * group holds one commit per PR commit, and GitHub caps a PR at 250).
 */
const MAX_QUEUE_WALK = 250;
/** Most commit fetches all queue walks of one poll make together (shared by every group). */
const MAX_QUEUE_WALK_CALLS_PER_POLL = 500;
/** Returned by `queueEntriesAhead` when the poll's budget ran out before a verdict. */
const QUEUE_WALK_DEFERRED = "\u0000deferred";
type QueueCommit = Awaited<ReturnType<GithubClient["queueCommit"]>>;
interface QueueWalk {
  cache: Map<string, QueueCommit>;
  calls: number;
}

/** Marker for a refusal already reported, so a poll does not post the same check again. */
const QUEUE_REFUSAL = "queue-refused:";

async function reportQueueRefusal(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  sha: string,
  reason: string,
): Promise<void> {
  if (!deps.onQueueRefused) return;
  const key = {
    repo: cfg.repo,
    workflowPath: cfg.workflow,
    event: `${QUEUE_REFUSAL}${createHash("sha256").update(reason).digest("hex").slice(0, 16)}`,
    sha,
  };
  try {
    if (await pollSeen(deps.db, scope, key)) return;
    const outcome = await deps.onQueueRefused({ scope, repo: cfg.repo, sha, reason });
    // Nothing was posted: leave it unmarked so a later poll reports it once checks are on.
    if (outcome === "unavailable") return;
    await markPollSkipped(deps.db, scope, { ...key, now: (deps.now ?? Date.now)() });
  } catch (err) {
    (deps.log ?? (() => {}))(`poll ${cfg.repo}: could not report a queue refusal: ${String(err)}`);
  }
}

/** Most UNSEEN branch heads one poll turns into candidates for `pushBranches`. Seen ones are free. */
const MAX_UNSEEN_PUSH_BRANCHES_PER_POLL = 20;
/** Most forge calls (branchProtected, commitInfo) one poll spends on `pushBranches` heads. */
const MAX_PUSH_BRANCH_REQUESTS_PER_POLL = 40;
/** How long a protected verdict for one (branch, sha) is trusted. */
const PROTECTED_VERDICT_TTL_MS = 300_000;

/**
 * The live branches `pushBranches` covers: each glob's literal prefix is listed (matching refs),
 * then filtered by the glob and by the forbidden refs again, so a name can never reach a
 * protected or release ref even if the config check were bypassed. Each branch once, in the
 * listing's (alphabetical) order. The listing is not capped here: the cap counts only unseen heads
 * (see `pushBranchCandidates`), so stale seen branches never crowd out a new one.
 */
async function pushBranchHeads(
  deps: IngestDeps,
  cfg: PollRepoConfig,
): Promise<{ ref: string; sha: string }[]> {
  const forbidden = pushBranchForbidden(cfg);
  const found = new Map<string, string>();
  for (const glob of cfg.pushBranches) {
    if (pushBranchConflict(glob, cfg)) continue;
    const cut = glob.search(/\*/);
    const prefix = cut < 0 ? glob : glob.slice(0, cut);
    for (const b of await deps.github.branchRefs(cfg.repo, prefix)) {
      if (!matchesPatterns([pushBranchRef(glob)], b.ref)) continue;
      if (matchesPatterns(forbidden, b.ref)) continue;
      found.set(b.ref, b.sha);
    }
  }
  return [...found].map(([ref, sha]) => ({ ref, sha }));
}

/**
 * Push candidates for `pushBranches`, for an external merge queue that builds branches such as
 * `<tool>/queue/<n>`. Each poll lists the matching branch heads and makes a `push` run for each
 * head not seen (keyed by branch and sha). Anyone with write access can create such a branch, which
 * is why the class is `trusted_pr` (no secrets, no write token); a branch the forge reports as
 * protected is refused. The workflow's own `on.push.branches` still applies at planning.
 */
async function pushBranchCandidates(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  out: Candidate[],
  result: IngestResult,
  heads: { ref: string; sha: string }[],
): Promise<void> {
  const repo = cfg.repo;
  let unseen = 0;
  let added = 0;
  let requests = 0;
  const verdicts = (deps.protectedVerdicts ??= new Map());
  const nowMs = (deps.now ?? Date.now)();
  for (const [k, expires] of verdicts) if (expires <= nowMs) verdicts.delete(k);
  // At least one poll interval, or a long interval re-asks about every protected branch each poll.
  const verdictTtlMs = Math.max(PROTECTED_VERDICT_TTL_MS, cfg.intervalSeconds * 1000);
  for (const b of heads) {
    const name = b.ref.slice("refs/heads/".length);
    const seen = {
      repo,
      workflowPath: cfg.workflow,
      event: `branch:${name}`,
      sha: b.sha,
    };
    const what = `push ${b.sha.slice(0, 7)} ${name}`;
    // Before the cap: a name this poller never looks up is never marked seen, so counting it would
    // let a few such branches use the whole cap on every poll and starve real ones.
    if (!REF_NAME_RE.test(name)) {
      result.refused.push({
        what,
        reason: "branch name has characters this poller does not look up",
      });
      continue;
    }
    if (await pollSeen(deps.db, scope, seen)) continue;
    if (unseen >= MAX_UNSEEN_PUSH_BRANCHES_PER_POLL) break;
    // The hourly cap first, so a capped poll makes no forge calls for the heads it cannot run.
    const used = await countPolledSince(
      deps.db,
      scope,
      repo,
      cfg.workflow,
      (deps.now ?? Date.now)() - 3_600_000,
    );
    // Only the heads this function added count: `out` also holds candidates (the default branch
    // head, pull requests) that may never be created. The main loop enforces the real cap.
    if (used + added >= cfg.maxRunsPerHour) {
      result.refused.push({ what, reason: "hourly run cap reached" });
      break;
    }
    // A protected verdict is kept per (branch, sha) so it is not asked again every poll.
    const vkey = `${repo}\0${name}\0${b.sha}`;
    const kept = verdicts.get(vkey);
    if (kept !== undefined && kept > nowMs) {
      result.refused.push({ what, reason: "the forge reports this branch as protected" });
      continue;
    }
    if (requests + 2 > MAX_PUSH_BRANCH_REQUESTS_PER_POLL) {
      result.refused.push({ what, reason: "forge call budget used up; deferred to the next poll" });
      break;
    }
    requests += 1;
    if ((await deps.github.branchProtected(repo, name)) === true) {
      verdicts.set(vkey, nowMs + verdictTtlMs);
      result.refused.push({ what, reason: "the forge reports this branch as protected" });
      continue;
    }
    // Only a branch that can become a run uses an unseen slot; a protected one never does.
    unseen += 1;
    requests += 1;
    added += 1;
    const info = await deps.github.commitInfo(repo, b.sha);
    out.push({
      event: "push",
      ref: b.ref,
      sha: b.sha,
      actor: info.author,
      message: info.message,
      headBranch: name,
      pushBranch: name,
      sameRepo: true,
    });
  }
}

/**
 * Cancels the active runs of `pushBranches` branches that no longer exist. A branch is judged
 * gone only when its own ref lookup says so, never by missing from a listing. A name the lookup
 * refuses to ask about (see `REF_NAME_RE`) is unknown, never gone. Attempts that were running are
 * added to `result.superseded` so the sandbox is destroyed. Audited.
 */
async function cancelDeletedBranchRuns(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  live: { ref: string }[],
  result: IngestResult,
): Promise<void> {
  const liveRefs = new Set(live.map((b) => b.ref));
  const forbidden = pushBranchForbidden(cfg);
  const globs = cfg.pushBranches.map(pushBranchRef);
  for (const { ref, runIds } of (await listActivePushRuns(deps.db, scope, cfg.repo)).slice(0, 20)) {
    if (liveRefs.has(ref) || !matchesPatterns(globs, ref) || matchesPatterns(forbidden, ref))
      continue;
    const name = ref.slice("refs/heads/".length);
    if (!REF_NAME_RE.test(name)) {
      result.refused.push({
        what: `cancel ${name}`,
        reason: "branch name has characters this poller does not look up; not cancelled",
      });
      continue;
    }
    if ((await deps.github.refObject(cfg.repo, "heads", name)) !== undefined) continue;
    for (const runId of runIds) {
      const res = await cancelRunJobs(deps.db, scope, runId, {
        errorClass: "branch deleted",
      });
      if (!res) continue;
      result.superseded.push(...res.running);
      await appendAudit(deps.db, scope, {
        principalKind: "system",
        principalId: "poller",
        op: "cancel",
        effect: "destructive",
        outcome: "ok",
        input: { run_id: runId, reason: "branch deleted", repo: cfg.repo, ref },
      }).catch(() => {});
    }
  }
}

/** Most UNSEEN tags one poll turns into candidates. Seen ones cost nothing and are not counted. */
const MAX_UNSEEN_TAGS_PER_POLL = 10;
const MAX_TAG_REFUSALS_PER_POLL = 100;
/** Most forge requests (tag objects, history pages, rulesets) one poll spends on tags. */
const MAX_TAG_REQUESTS_PER_POLL = 100;
/** How far down the default branch's first-parent history a tagged commit may be. */
const FIRST_PARENT_DEPTH = 1000;
/** How long a repo's rulesets are believed. */
const RULESET_TTL_MS = 60_000;

/** What the poller remembers about tags between polls. All of it is about immutable things or short-lived. */
export type TagCaches = {
  /** Annotated tag objects, peeled: they never change. */
  peeled: Map<string, { sha: string; tagger: string | null } | null>;
  /** Only a reading that protects none of the repo's patterns is kept (see `tagCandidates`). */
  rulesets: Map<string, { at: number; value: TagRuleset[] | "unknown" }>;
  /** When each tag name was first listed, by `repo\nworkflow\ntag`: what the persisted marker says. */
  listed: Map<string, number>;
  /** First-parent history by default head sha (a head's history never changes). */
  chains: Map<string, Set<string> | "unknown">;
  /** Tags refused for depth, by `repo\ntag\nsha`: the default head the refusal was made at. */
  refusedAt: Map<string, string>;
  /** When tag listing was first enabled for a repo and workflow (the persisted baseline marker). */
  baseline: Map<string, number>;
};
export const newTagCaches = (): TagCaches => ({
  peeled: new Map(),
  rulesets: new Map(),
  listed: new Map(),
  chains: new Map(),
  refusedAt: new Map(),
  baseline: new Map(),
});

/** The literal start of one pattern after `refs/tags/`, to narrow the listing to that pattern. */
function patternPrefix(pattern: string): string {
  const rest = pattern.slice("refs/tags/".length);
  const cut = rest.search(/[*?]/);
  return cut < 0 ? rest : rest.slice(0, cut);
}

/**
 * Tag candidates, when the project opted in with `tagRefs`. A tag is a name anyone with write
 * access can create or move, so a run is made for one only when all of this holds, each fact
 * fetched now:
 *  - it matches a pattern (listed per pattern, filtered before any tag object is read);
 *  - it is new: (name, commit) not seen, and first listed after the baseline poll (the first poll
 *    with `tagRefs` on): a tag that was already there then never creates a run. Candidates are
 *    tried newest first (first listed, then name descending). Seen tags cost nothing, and only a
 *    tag that passes the mainline check counts toward the per-poll budget of unseen ones, so a
 *    refused old tag never starves a new one;
 *  - its name was not seen at another commit (a moved tag creates nothing and is audited);
 *  - its commit is on the default branch's FIRST-PARENT history (or was itself ingested as a
 *    default branch push), so a commit that only came in with a merged branch, and a commit on an
 *    unmerged branch, never become a release run;
 *  - the run's actor is the tag's creator (an annotated tag's tagger, else unknown), never the
 *    commit's author.
 * Whether the run starts at once or waits for approval depends on whether a ruleset protects the
 * pattern (see tag-protection.ts); the class itself is decided later by the trust decision.
 */
async function tagCandidates(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  scope: Required<Scope>,
  defaultHead: string,
  out: Candidate[],
  result: IngestResult,
): Promise<void> {
  const repo = cfg.repo;
  const now = (deps.now ?? Date.now)();
  const caches = (deps.tagCaches ??= newTagCaches());
  let requests = 0;
  const spent = (n = 1): boolean => (requests += n) > MAX_TAG_REQUESTS_PER_POLL;

  // The rulesets are read FIRST, then the tags are listed: a tag that is in a listing taken after
  // protection was seen either existed before it or was created under it, and the marker below
  // says which. A reading that shows protection is never kept for a later poll (a ruleset can be
  // loosened or deleted at any moment); one that shows none may be, for a minute.
  let rulesets = caches.rulesets.get(repo);
  if (!rulesets || now - rulesets.at > RULESET_TTL_MS) {
    const value = await deps.github.tagRulesets(repo);
    spent(2);
    rulesets = { at: now, value };
    const protectsSomething = cfg.tagRefs.some((p) => patternProtected(value, p));
    if (protectsSomething) caches.rulesets.delete(repo);
    else caches.rulesets.set(repo, rulesets);
  }
  const rulesetValue = rulesets.value;
  // Since when each pattern has been protected, persisted per (repo, pattern); cleared at the first
  // poll that does not see protection, so a ruleset that lapsed and came back starts again.
  const since = new Map<string, number>();
  for (const pattern of cfg.tagRefs) {
    const marker = {
      repo,
      workflowPath: cfg.workflow,
      event: `tag-protected:${pattern}`,
      sha: "since",
    };
    const covering = protectingRulesets(rulesetValue, pattern);
    if (covering.length === 0) {
      await clearPollMarker(deps.db, scope, marker);
      continue;
    }
    await markPollSkipped(deps.db, scope, { ...marker, now });
    let from = (await pollMarkedAt(deps.db, scope, marker)) ?? now;
    // A ruleset edited after we first saw it protecting may not have protected before the edit
    // (it was loosened, tightened or replaced): start the clock again, so every tag listed up to
    // this poll counts as predating. Only times this server observed are evidence: a tag's own
    // dates (the tagger's, the commit's) are chosen by whoever creates it.
    const changed = Math.max(0, ...covering.map((r) => r.updatedAt ?? 0));
    if (changed > from) {
      await clearPollMarker(deps.db, scope, marker);
      await markPollSkipped(deps.db, scope, { ...marker, now });
      from = (await pollMarkedAt(deps.db, scope, marker)) ?? now;
    }
    since.set(pattern, from);
  }

  // Listed per pattern (a narrow listing each), filtered by pattern before any dereferencing.
  const found = new Map<
    string,
    { ref: string; type: "commit" | "tag"; sha: string; patterns: string[] }
  >();
  for (const pattern of cfg.tagRefs) {
    if (spent()) break;
    for (const r of await deps.github.tagRefs(repo, patternPrefix(pattern))) {
      if (!matchesPatterns([pattern], r.ref)) continue;
      const hit = found.get(r.ref);
      if (hit) hit.patterns.push(pattern);
      else found.set(r.ref, { ...r, patterns: [pattern] });
    }
  }

  // When each tag was first listed (a persisted marker; the first poll to list it writes it).
  const firstListed = new Map<string, number>();
  for (const ref of found.keys()) {
    const name = ref.slice("refs/tags/".length);
    const memo = `${repo}\n${cfg.workflow}\n${name}`;
    let at = caches.listed.get(memo);
    if (at === undefined) {
      const marker = {
        repo,
        workflowPath: cfg.workflow,
        event: `tag-listed:${name}`,
        sha: "first",
      };
      await markPollSkipped(deps.db, scope, { ...marker, now });
      at = (await pollMarkedAt(deps.db, scope, marker)) ?? now;
      caches.listed.set(memo, at);
    }
    firstListed.set(ref, at);
  }

  // The baseline: the first poll that listed tags for this repo and workflow. Tags first listed at
  // or before it were there when tag runs were enabled: they predate and never become candidates.
  const baseMemo = `${repo}\n${cfg.workflow}`;
  let baseline = caches.baseline.get(baseMemo);
  if (baseline === undefined) {
    const marker = { repo, workflowPath: cfg.workflow, event: "tag-baseline", sha: "first" };
    await markPollSkipped(deps.db, scope, { ...marker, now });
    baseline = (await pollMarkedAt(deps.db, scope, marker)) ?? now;
    caches.baseline.set(baseMemo, baseline);
  }

  // Newest first: a new tag is tried before the old ones however its name sorts.
  // Tags that predate the baseline are kept in the list: they never become candidates, but a
  // moved one is still said once (the tamper signal for an existing release tag).
  const ordered = [...found].toSorted(
    ([a], [b]) => (firstListed.get(b) ?? 0) - (firstListed.get(a) ?? 0) || (a < b ? 1 : -1),
  );

  let unseen = 0;
  let depthRefused = 0;
  for (const [ref, raw] of ordered) {
    if (unseen >= MAX_UNSEEN_TAGS_PER_POLL || requests >= MAX_TAG_REQUESTS_PER_POLL) break;
    const predates = (firstListed.get(ref) ?? 0) <= (baseline as number);
    const name = ref.slice("refs/tags/".length);
    const what = `tag ${name}`;
    // The commit: known from the listing for a lightweight tag; an annotated tag is peeled once
    // (the object never changes, so it is remembered).
    let sha = raw.sha;
    let tagger: string | null = null;
    if (raw.type === "tag") {
      let peeled = caches.peeled.get(raw.sha);
      if (peeled === undefined) {
        if (spent()) break;
        peeled = (await deps.github.peelTag(repo, raw.sha)) ?? null;
        caches.peeled.set(raw.sha, peeled);
      }
      if (peeled === null) continue;
      sha = peeled.sha;
      tagger = peeled.tagger;
    }
    const seenEvent = `tag:${name}`;
    const key = { repo, workflowPath: cfg.workflow, event: seenEvent, sha };
    if (await pollSeen(deps.db, scope, key)) continue; // seen: free
    const prior = await lastPolledSha(deps.db, scope, repo, cfg.workflow, seenEvent);
    if (prior !== undefined && prior !== sha) {
      // Said once per (tag, new commit): the marker is the memory.
      const fresh = await markPollSkipped(deps.db, scope, {
        repo,
        workflowPath: cfg.workflow,
        event: `tag-moved:${name}`,
        sha,
        now,
      });
      if (fresh) {
        result.refused.push({
          what,
          reason: `tag_moved: was ${prior.slice(0, 7)}, now ${sha.slice(0, 7)}`,
        });
        await appendAudit(deps.db, scope, {
          principalKind: "system",
          principalId: "poller",
          op: "poll_tag_moved",
          effect: "read",
          outcome: "tag_moved",
          input: { repo, tag: name, was: prior, now: sha },
        }).catch(() => {});
      }
      continue;
    }
    if (predates) continue; // moved check only: an old tag never becomes a candidate

    // Bounded work per poll: a flood of off-mainline tags cannot cost unbounded lookups.
    if (depthRefused >= MAX_TAG_REFUSALS_PER_POLL) break;

    // On the default branch's first-parent history: the head itself, a commit we already ingested
    // as a default-branch push, or a commit on the chain walked from the head.
    let onMainline = sha === defaultHead;
    if (!onMainline) {
      onMainline = await pollSeen(deps.db, scope, {
        repo,
        workflowPath: cfg.workflow,
        event: "push",
        sha,
      });
    }
    const refusedKey = `${repo}\n${name}\n${sha}`;
    const refusedReason = `its commit is not on the first-parent history of ${cfg.defaultBranch} (within ${FIRST_PARENT_DEPTH} commits)`;
    // Refused for depth at this very head: nothing can have changed, so no lookups again.
    if (!onMainline && caches.refusedAt.get(refusedKey) === defaultHead) {
      depthRefused += 1;
      result.refused.push({ what, reason: refusedReason });
      continue;
    }
    if (!onMainline) {
      let chain = caches.chains.get(defaultHead);
      if (chain === undefined) {
        if (spent(Math.ceil(FIRST_PARENT_DEPTH / 100))) break;
        chain =
          (await deps.github.firstParentChain(repo, defaultHead, FIRST_PARENT_DEPTH)) ?? "unknown";
        caches.chains.set(defaultHead, chain);
      }
      onMainline = chain !== "unknown" && chain.has(sha);
    }
    if (!onMainline) {
      // Not marked seen: it may be merged (or the history walked further) later. Remembered per
      // (tag, commit, head) so a later poll skips it until the head moves; said once in the audit.
      if (caches.refusedAt.size >= 5000) caches.refusedAt.clear();
      caches.refusedAt.set(refusedKey, defaultHead);
      depthRefused += 1;
      result.refused.push({ what, reason: refusedReason });
      const fresh = await markPollSkipped(deps.db, scope, {
        repo,
        workflowPath: cfg.workflow,
        event: `tag-refused:${name}:not_mainline`,
        sha,
        now,
      });
      if (fresh) {
        await appendAudit(deps.db, scope, {
          principalKind: "system",
          principalId: "poller",
          op: "poll_tag_refused",
          effect: "read",
          outcome: "not_mainline",
          input: { repo, tag: name, sha, reason: "not_mainline" },
        }).catch(() => {});
      }
      continue;
    }
    unseen += 1;

    const info = await deps.github.commitInfo(repo, sha);
    // Is the creation of this tag restricted to admins by a ruleset, and did that hold when the tag
    // was made? Every pattern the tag matches must be protected now, and the tag must first have
    // been listed strictly after protection was first seen (or last changed) for that pattern,
    // else it may predate it. Unknown counts as no.
    const protectedNow = raw.patterns.every((p) => since.has(p));
    const afterProtection = raw.patterns.every((p) => {
      const from = since.get(p);
      return from !== undefined && (firstListed.get(ref) ?? 0) > from;
    });
    const protection: TagProtection =
      protectedNow && afterProtection
        ? "ruleset"
        : protectedNow
          ? "predates"
          : rulesetValue === "unknown"
            ? "unknown"
            : "none";

    out.push({
      event: "push",
      ref,
      sha,
      // A tag run has NO actor: the API names a tagger as free text, not a verified identity, and
      // the actor feeds the author check and the OIDC claims. The label is kept for display only.
      actor: null,
      ...(tagger ? { taggerLabel: tagger } : {}),
      message: info.message,
      headBranch: name,
      sameRepo: true,
      tag: name,
      tagProtection: protection,
    });
  }
}

/**
 * One poll of one repo: finds the default branch head and (when allowed) open same-repo PRs by
 * allowlisted authors, and for each (repo, workflow, event, sha) not seen before plans the whole
 * workflow: the trigger router (event, branch and path filters, with the changed files from the
 * compare API), the job graph with matrices expanded, needs, and `if:` and unsupported flags per
 * job. A workflow that does not trigger creates no run (and is remembered, so it is not looked at
 * again). Otherwise one run is created with every job queued and the plan stored, and a run in
 * the same concurrency group with cancel-in-progress supersedes the older ones. Idempotent.
 * Honours the per-hour run cap. Rate limits propagate to the caller.
 */
/** Closed PRs checked per poll, so a project with many stale runs costs a bounded number of calls. */
const MAX_CLOSED_PR_CHECKS = 20;

/**
 * Cancels the queued, running and awaiting-approval runs of pull requests that GitHub now says
 * are closed or merged, with the reason "PR closed". Only runs of event `pull_request` for that PR
 * number in this project and repo; push, merge group, tag and dispatch runs are never touched.
 * A PR is judged closed only by its own state from the forge, never by absence from the open
 * list. Audited as a system action. Best effort per PR: a failed look is retried next poll.
 */
export async function cancelClosedPrRuns(
  deps: IngestDeps,
  cfg: PollRepoConfig,
): Promise<{ runIds: string[]; running: Superseded["running"] }> {
  const scope = await targetScope(deps.db, cfg);
  const cancelledRuns: string[] = [];
  const running: Superseded["running"] = [];
  const active = await listActivePrRuns(deps.db, scope, cfg.repo);
  for (const pr of active.slice(0, MAX_CLOSED_PR_CHECKS)) {
    let state: "open" | "closed" | "unknown";
    try {
      state = await deps.github.pullState(cfg.repo, pr.number);
    } catch (err) {
      (deps.log ?? (() => {}))(`poll ${cfg.repo}: cannot read pr #${pr.number}: ${String(err)}`);
      continue;
    }
    if (state !== "closed") continue;
    for (const runId of pr.runIds) {
      const res = await cancelRunJobs(deps.db, scope, runId, {
        errorClass: "pull request closed",
      });
      if (!res) continue;
      cancelledRuns.push(runId);
      running.push(...res.running);
      await appendAudit(deps.db, scope, {
        principalKind: "system",
        principalId: "poller",
        op: "cancel",
        effect: "destructive",
        outcome: "ok",
        input: { run_id: runId, reason: "PR closed", repo: cfg.repo, pr: pr.number },
      }).catch(() => {});
    }
  }
  if (cancelledRuns.length > 0) {
    (deps.log ?? (() => {}))(
      `poll ${cfg.repo}: cancelled ${cancelledRuns.length} run(s) of closed PRs`,
    );
  }
  return { runIds: cancelledRuns, running };
}

export async function pollRepo(deps: IngestDeps, cfg: PollRepoConfig): Promise<IngestResult> {
  const result: IngestResult = { created: [], refused: [], superseded: [] };
  try {
    return await pollRepoInner(deps, cfg, result);
  } catch (err) {
    // A later step ending the poll (a rate limit) must not drop attempts cancelled earlier in it,
    // or their sandboxes leak. A normal return hands them over in `result.superseded` instead.
    if (result.superseded.length > 0) deps.onSuperseded?.(result.superseded.splice(0));
    throw err;
  }
}

async function pollRepoInner(
  deps: IngestDeps,
  cfg: PollRepoConfig,
  result: IngestResult,
): Promise<IngestResult> {
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? (() => {});
  const scope = await targetScope(deps.db, cfg);
  const repo = cfg.repo;

  // The worker finds the repo to fetch through the project's binding.
  const [owner, name] = repo.toLowerCase().split("/") as [string, string];
  const bound = await listRepos(deps.db, scope);
  if (!bound.some((r) => r.forge === "github" && r.owner === owner && r.repo === name)) {
    // A binding moved to another project (`move_repo_binding`) is the instance admin's: until the
    // entry names that project the repo is skipped, with no bind attempt and no GitHub call.
    if (await findRepoBindingByName(deps.db, { forge: "github", owner, repo: name })) {
      result.skipped = `poll ${repo}: bound to another project than the poll entry names; skipped until the entry is updated`;
      log(result.skipped);
      return result;
    }
    await bindRepo(deps.db, scope, { forge: "github", owner, repo: name });
  }

  // Runs of pull requests that closed or merged since the last poll stop here, before new work.
  // Skipped on an anonymous poll: up to 20 reads per poll would eat the 60 per hour budget.
  if (deps.authMode !== "anonymous") {
    const closed = await cancelClosedPrRuns(deps, cfg).catch((err) => {
      log(`poll ${repo}: closed-PR cancel failed: ${String(err)}`);
      return undefined;
    });
    if (closed) result.superseded.push(...closed.running);
  }

  const candidates: Candidate[] = [];
  const head = await deps.github.branchHead(repo, cfg.defaultBranch);
  const forgeProtected = await deps.github.branchProtected(repo, cfg.defaultBranch);
  candidates.push({
    event: "push",
    ref: `refs/heads/${cfg.defaultBranch}`,
    sha: head.sha,
    actor: head.author,
    message: head.message,
    headBranch: cfg.defaultBranch,
    sameRepo: true,
    ...(forgeProtected === undefined ? {} : { forgeProtected }),
  });
  // Pushes the poller missed between two polls: GitHub ran CI for each. Opt-in, the newest few,
  // oldest first so each is its own run in push order; a force push (the last handled sha is not
  // on the head's first-parent history) has no such gap to fill.
  if (cfg.everyPush) {
    const last = await lastPolledSha(deps.db, scope, repo, cfg.workflow, "push");
    if (last !== undefined && last !== head.sha) {
      const gap = await deps.github.firstParentsSince(repo, head.sha, last, MAX_GAP_PUSHES + 1);
      if (gap?.reached) {
        const missed = gap.shas.filter((s) => s !== head.sha).slice(0, MAX_GAP_PUSHES);
        for (const sha of missed.toReversed()) {
          const info = await deps.github.commitInfo(repo, sha);
          candidates.splice(candidates.length - 1, 0, {
            event: "push",
            ref: `refs/heads/${cfg.defaultBranch}`,
            sha,
            actor: info.author,
            message: info.message,
            headBranch: cfg.defaultBranch,
            sameRepo: true,
            ...(forgeProtected === undefined ? {} : { forgeProtected }),
          });
        }
      }
    }
  }

  // The workflow file is read at most once per sha in a poll: the schedule check and the run
  // planning below share it (a moved default branch used to cost a second read).
  const workflowReads = new Map<string, Promise<string | undefined>>();
  const readWorkflow = (sha: string): Promise<string | undefined> => {
    let r = workflowReads.get(sha);
    if (r === undefined) {
      const read = deps.github.fileAt(repo, cfg.workflow, sha);
      workflowReads.set(sha, (r = read));
      // A failed read is not kept: the planning read below must be a fresh request.
      read.catch(() => {
        if (workflowReads.get(sha) === read) workflowReads.delete(sha);
      });
    }
    return r;
  };

  await scheduleCandidate(deps, cfg, scope, head, forgeProtected, now, candidates, readWorkflow);

  if (cfg.prMode === "off") {
    await clearPollMarker(deps.db, scope, {
      repo,
      workflowPath: cfg.workflow,
      ...MARKER_PR_MODE,
    });
  }
  const openPulls = (): Promise<PullRequest[]> => openPullsFor(deps, cfg, scope, now);

  if (cfg.prMode === "approval") {
    // Stranger-controlled work is bounded before any forge call is spent on it: a waiting cap
    // checked first (counting what this poll already took), and a budget of new candidates.
    const memo = deps.overCap;
    let waiting = await countWaitingRuns(deps.db, scope, repo);
    if (waiting < cfg.maxWaitingRuns) {
      for (const k of memo ?? []) if (k.startsWith(`${repo}#`)) memo?.delete(k);
    }
    let budget = cfg.maxNewPrsPerPoll;
    let taken = 0;
    for (const pr of await openPulls()) {
      const handled = await prHandled(deps, cfg, scope, pr, now);
      if (handled.seen) continue;
      if (lower(pr.baseRepo) !== lower(repo)) {
        result.refused.push({
          what: `pr #${pr.number}`,
          reason: "base repo is not the configured repo",
        });
        continue;
      }
      const sameRepo = pr.headRepo !== null && lower(pr.headRepo) === lower(repo);
      const allowlisted = pr.author !== null && allowed(cfg, pr.author);
      if (!allowlisted) {
        const memoKey = `${repo}#${pr.headSha}`;
        if (memo?.has(memoKey)) continue;
        // A new push to a waiting PR replaces its run, so its own waiting run does not count.
        const full =
          waiting + taken >= cfg.maxWaitingRuns &&
          (await countWaitingRuns(deps.db, scope, repo, pr.number)) + taken >= cfg.maxWaitingRuns;
        if (full) {
          memo?.add(memoKey);
          result.refused.push({
            what: `pr #${pr.number}`,
            reason: "too many runs are waiting for approval",
          });
          continue;
        }
        if (budget <= 0) continue; // the next poll
        budget--;
        taken++;
      }
      // A fork is untrusted whoever opened it, so the forge is not asked about its author. For a
      // same-repo PR the opener's permission is re-fetched now (never taken from PR text); if the
      // token cannot ask, the author is not trusted.
      let permission: ForgePermission | "unknown" | undefined;
      if (sameRepo && !allowlisted && pr.author !== null) {
        permission = await deps.github.collaboratorPermission(repo, pr.author);
        if (permission === "unknown") {
          log(`poll ${repo}: cannot read ${pr.author}'s permission; pr #${pr.number} is untrusted`);
        }
      }
      candidates.push({
        event: "pull_request",
        ref: `refs/pull/${pr.number}/head`,
        sha: pr.headSha,
        actor: pr.author,
        message: pr.title,
        headBranch: pr.headRef,
        prNumber: pr.number,
        pr,
        ...(handled.action ? { action: handled.action } : {}),
        ...(handled.labelKey ? { labelKey: handled.labelKey } : {}),
        baseRef: pr.baseRef,
        ...(pr.baseSha ? { baseSha: pr.baseSha } : {}),
        sameRepo,
        allowlisted,
        ...(permission === undefined ? {} : { permission }),
      });
    }
  }

  if (cfg.prMode === "allowlist") {
    for (const pr of await openPulls()) {
      // Already handled: no API call at all.
      const handled = await prHandled(deps, cfg, scope, pr, now);
      if (handled.seen) continue;
      let verdict = gatePullRequestOpener(cfg, pr);
      let message = pr.title;
      if (verdict.ok) {
        // Only now spend an API call (ETag-cached, immutable) on the head commit: who wrote it
        // for the gate, and its real message for the run.
        const head = await deps.github.commitInfo(repo, pr.headSha);
        verdict = gateHeadCommit(cfg, head.author);
        if (head.message !== "") message = head.message;
      }
      if (!verdict.ok) {
        result.refused.push({ what: `pr #${pr.number}`, reason: verdict.reason });
        continue;
      }
      candidates.push({
        event: "pull_request",
        ref: `refs/pull/${pr.number}/head`,
        sha: pr.headSha,
        actor: pr.author,
        message,
        headBranch: pr.headRef,
        prNumber: pr.number,
        pr,
        ...(handled.action ? { action: handled.action } : {}),
        ...(handled.labelKey ? { labelKey: handled.labelKey } : {}),
        baseRef: pr.baseRef,
        ...(pr.baseSha ? { baseSha: pr.baseSha } : {}),
        sameRepo: true,
        allowlisted: true,
      });
    }
  }

  if (cfg.tagRefs.length > 0) await tagCandidates(deps, cfg, scope, head.sha, candidates, result);
  if (cfg.mergeQueue) await queueCandidates(deps, cfg, scope, candidates, result);
  if (cfg.pushBranches.length > 0) {
    const heads = await pushBranchHeads(deps, cfg);
    await pushBranchCandidates(deps, cfg, scope, candidates, result, heads);
    await cancelDeletedBranchRuns(deps, cfg, scope, heads, result).catch((err) => {
      if (err instanceof RateLimited) throw err; // `pollRepo` hands over `result.superseded`
      log(`poll ${repo}: deleted-branch cancel failed: ${String(err)}`);
    });
  }

  // The events API is read at most once a poll, and only when a push run is about to be planned.
  let eventsMemo: Promise<{ ref: string; head: string; before: string }[]> | undefined;
  const pushEvents = () => (eventsMemo ??= deps.github.pushEvents(repo));

  // Skipped path-filter checks wait until every candidate of the poll is judged: a check name
  // carries no event or base, so a skip for one candidate would satisfy the required check of
  // another candidate (held, capped, refused or running) on the same sha.
  const pendingSkips: { c: Candidate; info: PathFilteredWorkflow }[] = [];
  // Candidates that end this poll with a check of their own (a run that is not held), or that were
  // handled in an earlier poll. Every other one revokes a skip posted earlier on its sha.
  const own = new Set<Candidate>();
  // Candidates whose event, branch or activity type does not match this workflow: it needs no
  // check for them, and a skip judged for the same PR stays valid (a draft turned ready, a label).
  const inert = new Set<Candidate>();
  // The revoke of an earlier path-filter skip on this candidate's sha, recorded as due now.
  const revokeDueFirst = async (c: Candidate): Promise<void> => {
    if (!deps.onPathFilterRevoke) return;
    const at = { repo, workflowPath: cfg.workflow, sha: c.sha };
    if (await pollSeen(deps.db, scope, { ...at, event: SKIP_POSTED }))
      await markPollSkipped(deps.db, scope, { ...at, event: REVOKE_DUE, now });
  };
  for (const c of candidates) {
    const what = `${c.event} ${c.sha.slice(0, 7)}`;
    // A tag run is its own thing even at the default branch's head: it is keyed by the tag.
    const seenEvent =
      c.tick !== undefined
        ? scheduleEvent(c.tick)
        : c.tag !== undefined
          ? `tag:${c.tag}`
          : c.pushBranch !== undefined
            ? `branch:${c.pushBranch}`
            : c.action
              ? `${c.event}:${c.action}${c.labelKey ? `:${c.labelKey}` : ""}`
              : c.event;
    const key = { repo, workflowPath: cfg.workflow, event: seenEvent, sha: c.sha };
    if (await pollSeen(deps.db, scope, key)) {
      own.add(c);
      continue;
    }
    const used = await countPolledSince(deps.db, scope, repo, cfg.workflow, now - 3_600_000);
    // `used` already includes what this poll created (the marker commits with the run).
    // A pull request that may be held for approval is judged after its class is known: held
    // runs have their own cap and must not eat this one.
    const mayBeHeld = c.event === "pull_request" && c.allowlisted !== true;
    const capReached = (): boolean => used >= cfg.maxRunsPerHour;
    if (capReached() && !mayBeHeld) {
      result.refused.push({ what, reason: "hourly run cap reached" });
      log(`poll ${repo}: hourly cap of ${cfg.maxRunsPerHour} reached`);
      // A scheduled tick over the cap is dropped, not retried: record it so it runs no later.
      if (c.tick !== undefined) await markPollSkipped(deps.db, scope, { ...key, now });
      continue;
    }
    const yaml = await readWorkflow(c.sha);
    if (yaml === undefined) {
      result.refused.push({ what, reason: "workflow not found at that commit" });
      continue;
    }
    if (yaml.length > MAX_WORKFLOW_BYTES) {
      await revokeDueFirst(c);
      await markPollSkipped(deps.db, scope, { ...key, now });
      result.refused.push({ what, reason: `plan rejected: ${workflowTooLargeMessage(yaml)}` });
      continue;
    }

    // Changed files, for path filters: base..head for a PR, before..after for a push. Unknown
    // (no base, a force push, too many files) means the filters are not applied.
    if (c.event === "push" && c.tag === undefined && c.pushBranch === undefined) {
      const r = await resolveBefore(deps, cfg, scope, pushEvents, c.sha);
      c.before = r.before;
      c.beforeSource = r.source;
    }
    let changedFiles: string[] | undefined;
    let changedSource: string | undefined;
    const shardPaths = (cfg.splits ?? []).some((r) => r.shards.some((sh) => sh.paths));
    // One compare per run (never per job), from the base GitHub would use. A merge group
    // compares against the group's base. A tag, a force push or a new branch has no usable base.
    let compareBase: string | undefined;
    if (c.event === "pull_request") compareBase = c.baseRef || undefined;
    else if (c.event === "merge_group") compareBase = c.baseSha || undefined;
    else if (c.pushBranch !== undefined) compareBase = cfg.defaultBranch;
    else if (c.event === "push" && c.tag === undefined)
      compareBase = c.before && c.before !== c.sha && !/^0+$/.test(c.before) ? c.before : undefined;
    // A push compares from `before`, which must be an ancestor (a force push is not).
    const aheadOnly = c.event === "push" && c.pushBranch === undefined;
    // Path filters and shard paths need the answer, so a forge error there stops ingest (the poll
    // retries). When only the job list wants it, an error is `unknown`.
    const needsFiles = c.event === "merge_group" ? shardPaths : hasPathFilter(yaml) || shardPaths;
    let allFiles: string[] | undefined;
    if (compareBase) {
      try {
        allFiles = await deps.github.changedFiles(repo, compareBase, c.sha, { aheadOnly });
      } catch (err) {
        if (needsFiles) throw err;
      }
    }
    // A branch at or behind the default branch compares empty: unknown, not "no file matches".
    if (c.pushBranch !== undefined && allFiles?.length === 0) allFiles = undefined;
    const reportsChanged =
      c.event === "push" || c.event === "pull_request" || c.event === "merge_group";
    // A `before` taken from the first parent is only right for a one-commit push, so its list
    // would be a subset after a multi-commit fast-forward: unknown, not a wrong list.
    const changedForJobs = reportsChanged
      ? buildChangedFiles(c.beforeSource === "first_parent" ? undefined : allFiles)
      : undefined;
    // Path filters never see a merge group: GitHub applies none to it.
    if (c.event !== "merge_group" && (hasPathFilter(yaml) || shardPaths)) changedFiles = allFiles;
    // Shard selection also covers a merge group (against the group's base).
    const shardFiles =
      c.event === "merge_group" ? (shardPaths ? allFiles : undefined) : changedFiles;
    if (shardFiles) {
      const from =
        c.event === "push" ? c.before : c.event === "merge_group" ? c.baseSha : c.baseRef;
      if (from) changedSource = `${c.event} ${from.slice(0, 12)}..${c.sha.slice(0, 12)}`;
    }
    const event: WorkflowEvent = {
      name: c.event,
      ref: c.ref,
      ...(c.action ? { action: c.action } : {}),
      ...(c.baseRef ? { baseRef: c.baseRef } : {}),
      ...(changedFiles ? { changedFiles } : {}),
    };
    const workflowName = describeWorkflow(yaml)?.name ?? undefined;
    const scopeName = checkScopeFor(cfg.primary, cfg.workflow, workflowName);
    const githubExtra: Record<string, Value> = {
      sha: c.sha,
      ...(c.actor ? { actor: c.actor } : {}),
      ...(c.event === "pull_request" ? { head_ref: c.headBranch } : {}),
      ...(workflowName ? { workflow: workflowName } : {}),
      event: eventPayload(
        c,
        repo,
        repositoryObject(cfg) as Value,
        c.event === "push" && c.tag === undefined ? c.before : undefined,
      ),
    };

    let wp;
    try {
      // Local composite actions are fetched first (read-only, bounded), so a docker step inside
      // one marks its job unsupported at plan time.
      const localFiles = /uses:\s*['"]?\.\.?\//.test(yaml)
        ? await fetchLocalActions(deps.github, repo, c.sha, yaml)
        : new Map<string, string>();
      const planWith = (ev: WorkflowEvent) =>
        planWorkflow(yaml, ev, {
          readFile: (p) => {
            assertRepoRelative(p);
            return localFiles.get(p);
          },
          github: githubExtra,
          vars: cfg.vars ?? {},
          ...(cfg.splits ? { splits: cfg.splits } : {}),
          ...(shardFiles ? { shardChangedFiles: shardFiles } : {}),
          ...(changedSource ? { changedSource } : {}),
        });
      wp = planWith(event);
      // A workflow whose jobs read the labels runs on a label change even when `types` omits
      // labeled/unlabeled (#838); branch and path filters still apply.
      if (
        !wp.trigger.matched &&
        (c.action === "labeled" || c.action === "unlabeled") &&
        wp.trigger.reason.startsWith("activity type") &&
        readsLabels(yaml)
      ) {
        const { action: _action, ...noAction } = event;
        wp = planWith(noAction);
      }
    } catch (err) {
      const reason = `plan rejected: ${err instanceof Error ? err.message : String(err)}`;
      await revokeDueFirst(c);
      await markPollSkipped(deps.db, scope, { ...key, now });
      result.refused.push({ what, reason });
      continue;
    }
    if (!wp.trigger.matched) {
      // A skipped check can satisfy a required one, so it is never posted for a candidate that may
      // be held for approval (its workflow file is the author's own and could have edited the
      // filter), nor from a first-parent `before` (a subset of a multi-commit push's files).
      if (
        wp.trigger.pathFiltered &&
        deps.onPathFiltered &&
        !mayBeHeld &&
        c.beforeSource !== "first_parent"
      ) {
        pendingSkips.push({
          c,
          info: {
            scope,
            repo,
            sha: c.sha,
            checkScope: scopeName,
            reason: wp.trigger.reason,
            jobs: wp.jobs.map((n) => ({
              name: n.name,
              matrix: n.matrix ? JSON.stringify(n.matrix) : null,
            })),
          },
        });
      }
      if (!wp.trigger.pathFiltered) inert.add(c);
      // Deterministic for this sha: remember it so the compare call is not repeated.
      await markPollSkipped(deps.db, scope, { ...key, now });
      if (c.pr) {
        await markPollSkipped(deps.db, scope, {
          ...draftMarker(cfg, c.pr, c.pr.draft === true),
          now,
        });
        await markLabelState(deps, cfg, scope, c.pr, now);
      }
      result.refused.push({ what, reason: `not triggered: ${wp.trigger.reason}` });
      log(`poll ${repo}: ${what} not triggered (${wp.trigger.reason})`);
      continue;
    }
    if (wp.jobs.length === 0) {
      result.refused.push({ what, reason: "workflow has no jobs" });
      continue;
    }
    const jobs: PolledJob[] = wp.jobs.map((n) => ({
      key: n.key,
      name: n.name,
      needs: n.needs,
      ...(n.matrix ? { matrix: n.matrix } : {}),
      planned: n,
    }));
    // Unknown needs, cycles and absurd job counts never become a run.
    const invalid = validateJobGraph(jobs);
    if (invalid) {
      result.refused.push({ what, reason: invalid });
      continue;
    }
    // The class is decided here, once, from the facts above; the worker never raises it.
    const workflowHash = createHash("sha256").update(yaml).digest("hex");
    // An outside merge group runs only the workflow that was approved: the one the PR head had.
    if (c.outsideQueue && !c.outsideQueue.workflowHashes.includes(workflowHash)) {
      const reason = `pr #${c.outsideQueue.prNumber}: the queue commit's workflow differs from the one approved at head ${c.outsideQueue.headSha.slice(0, 7)}`;
      result.refused.push({ what, reason });
      await reportQueueRefusal(deps, cfg, scope, c.sha, reason);
      continue;
    }
    const tagHeld = c.tag !== undefined && c.tagProtection !== "ruleset";
    const base = decideRun({
      event: c.event,
      ref: c.ref,
      baseRef: c.baseRef,
      sameRepo: c.sameRepo,
      actor: c.actor,
      permission: c.permission,
      allowlisted: c.allowlisted,
      protectedRefs: [`refs/heads/${cfg.defaultBranch}`, ...cfg.protectedRefs],
      // The tag patterns the project opted in with are its release refs.
      ...(c.tag === undefined ? {} : { releaseRefs: cfg.tagRefs }),
      forgeProtected: c.forgeProtected,
      ...(c.outsideQueue ? { outsideQueue: true } : {}),
      workflowHash,
      now,
    });
    // A tag run records how its creation is governed. One a ruleset does not protect is created
    // HELD: it waits for approval by a release operator (sha and workflow bound) like any held run.
    const tagged =
      c.tag === undefined
        ? base
        : {
            ...base,
            reasons: [
              ...base.reasons,
              tagHeld
                ? c.tagProtection === "predates"
                  ? "a ruleset restricts creating this tag now, but the tag may have been created before it did: held for approval by a release operator"
                  : `no ruleset restricts creating this tag (${c.tagProtection ?? "none"}): held for approval by a release operator`
                : "a ruleset restricts creating this tag to admins",
            ],
            facts: {
              ...base.facts,
              tag: c.tag,
              tagProtection: c.tagProtection ?? "none",
              ...(c.taggerLabel ? { taggerLabel: c.taggerLabel } : {}),
            },
          };
    const withSource =
      c.beforeSource === undefined
        ? tagged
        : { ...tagged, facts: { ...tagged.facts, beforeSource: c.beforeSource } };
    const untrusted = needsApproval(withSource.class);
    // `release_approval_level: auto` waives the release-ref hold (a tag no ruleset protects); an
    // untrusted run's hold is never touched.
    const autoRelease = await autoReleaseFor(deps.db, scope, withSource.class, tagHeld, yaml);
    // An outside contribution's merge group is untrusted but not held: the recorded approval at
    // the PR head is what admitted it, and a held group would only time the queue out.
    const hold = (untrusted && !c.outsideQueue) || (tagHeld && !autoRelease?.runWaived);
    // The recorded reason follows the effective hold, as dispatch does.
    const decision = autoRelease?.runWaived
      ? {
          ...withSource,
          reasons: [
            ...withSource.reasons.slice(0, -1),
            "a release ref: not held, the project's release_approval_level is auto (audited as release.auto_released)",
          ],
        }
      : withSource;
    if (!hold && capReached()) {
      result.refused.push({ what, reason: "hourly run cap reached" });
      log(`poll ${repo}: hourly cap of ${cfg.maxRunsPerHour} reached`);
      // A scheduled tick over the cap is dropped, not retried: record it so it runs no later.
      if (c.tick !== undefined) await markPollSkipped(deps.db, scope, { ...key, now });
      continue;
    }
    if (hold && (await countWaitingRuns(deps.db, scope, repo, c.prNumber)) >= cfg.maxWaitingRuns) {
      result.refused.push({ what, reason: "too many runs are waiting for approval" });
      continue;
    }
    // An untrusted workflow file picks its own concurrency group: never let it name one that
    // another run uses (it could cancel or block the default branch). Its group is its PR's.
    // A run held for any other reason (a tag no ruleset protects) is isolated the same way until a
    // release operator approves it: a run that may never start must not cancel or queue behind
    // the default branch's runs. Approval moves it into the real group (see approveRun).
    const group = wp.concurrency
      ? untrusted
        ? `untrusted:${c.event === "merge_group" ? `queue-${c.sha.slice(0, 12)}` : `pr-${c.prNumber ?? "x"}`}:${wp.concurrency.group}`
        : hold
          ? `held:${c.tag ?? c.sha}:${wp.concurrency.group}`
          : wp.concurrency.group
      : undefined;
    // Untrusted code never gets open egress, whatever the repo or project allows.
    const egress = untrusted
      ? cfg.untrustedEgress
      : (cfg.egress ?? (await getProjectEgress(deps.db, scope)));
    const headCheckoutJobs = Object.entries(workflowHeadCheckouts(yaml))
      .filter(([, v]) => v.length > 0)
      .map(([k]) => k);
    // A held run makes this sha's candidate seen: record the revoke before that, so a later
    // error in this poll cannot leave the skip standing with nothing to retry it.
    if (hold) await revokeDueFirst(c);
    const created = await createPolledRun(deps.db, scope, {
      repo,
      provider: deps.provider,
      now,
      jobs,
      hold,
      ...(autoRelease ? { autoRelease } : {}),
      readiness: workflowReadiness,
      seenEvent,
      cancelInProgress: wp.concurrency?.cancelInProgress ?? false,
      queueMax: group
        ? await effectiveConcurrencyQueueMax(undefined, deps.db, scope.orgId, scope.projectId)
        : 0,
      run: {
        workflowPath: cfg.workflow,
        event: c.event,
        ref: c.ref,
        sha: c.sha,
        workflowName: workflowName ?? wp.name ?? undefined,
        runName: wp.runName,
        commitMessage: c.message,
        actor: c.actor ?? undefined,
        headBranch: c.headBranch,
        prNumber: c.prNumber,
        plan: JSON.stringify({
          env: wp.env,
          github: githubContext(event, githubExtra),
          vars: cfg.vars ?? {},
          // The changed files every job of the run is handed ($TURNTABLE_CHANGED_FILES).
          ...(changedForJobs ? { changedFiles: changedForJobs } : {}),
          // What the operator's split rules did or could not do for this run.
          ...(wp.splitNotices.length > 0 ? { splitNotices: wp.splitNotices } : {}),
          // What isolation and egress policy read: the decided class, and the sandbox egress.
          trust: decision.class,
          egress,
          // Jobs whose own steps check out the PR head: the demotion rule makes them untrusted.
          ...(headCheckoutJobs.length > 0 ? { headCheckouts: headCheckoutJobs } : {}),
          ...(wp.concurrency ? { concurrency: wp.concurrency } : {}),
          // A non-primary workflow's checks are named under its own name (#549).
          ...(scopeName ? { checkScope: scopeName } : {}),
        }),
        ...(group ? { concurrencyGroup: group } : {}),
        trust: JSON.stringify(decision),
        // The approval the group derives from the PR's: bound to the group sha and workflow, so
        // the scheduler's backstop for untrusted runs accepts exactly this run.
        ...(c.outsideQueue
          ? {
              approval: JSON.stringify({
                by: c.outsideQueue.by,
                at: now,
                head_sha: c.sha.toLowerCase(),
                workflow_hash: workflowHash,
                from_pr: { number: c.outsideQueue.prNumber, head_sha: c.outsideQueue.headSha },
              }),
            }
          : {}),
      },
    });
    if (created && c.tag !== undefined) {
      await appendAudit(deps.db, scope, {
        principalKind: "system",
        principalId: "poller",
        op: "poll_tag_run",
        effect: "write",
        outcome: tagHeld && hold ? "held" : "release",
        input: {
          repo,
          tag: c.tag,
          sha: c.sha,
          protection: c.tagProtection ?? "none",
          held: tagHeld && hold,
          run: created.run.id,
        },
      }).catch(() => {});
    }
    if (created && c.pr) {
      await markPollSkipped(deps.db, scope, {
        ...draftMarker(cfg, c.pr, c.pr.draft === true),
        now,
      });
      await markLabelState(deps, cfg, scope, c.pr, now);
    }
    if (created && !hold) own.add(c);
    if (created) {
      result.created.push(created.run.id);
      result.superseded.push(...created.superseded.running);
      log(
        `poll ${repo}: ${hold ? "holding for approval" : "queued"} ${what} (${decision.class}), ${jobs.length} job(s)${
          created.superseded.runIds.length > 0
            ? `, superseded ${created.superseded.runIds.length} older run(s)`
            : ""
        }`,
      );
    }
  }
  if (pendingSkips.length > 0 && deps.onPathFiltered) {
    const clean = new Set<Candidate>(pendingSkips.map((p) => p.c));
    const cleanPrs = new Set(pendingSkips.flatMap((p) => (p.c.pr ? [p.c.pr.number] : [])));
    let open: PullRequest[] | undefined;
    for (const { c, info } of pendingSkips) {
      // Any other candidate on this sha (held, capped, refused, matched or already seen) or open
      // PR with this head that is not itself a posted-skip candidate blocks the skip.
      let blocked = candidates.some((o) => o.sha === c.sha && !clean.has(o));
      if (!blocked) {
        try {
          // Every open PR, untracked ones included: an unfiltered read of one page. A full page
          // may hide the PR on this sha, so it cannot be told and the skip is blocked.
          open ??= await deps.github.openPulls(repo);
          blocked =
            open.length >= 100 || open.some((p) => p.headSha === c.sha && !cleanPrs.has(p.number));
        } catch (err) {
          if (err instanceof RateLimited) throw err;
          blocked = true;
        }
      }
      if (blocked) {
        log(`poll ${repo}: path-filter checks for ${c.sha.slice(0, 7)} not posted: shared sha`);
        continue;
      }
      try {
        // Remembered first, so a post that fails half way still leaves a skip a later poll revokes.
        await markPollSkipped(deps.db, scope, {
          repo,
          workflowPath: cfg.workflow,
          event: SKIP_POSTED,
          sha: c.sha,
          now,
        });
        await deps.onPathFiltered(info);
      } catch (err) {
        log(`poll ${repo}: path-filter checks not posted: ${String(err)}`);
      }
    }
  }
  // A candidate that ends without a check of its own must not leave a skip as the only check of
  // that name on its sha: replace it with a pending one. The revoke is recorded as due first and
  // retried every poll until it succeeds, so a GitHub error cannot leave the skip standing.
  if (deps.onPathFilterRevoke) {
    const at = { repo, workflowPath: cfg.workflow };
    try {
      for (const c of candidates) {
        if (own.has(c) || inert.has(c) || pendingSkips.some((p) => p.c === c)) continue;
        if (await pollSeen(deps.db, scope, { ...at, event: SKIP_POSTED, sha: c.sha }))
          await markPollSkipped(deps.db, scope, { ...at, event: REVOKE_DUE, sha: c.sha, now });
      }
      for (const sha of await listPollMarkerShas(deps.db, scope, { ...at, event: REVOKE_DUE })) {
        try {
          await deps.onPathFilterRevoke({
            scope,
            repo,
            sha,
            checkScope: undefined,
            reason: "a later candidate on this commit has no check of its own",
            jobs: [],
          });
          await clearPollMarker(deps.db, scope, { ...at, event: REVOKE_DUE, sha });
        } catch (err) {
          if (err instanceof RateLimited) throw err;
          log(`poll ${repo}: path-filter skip not revoked, will retry: ${String(err)}`);
        }
      }
    } catch (err) {
      if (err instanceof RateLimited) throw err;
      log(`poll ${repo}: path-filter revoke failed: ${String(err)}`);
    }
  }
  // Approval by label: only on an approval-mode repo whose project set a label. Runs after this
  // poll's own runs exist, so a label can never approve a run made in the same poll.
  if (cfg.prMode === "approval") {
    const label = await effectivePrApprovalLabel(undefined, deps.db, scope.orgId, scope.projectId);
    // `human` means an enrolled approver's signed statement only: a label is not one.
    const human =
      label !== "" &&
      (await effectiveApproval(undefined, deps.db, scope.orgId, scope.projectId)) === "human";
    if (human)
      log(`poll ${repo}: pr_approval_label is ignored while untrusted_run_approval is human`);
    if (label !== "" && !human) {
      try {
        const released = await releaseLabelApprovals(
          {
            db: deps.db,
            github: deps.github,
            ...(deps.notices ? { notices: deps.notices } : {}),
            log,
            ...(deps.now ? { now: deps.now } : {}),
          },
          { repo, workflow: cfg.workflow },
          scope,
          label,
          await openPulls(),
        );
        if (released.length > 0) result.released = released;
      } catch (err) {
        if (err instanceof RateLimited) throw err;
        log(`poll ${repo}: label approval failed: ${String(err)}`);
      }
    }
  }
  return result;
}

export type { PollConfig };
