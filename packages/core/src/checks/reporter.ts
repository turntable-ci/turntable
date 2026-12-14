// Reports each job's result to the forge as a check run, from the scheduler's attempt events.
// A GitHub outage never blocks a run: reporting is queued per attempt, retried with backoff, and
// its failures are logged, never thrown into the scheduler.
import { type NetworkHealth, processNetwork } from "../network";
import { createHash } from "node:crypto";
import { redactString } from "@turntable/redact";
import { foldShardStates } from "@turntable/act-runner";
import type { Db } from "../db";
import {
  appendAudit,
  listBackfillAttempts,
  listAttemptsNeedingQueuedCheck,
  listSettledQueuedChecks,
  setAttemptCheckQueued,
  clearAttemptCheckQueued,
  getAttemptCheckQueued,
  forgetAttemptQueuedCheck,
  supersedeKind,
  settleBackfill,
  claimSkippedCheck,
  type DismissReason,
  queuedDismissal,
  dismissSkippedCheck,
  getAttemptCheckRun,
  getAttemptCheckRunId,
  getOrgById,
  listAttempts,
  listSteps,
  isRunSuperseded,
  listPrSummaryRuns,
  listJobs,
  listNewerCheckedJobs,
  listUnreportedSkips,
  listProjects,
  publicRunTarget,
  listRepos,
  releaseSkippedCheckClaim,
  setAttemptCheckRunId,
  type ChecksMode,
} from "../db/repos";
import { capExcerpt } from "../ops/failure-digest";
import { attemptAnnotations, toCheckAnnotation } from "../ops/annotations";
import { digestJob } from "../ops/definitions/failure-digest";
import {
  effectiveChecksMode,
  effectiveChecksSkipPathFiltered,
  effectivePrSummaryComment,
} from "../ops/setting-guard";
import type { PathFilteredWorkflow, QueueRefusal, QueueRefusalOutcome } from "../poll/ingest";
import { isTryRun } from "../run/try-run";
import type { SettingsRuntime } from "../settings/resolve";
import type { Claim } from "../db/repos";
import type { AttemptOutcome } from "../scheduler/types";
import { type CheckRunBody, type CheckRunsApi, CheckRunsError } from "./client";
import { type PrCommentsApi, PrCommentsError, renderPrSummary } from "./pr-summary";
import { PermissionNotAcceptedError } from "../github/app-auth";
import {
  type AttemptResult,
  checkName,
  checkScopeOf,
  classifyInfra,
  infraRetryLine,
  plain,
  refusalSentence,
  conclusionFor,
  NO_ATTEMPT_SKIP,
  skipReasonFor,
  RUNNING_TITLE,
  QUEUED_TITLE,
  SUPERSEDED_TITLE,
  summaryFor,
  titleFor,
} from "./mapping";

/** The slice of AppAuth the reporter needs. */
export interface TokenMinter {
  mint(
    installationId: string,
    scope: {
      repositories?: readonly string[];
      permissions?: Readonly<Record<string, "read" | "write">>;
    },
  ): Promise<{ token: string }>;
}

export type CheckReporterOptions = {
  db: Db;
  auth: TokenMinter;
  api: CheckRunsApi;
  /**
   * The pull request comments API for the optional summary comment (`pr_summary_comment`, #735).
   * Without it no comment is ever written.
   */
  comments?: PrCommentsApi | undefined;
  /** The GitHub App's id: the summary comment is only ever one this App made. */
  appId?: (() => Promise<string>) | undefined;
  /** Public base URL of this server, for `details_url`. Without it the link is omitted. */
  publicUrl?: string | undefined;
  /**
   * The settings runtime, so an environment or `turntable.toml` value of `checks_mode` locks the
   * mode. Without it the mode is the project's stored one, as before.
   */
  settings?: SettingsRuntime | undefined;
  /** Attempts per request before giving up. Default 5. */
  retries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** While degraded, posts wait for recovery (#698). Default: the process's own. */
  network?: NetworkHealth;
  /** The longest one post waits for the network to recover before its own retries. Default 30 min. */
  networkWaitMs?: number;
  log?: (message: string) => void;
  /** Least time between two step updates of one running job's check. Default 15 s (4 a minute). */
  progressIntervalMs?: number;
};

/** One running attempt whose check is kept current (#734). */
type ProgressEntry = {
  claim: Claim;
  nextAt: number;
  delay: number;
  /** The step list last posted, so an unchanged one is not posted again. */
  sent: string | undefined;
  busy: boolean;
};

export const PROGRESS_INTERVAL_MS = 15_000;
const PROGRESS_MAX_DELAY_MS = 120_000;

/** The digest excerpt in a summary is capped at this many bytes. */
export const SUMMARY_EXCERPT_BYTES = 1024;

/** Skipped jobs older than this are not looked for (a check on a week-old commit is moot). */
const SKIP_WINDOW_MS = 3 * 24 * 3600_000;
/**
 * A claim to post a skipped check is retaken after this long: its holder died before posting. It
 * is far longer than one post (a retried create takes seconds) so a live holder is not robbed.
 */
export const SKIP_CLAIM_TTL_MS = 5 * 60_000;
/** Most skipped attempts one sweep looks at. */
export const SKIP_BATCH = 200;

type PostTarget = {
  mode: Exclude<ChecksMode, "off">;
  token: string;
  repo: string;
  sha: string;
};

export class CheckReporter {
  readonly #o: CheckReporterOptions;
  readonly #chains = new Map<string, Promise<void>>();
  /** Summary updates queued and not yet started, by pull request. */
  readonly #summaryQueued = new Set<string>();
  /** The summary comment's id by pull request, so an update needs no listing. */
  readonly #commentIds = new Map<string, string>();
  #sweeping = false;
  /** Running attempts whose check shows the current step (#734), by attempt id. */
  readonly #progress = new Map<string, ProgressEntry>();
  #progressTimer: ReturnType<typeof setInterval> | undefined;
  /** A tick arrived during a sweep, which may have listed the skips before it: sweep again. */
  #resweep = false;

  constructor(o: CheckReporterOptions) {
    this.#o = o;
  }

  /** Called when an attempt starts, or is re-attached after a restart. */
  started(claim: Claim): void {
    // Tracked before the start post is queued, so a finished() that lands while it is queued or in
    // flight always wins: it untracks, and no progress update can follow the completion.
    this.#track(claim);
    this.#enqueue(chainKey(claim), () => this.#post(claim, undefined));
    this.#summarise(claim);
  }

  /** Called when an attempt has a result. */
  finished(claim: Claim, outcome: AttemptOutcome): void {
    // Progress updates stop first; one already queued sees the attempt is gone and posts nothing.
    this.#untrack(claim.attempt.id);
    // The time the job became terminal, so the log shows how long the check took to follow (#830).
    const terminalAt = (this.#o.now ?? Date.now)();
    this.#enqueue(chainKey(claim), () => this.#post(claim, outcome, terminalAt));
    this.#summarise(claim);
  }

  /**
   * Queues the update of the pull request's summary comment (#735). One chain per pull request,
   * so two jobs finishing together never both create it. Nothing happens unless the project
   * turned `pr_summary_comment` on and the run belongs to a pull request.
   */
  #summarise(claim: Claim): void {
    if (!this.#o.comments || !claim.run.prNumber || !claim.run.repo) return;
    const key = `summary:${claim.scope.projectId}:${claim.run.repo}#${claim.run.prNumber}`;
    // Coalesce: an update that has not started yet will read the database fresh when it does,
    // so a second one queued behind it adds nothing.
    if (this.#summaryQueued.has(key)) return;
    this.#summaryQueued.add(key);
    this.#enqueue(key, () => {
      this.#summaryQueued.delete(key);
      return this.#postSummary(claim, key);
    });
  }

  async #postSummary(claim: Claim, key: string): Promise<void> {
    const { db, comments } = this.#o;
    const { scope, run } = claim;
    if (!comments || !run.prNumber || !run.repo) return;
    // Shown for every project that turned the setting on, whatever its `checks_mode`: the
    // setting is an explicit opt-in to the comment.
    if (!(await effectivePrSummaryComment(this.#o.settings, db, scope.orgId, scope.projectId)))
      return;
    const repo = run.repo;
    const pr = run.prNumber;
    // The table holds the newest run of each workflow on the pull request's current commit.
    // An event of an older commit just repeats the current table, so a coalesced update never
    // drops the newer run's state.
    const runs = await listPrSummaryRuns(db, {
      orgId: scope.orgId,
      projectId: scope.projectId,
      repo,
      prNumber: pr,
    });
    const newest = runs[0];
    if (!newest) return;
    const [owner, name] = repo.split("/") as [string, string];
    const bound = (await listRepos(db, scope)).find(
      (r) => r.forge === "github" && r.owner === owner && r.repo === name,
    );
    if (!bound?.installationId) return;
    const installationId = bound.installationId;
    const jobs: { name: string; state: string; workflow: string }[] = [];
    for (const r of runs) {
      const workflow = r.workflowPath.split("/").pop() ?? r.workflowPath;
      for (const j of await listJobs(db, scope, r.id)) {
        jobs.push({
          name: checkName("live", j, checkScopeOf(r.plan)).replace(/^turntable \/ /, ""),
          state: j.state,
          workflow,
        });
      }
    }
    const body = renderPrSummary({
      jobs,
      runUrl: await this.#runUrl({ ...claim, run: newest }),
      sha: newest.sha ?? "",
    });
    const { token } = await this.#retry("mint token", () =>
      this.#o.auth.mint(installationId, {
        // One repository, and only the permission the comment needs.
        repositories: [name],
        permissions: { issues: "write" },
      }),
    );
    const appId = await this.#o.appId?.();
    const post = async (id: string): Promise<boolean> => {
      try {
        await this.#retry("update summary comment", () => comments.update(token, repo, id, body));
        return true;
      } catch (e) {
        // Deleted since it was remembered: look again.
        if (e instanceof PrCommentsError && e.status === 404) return false;
        throw e;
      }
    };
    // The comment id is remembered per pull request, so most updates need no listing at all.
    const cached = this.#commentIds.get(key);
    if (cached !== undefined && (await post(cached))) return;
    this.#commentIds.delete(key);
    const found = await this.#retry("find summary comment", () =>
      comments.find(token, repo, pr, appId),
    );
    const first = found[0];
    if (first !== undefined && (await post(first))) {
      this.#commentIds.set(key, first);
      return;
    }
    const made = await this.#retry("create summary comment", () =>
      comments.create(token, repo, pr, body),
    );
    // Another replica may have created one at the same time: keep the lowest id, delete the
    // rest, so every replica converges on the same single comment.
    const all = await this.#retry("find summary comment", () =>
      comments.find(token, repo, pr, appId),
    );
    const keep = all[0] ?? made;
    for (const id of all) {
      if (id === keep) continue;
      try {
        await this.#retry("delete summary comment", () => comments.remove(token, repo, id));
      } catch (e) {
        // Another replica already deleted it: the goal is met.
        if (!(e instanceof PrCommentsError && e.status === 404)) throw e;
      }
    }
    if (keep !== made) await post(keep);
    this.#commentIds.set(key, keep);
  }

  /** Starts progress updates for a running attempt. Shards share one check and are left alone. */
  #track(claim: Claim): void {
    if (shardGroup(claim.job.planned)) return;
    const id = claim.attempt.id;
    if (this.#progress.has(id)) return;
    const every = this.#o.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
    this.#progress.set(id, {
      claim,
      nextAt: (this.#o.now ?? Date.now)() + every,
      delay: every,
      sent: undefined,
      busy: false,
    });
    // A check every `every` ms at most, noticed within a fraction of that.
    this.#progressTimer ??= setInterval(
      () => void this.sweepProgress(),
      Math.max(10, Math.min(every, 5_000)),
    );
    (this.#progressTimer as { unref?: () => void }).unref?.();
  }

  #untrack(attemptId: string): void {
    this.#progress.delete(attemptId);
    if (this.#progress.size === 0 && this.#progressTimer !== undefined) {
      clearInterval(this.#progressTimer);
      this.#progressTimer = undefined;
    }
  }

  /**
   * Posts the current step to the check of every running attempt that is due: at most one update
   * per attempt per interval (4 a minute at the default), only when the step list changed, and
   * the interval doubles after any failed update (a rate limit among them), up to two minutes.
   * A failure is logged and never reaches the job.
   */
  async sweepProgress(): Promise<void> {
    const now = (this.#o.now ?? Date.now)();
    const due: Promise<void>[] = [];
    for (const [id, e] of this.#progress) {
      if (e.busy || now < e.nextAt) continue;
      e.busy = true;
      due.push(
        this.#enqueue(chainKey(e.claim), async () => {
          try {
            if (this.#progress.get(id) === e) await this.#postProgress(e);
          } catch (err) {
            e.delay = Math.min(e.delay * 2, PROGRESS_MAX_DELAY_MS);
            this.#log(`progress for ${id} not reported (${msg(err)}); next in ${e.delay}ms`);
          } finally {
            e.busy = false;
            e.nextAt = (this.#o.now ?? Date.now)() + e.delay;
          }
        }),
      );
    }
    await Promise.all(due);
  }

  async #postProgress(e: ProgressEntry): Promise<void> {
    const { db } = this.#o;
    const { scope, attempt } = e.claim;
    // Only a running attempt gets progress: one requeued, retried or finished by another path
    // (the scheduler does not always call finished()) stops here and is forgotten.
    const current = (await listAttempts(db, scope, e.claim.job.id)).find(
      (a) => a.id === attempt.id,
    );
    if (current?.state !== "running") {
      if (this.#progress.get(attempt.id) === e) this.#untrack(attempt.id);
      return;
    }
    const id = await getAttemptCheckRunId(db, scope, attempt.id);
    if (id === null) return;
    const steps = await listSteps(db, scope, attempt.id);
    const now = (this.#o.now ?? Date.now)();
    const view = progressView(steps, now);
    if (!view) return;
    const key = view.signature;
    if (key === e.sent) return;
    const target = await this.#target(e.claim);
    if (!target) return;
    const { mode, token, repo } = target;
    const runUrl = await this.#runUrl(e.claim);
    const body: CheckRunBody = {
      status: "in_progress",
      output: {
        title: `${RUNNING_TITLE(mode, e.claim.run.runName)}: ${view.headline}`,
        summary: [
          summaryRunning(mode, runUrl, await this.#retryOf(e.claim), e.claim.run.runName),
          view.list,
        ].join("\n\n"),
      },
    };
    // One try: a rate limit is not retried in place, it only lengthens the wait.
    await this.#o.api.update(token, repo, id, body);
    e.sent = key;
    e.delay = this.#o.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  }

  /**
   * Called at the end of every scheduler claim pass: posts a `skipped` check for each job the
   * scheduler resolved as skipped without an attempt. A tick during a sweep is not lost: the sweep runs once more when it ends.
   */
  tick(): void {
    if (this.#sweeping) {
      this.#resweep = true;
      return;
    }
    this.#sweeping = true;
    // The re-sweep loop is inside the one queued job, so idle() cannot see the chain empty
    // between the sweep that missed a skip and the one that posts it.
    void this.#enqueue("sweep:skipped", async () => {
      try {
        let more: boolean;
        do {
          this.#resweep = false;
          more = await this.sweepSkipped();
          await this.sweepQueued();
          await this.sweepBackfill();
        } while (more || this.#resweep);
      } finally {
        this.#sweeping = false;
      }
    });
  }

  /**
   * Posts one check run per job that ended skipped without an attempt (a false `if:`, a failed or
   * skipped need, every shard path-skipped), under the same checks-mode gate as every other check.
   * Idempotent: the check is created by external id and its id stored on the attempt, so a rerun
   * of the sweep or a reconcile never posts a second one for the same job. Two workers racing are
   * kept apart by an exclusive claim on the attempt (a conditional update): only its holder
   * posts, and a claim whose holder died expires after SKIP_CLAIM_TTL_MS and is retaken.
   *
   * Returns true when the batch was full and settled at least one attempt (posted or dismissed),
   * so more unreported skips may remain. Each such pass shrinks the backlog, so repeating it ends;
   * a full batch that settled nothing (all waiting, failing or dismissed) returns false.
   */
  async sweepSkipped(): Promise<boolean> {
    const now = (this.#o.now ?? Date.now)();
    const rows = await listUnreportedSkips(this.#o.db, {
      since: now - SKIP_WINDOW_MS,
      limit: SKIP_BATCH,
    });
    let settled = 0;
    for (const row of rows) {
      const scope = { orgId: row.attempt.orgId, projectId: row.attempt.projectId };
      const claim: Claim = { attempt: row.attempt, job: row.job, run: row.run, scope };
      // The shards of a job share one chain and one check, as for a job that ran.
      await this.#enqueue(chainKey(claim), async () => {
        // Nothing to post (checks off, no repo or App): persisted, so a restart does not re-sweep.
        const out = await this.#postSkipped(claim);
        if (typeof out === "object") {
          await dismissSkippedCheck(this.#o.db, scope, row.attempt.id, now, out.nothing);
        }
        if (out !== "waiting") settled++;
      });
    }
    return rows.length >= SKIP_BATCH && settled > 0;
  }

  /**
   * Posts the current state of each job marked by a checks-mode flip (#630): off to shadow or
   * live, or shadow to live. The marker is set in the database by the flip itself, for the latest
   * run per ref only, and is cleared once the job has its check, so a restart neither loses nor
   * repeats it. The post is the event path's own (`#post`), so the external ids are the same and
   * a later event for the job updates this check. An attempt that already has a check (its own
   * event posted it after the flip) only has its marker cleared. One audit entry per project and
   * sweep records what was posted.
   */
  async sweepBackfill(): Promise<void> {
    const rows = await listBackfillAttempts(this.#o.db, { limit: SKIP_BATCH });
    const tally = new Map<string, { scope: Claim["scope"]; posted: number; dismissed: number }>();
    for (const row of rows) {
      const scope = { orgId: row.attempt.orgId, projectId: row.attempt.projectId };
      const claim: Claim = { attempt: row.attempt, job: row.job, run: row.run, scope };
      await this.#enqueue(chainKey(claim), async () => {
        const { db } = this.#o;
        const now = (this.#o.now ?? Date.now)();
        const t = tally.get(scope.projectId) ?? { scope, posted: 0, dismissed: 0 };
        tally.set(scope.projectId, t);
        const gate = await this.#gate(claim);
        if ("reason" in gate) {
          await settleBackfill(db, scope, row.attempt.id, now, gate.reason);
          t.dismissed++;
          return;
        }
        const state = row.attempt.state;
        if ((await getAttemptCheckRunId(db, scope, row.attempt.id)) === null) {
          if (
            state === "success" ||
            state === "failure" ||
            state === "infra_error" ||
            state === "cancelled" ||
            state === "skipped"
          ) {
            await this.#post(claim, { state, reason: row.attempt.errorClass ?? "" });
            t.posted++;
          } else if (state !== "queued") {
            await this.#post(claim, undefined); // running: its own finish event completes it
            t.posted++;
          }
        }
        await settleBackfill(db, scope, row.attempt.id, now);
      });
    }
    for (const t of tally.values()) {
      if (t.posted === 0 && t.dismissed === 0) continue;
      const mode = await effectiveChecksMode(
        this.#o.settings,
        this.#o.db,
        t.scope.orgId,
        t.scope.projectId,
      );
      await appendAudit(this.#o.db, t.scope, {
        principalKind: "system",
        principalId: "checks-reporter",
        op: "checks_backfill",
        effect: "write",
        outcome: "ok",
        input: { mode, posted: t.posted, nothing_to_post: t.dismissed },
      }).catch((err) => this.#log(`checks backfill audit not written: ${msg(err)}`));
    }
  }

  /**
   * Posts a `queued` check for each attempt still waiting for a sandbox (#733), so a run held by
   * a cap or by capacity shows pending checks on the PR instead of nothing. The check uses the
   * same external id as the start event's, so the start moves it to `in_progress` and a restart
   * never creates a second one. Then completes the queued checks of attempts that settled without
   * ever starting (see `#closeQueued`).
   */
  async sweepQueued(): Promise<void> {
    const now = (this.#o.now ?? Date.now)();
    const since = now - SKIP_WINDOW_MS;
    // Gate results that are not a token (checks off, no binding...) are the same for every job of
    // a project and repo within one sweep: asked once.
    const nothing = new Map<string, DismissReason>();
    const rows = await listAttemptsNeedingQueuedCheck(this.#o.db, { since, limit: SKIP_BATCH });
    for (const row of rows) {
      const scope = { orgId: row.attempt.orgId, projectId: row.attempt.projectId };
      const claim: Claim = { attempt: row.attempt, job: row.job, run: row.run, scope };
      await this.#enqueue(chainKey(claim), () => this.#postQueued(claim, nothing));
    }
    const settled = await listSettledQueuedChecks(this.#o.db, { since, limit: SKIP_BATCH });
    for (const row of settled) {
      const scope = { orgId: row.attempt.orgId, projectId: row.attempt.projectId };
      const claim: Claim = { attempt: row.attempt, job: row.job, run: row.run, scope };
      await this.#enqueue(chainKey(claim), () => this.#closeQueued(claim, nothing));
    }
  }

  /**
   * Posts one `skipped` check per job of a workflow whose event matched but whose path filter
   * excluded the change (#729), so a required check resolves instead of waiting for a run that
   * will never exist. Only for a project that opted in (`checks_skip_path_filtered`) with checks
   * on, a repo bound through an installation, and the shared `skipped` words; shadow stays
   * neutral. Idempotent: the check is found by its external id, so a re-ingest never doubles it.
   * Returns how many checks were posted.
   */
  async postPathFiltered(info: PathFilteredWorkflow): Promise<number> {
    const { db } = this.#o;
    const { scope, repo, sha } = info;
    const mode: ChecksMode = await effectiveChecksMode(
      this.#o.settings,
      db,
      scope.orgId,
      scope.projectId,
    );
    if (mode === "off") return 0;
    if (
      !(await effectiveChecksSkipPathFiltered(this.#o.settings, db, scope.orgId, scope.projectId))
    )
      return 0;
    const [owner, name] = repo.split("/") as [string, string];
    const bound = (await listRepos(db, scope)).find(
      (r) => r.forge === "github" && r.owner === owner && r.repo === name,
    );
    if (!bound?.installationId || info.jobs.length === 0) return 0;
    const installationId = bound.installationId;
    const { token } = await this.#retry("mint token", () =>
      this.#o.auth.mint(installationId, {
        repositories: [name],
        permissions: { checks: "write" },
      }),
    );
    const at = new Date((this.#o.now ?? Date.now)()).toISOString();
    const reason = `the workflow's path filter excluded this change (${plain(info.reason, 200)})`;
    let posted = 0;
    for (const job of info.jobs) {
      const checkName_ = checkName(mode, job, info.checkScope);
      const externalId = `pathskip-${sha}-${checkName_}`;
      const body: CheckRunBody = {
        name: checkName_,
        head_sha: sha,
        external_id: externalId,
        status: "completed",
        conclusion: conclusionFor(mode, NO_ATTEMPT_SKIP),
        started_at: at,
        completed_at: at,
        output: {
          title: titleFor(mode, NO_ATTEMPT_SKIP),
          summary: summaryFor({
            mode,
            result: NO_ATTEMPT_SKIP,
            runUrl: undefined,
            skipReason: reason,
          }),
        },
      };
      await this.#locked(`${repo}@${sha}`, async () => {
        const found = await this.#retry("find check run", () =>
          this.#o.api.findByExternalId(token, repo, sha, checkName_, externalId),
        );
        if (found !== undefined) return;
        // Never shadow a real check of this name: the newest one may be what a ruleset reads.
        // An api that cannot tell posts nothing.
        const has = this.#o.api.hasCheckRun;
        if (!has || (await this.#retry("list check runs", () => has(token, repo, sha, checkName_))))
          return;
        await this.#retry("create check run", () => this.#o.api.create(token, repo, body));
        posted++;
      });
    }
    return posted;
  }

  /**
   * Posts one failing check on a merge queue group commit Turntable refused to run, naming the
   * reason, so the queue fails fast instead of waiting out GitHub's timeout. The name is fixed
   * (`turntable / merge queue`): job names of a refused group's workflow come from code nobody has
   * approved, so they are never published. Idempotent per (sha, reason). Nothing is posted with
   * checks off or for a repo with no installation binding. Returns `posted`, `exists` (this exact check is already there)
   * or `unavailable` (nothing could be posted).
   */
  async postQueueRefused(info: QueueRefusal): Promise<QueueRefusalOutcome> {
    const { db } = this.#o;
    const { scope, repo, sha } = info;
    const mode: ChecksMode = await effectiveChecksMode(
      this.#o.settings,
      db,
      scope.orgId,
      scope.projectId,
    );
    if (mode === "off") return "unavailable";
    const [owner, name] = repo.split("/") as [string, string];
    const bound = (await listRepos(db, scope)).find(
      (r) => r.forge === "github" && r.owner === owner && r.repo === name,
    );
    if (!bound?.installationId) return "unavailable";
    const installationId = bound.installationId;
    const { token } = await this.#retry("mint token", () =>
      this.#o.auth.mint(installationId, {
        repositories: [name],
        permissions: { checks: "write" },
      }),
    );
    const checkName_ = `${mode === "shadow" ? "shadow" : "turntable"} / merge queue`;
    const externalId = `queuerefused-${sha}-${createHash("sha256").update(info.reason).digest("hex").slice(0, 16)}`;
    const at = new Date((this.#o.now ?? Date.now)()).toISOString();
    let posted = false;
    await this.#locked(`${repo}@${sha}`, async () => {
      const found = await this.#retry("find check run", () =>
        this.#o.api.findByExternalId(token, repo, sha, checkName_, externalId),
      );
      if (found !== undefined) return;
      await this.#retry("create check run", () =>
        this.#o.api.create(token, repo, {
          name: checkName_,
          head_sha: sha,
          external_id: externalId,
          status: "completed",
          // Shadow mode never fails a commit; every other mode does.
          conclusion: mode === "shadow" ? "neutral" : "failure",
          started_at: at,
          completed_at: at,
          output: {
            title: "Not run: merge queue entry refused",
            summary: `Turntable did not run this merge queue commit: ${plain(info.reason, 300)}.`,
          },
        }),
      );
      posted = true;
    });
    return posted ? "posted" : "exists";
  }

  /**
   * Puts a pending check over a posted path-filter skip (#729). A candidate on the same commit
   * (held, capped, refused) has no check of its own, so the skip would satisfy a required check
   * for it. The pending check has the skip's name and is newer; a real check of that name replaces
   * it later. Nothing is posted when this commit has no skip of ours or the hold exists already.
   */
  async revokePathFiltered(info: PathFilteredWorkflow): Promise<number> {
    const { db } = this.#o;
    const { scope, repo, sha } = info;
    const [owner, name] = repo.split("/") as [string, string];
    const bound = (await listRepos(db, scope)).find(
      (r) => r.forge === "github" && r.owner === owner && r.repo === name,
    );
    const list = this.#o.api.listByExternalPrefix;
    if (!bound?.installationId || !list) return 0;
    const installationId = bound.installationId;
    const { token } = await this.#retry("mint token", () =>
      this.#o.auth.mint(installationId, {
        repositories: [name],
        permissions: { checks: "write" },
      }),
    );
    // The skips found on the commit itself, whatever mode or job list posted them: nothing is
    // recomputed, so a partial post or a mode change cannot strand one.
    const prefix = `pathskip-${sha}-`;
    const skips = await this.#retry("list check runs", () => list(token, repo, sha, prefix));
    let posted = 0;
    for (const skip of skips) {
      const checkName_ = skip.name;
      const holdId = `pathhold-${sha}-${checkName_}`;
      await this.#locked(`${repo}@${sha}`, async () => {
        const hold = await this.#retry("find check run", () =>
          this.#o.api.findByExternalId(token, repo, sha, checkName_, holdId),
        );
        if (hold !== undefined) return;
        await this.#retry("create check run", () =>
          this.#o.api.create(token, repo, {
            name: checkName_,
            head_sha: sha,
            external_id: holdId,
            status: "queued",
            output: {
              title: "Waiting for a run",
              summary:
                "An earlier skipped check on this commit was for a different change. This commit has another change that is waiting for a run or an approval, and this check stays pending until its run reports.",
            },
          }),
        );
        posted++;
      });
    }
    return posted;
  }

  /** The latest attempt of every job in this attempt's shard group, or just this attempt. */
  async #groupAttempts(claim: Claim): Promise<Claim["attempt"][]> {
    const { db } = this.#o;
    const { scope, run, job, attempt } = claim;
    const mine = shardGroup(job.planned);
    if (!mine) return [attempt];
    const out: Claim["attempt"][] = [];
    for (const j of await listJobs(db, scope, run.id)) {
      if (shardGroup(j.planned)?.id !== mine.id) continue;
      const a = (await listAttempts(db, scope, j.id)).at(-1);
      if (a) out.push(a);
    }
    return out.some((a) => a.id === attempt.id) ? out : [...out, attempt];
  }

  async #clearQueued(claim: Claim): Promise<void> {
    const ids = (await this.#groupAttempts(claim)).map((a) => a.id);
    await clearAttemptCheckQueued(this.#o.db, claim.scope, ids);
  }

  /** Posts the `queued` check of one waiting attempt. Nothing is persisted when it cannot. */
  async #postQueued(claim: Claim, nothing: Map<string, DismissReason>): Promise<void> {
    const { db } = this.#o;
    const { scope, run, job, attempt } = claim;
    if ((await getAttemptCheckRunId(db, scope, attempt.id)) !== null) return;
    // A newer run owns this sha's check names (#648).
    // Nothing to post: dismissed for good, so the row stops filling the sweep's batch.
    const dismiss = (reason: DismissReason): Promise<void> =>
      dismissSkippedCheck(db, scope, attempt.id, (this.#o.now ?? Date.now)(), reason);
    if (await isRunSuperseded(db, run)) return dismiss("superseded");
    const gateKey = `${scope.projectId}:${run.repo}`;
    // A gate reason that a later event can resolve (checks turned on, a repo bound) must not hide
    // the skipped check this job may still get, so it is stored as a queue-time dismissal.
    const gateDismiss = (reason: DismissReason): Promise<void> =>
      reason === "checks_off" || reason === "no_binding" || reason === "no_installation"
        ? dismiss(queuedDismissal(reason))
        : dismiss(reason);
    const known = nothing.get(gateKey);
    if (known !== undefined) return gateDismiss(known);
    const target = await this.#gate(claim);
    if ("reason" in target) {
      nothing.set(gateKey, target.reason);
      return gateDismiss(target.reason);
    }
    const { mode, token, repo, sha } = target;
    const mine = shardGroup(job.planned);
    const members = await this.#groupAttempts(claim);
    const now = (this.#o.now ?? Date.now)();
    if (mine) {
      // The shards share one check: a sibling that has it lends it.
      for (const a of members) {
        const lent = await getAttemptCheckRun(db, scope, a.id);
        if (lent === null) continue;
        // The borrowed check keeps the mode it was posted under, never the current one.
        await setAttemptCheckRunId(db, scope, attempt.id, lent.id, lent.mode);
        return;
      }
    }
    const externalId = mine ? `shards-${run.id}-${mine.id}` : attempt.id;
    const name = checkName(mode, job, checkScopeOf(run.plan));
    const runUrl = await this.#runUrl(claim);
    const body: CheckRunBody = {
      name,
      head_sha: sha,
      external_id: externalId,
      status: "queued",
      ...(runUrl ? { details_url: runUrl } : {}),
      output: {
        title: QUEUED_TITLE(mode, run.runName),
        summary: summaryQueued(mode, runUrl, run.runName),
      },
    };
    const made = await this.#locked(`${repo}@${sha}`, async () => {
      if (await this.#stale(claim, mode, name)) return undefined;
      // A check with this external id already exists (a worker died before it stored the id):
      // reuse it as it is, never move a running or finished check back to queued.
      const found = await this.#retry("find check run", () =>
        this.#o.api.findByExternalId(token, repo, sha, name, externalId),
      );
      if (found !== undefined) return { id: found, fresh: false };
      return {
        id: await this.#retry("create check run", () => this.#o.api.create(token, repo, body)),
        fresh: true,
      };
    });
    if (made === undefined) return;
    for (const a of members) {
      // A reused check (the stored id was lost) of a still-waiting attempt is a queued one too.
      if (a.state === "queued") {
        await setAttemptCheckQueued(db, scope, a.id, made.id, now, mode);
      } else if (a.id === attempt.id || (await getAttemptCheckRunId(db, scope, a.id)) === null) {
        await setAttemptCheckRunId(db, scope, a.id, made.id, mode);
      }
    }
  }

  /**
   * Completes a check still marked queued whose attempt settled without the event path doing it
   * (skipped or cancelled before it started, or superseded). The conclusion is the attempt's own,
   * except for a superseded run: its check completes as neutral, and only once a newer run holds a
   * check of the same name. Until then it stays queued, which gates a merge: a stale neutral or
   * skipped check must never be the newest one for a name and open a required check.
   */
  async #closeQueued(claim: Claim, nothing: Map<string, DismissReason>): Promise<void> {
    const { db } = this.#o;
    const { scope, run, job, attempt } = claim;
    const queued = await getAttemptCheckQueued(db, scope, attempt.id);
    if (queued === null) return; // the event path got there
    const id = await getAttemptCheckRunId(db, scope, attempt.id);
    if (id === null) return;
    if (!shardGroup(job.planned)) {
      // A retry inherited this check: it owns the check now, this attempt must not close it.
      const last = (await listAttempts(db, scope, job.id)).at(-1);
      if (
        last &&
        last.id !== attempt.id &&
        (await getAttemptCheckRunId(db, scope, last.id)) === id
      ) {
        await this.#clearQueued(claim);
        return;
      }
    }
    const gateKey = `${scope.projectId}:${run.repo}`;
    const known = nothing.get(gateKey);
    const target = known !== undefined ? { reason: known } : await this.#gate(claim);
    if ("reason" in target) {
      nothing.set(gateKey, target.reason);
      // Nothing can be posted (checks turned off, repo unbound): stop looking at it. The check
      // stays pending, which fails closed.
      await this.#clearQueued(claim);
      return;
    }
    const { mode, token, repo } = target;
    // The check carries another mode's name: close it, never reuse it (see #dropStaleQueued).
    if (queued.mode !== mode) {
      await this.#dropStaleQueued(claim, mode, token, repo);
      return;
    }
    const members = await this.#groupAttempts(claim);
    const terminal = ["success", "failure", "infra_error", "cancelled", "skipped"];
    if (!members.every((a) => terminal.includes(a.state))) return; // a shard still waits or runs
    const name = checkName(mode, job, checkScopeOf(run.plan));
    const kind = await supersedeKind(db, run);
    if (kind === "same_sha") {
      const newer = await listNewerCheckedJobs(db, run);
      // A holder covers this name only when its check provably carries this mode's name. An
      // unknown mode (a row from before the mode was stored) or another one (a live, shadow, live
      // flip) does not cover it, so this check stays queued (fails closed).
      const covers = newer.some(
        (n) => n.checkMode === mode && checkName(mode, n.job, checkScopeOf(n.run.plan)) === name,
      );
      if (!covers) return;
    }
    const result = (
      members.length > 1
        ? foldShardStates(members.map((a) => a.state))
        : (attempt.state as AttemptResult)
    ) as AttemptResult;
    const runUrl = await this.#runUrl(claim);
    // A job skipped without running says why, as the skipped-check path does.
    let skipReason: string | undefined;
    if (
      kind === "none" &&
      members.length === 1 &&
      attempt.state === "skipped" &&
      !attempt.startedAt
    ) {
      const all = await listJobs(db, scope, run.id);
      skipReason = skipReasonFor({
        errorClass: attempt.errorClass,
        needs: (JSON.parse(job.needs) as string[]).map((key) => {
          const dep = all.find((j) => j.jobKey === key);
          return { name: dep?.name ?? key, state: dep?.state ?? "missing" };
        }),
      });
    }
    const superseded = kind !== "none";
    const body: CheckRunBody = {
      status: "completed",
      // Same commit: a newer run holds the name, neutral is safe. Another commit (a concurrency
      // group across pushes): that commit can still be a PR head, so it must not pass.
      conclusion:
        kind === "same_sha"
          ? "neutral"
          : kind === "other_sha"
            ? "cancelled"
            : conclusionFor(mode, result),
      // Backdated to the queue time, so the old check stays older than the newer run's.
      completed_at: new Date(superseded ? queued.at : (this.#o.now ?? Date.now)()).toISOString(),
      ...(runUrl ? { details_url: runUrl } : {}),
      output: {
        title: superseded
          ? SUPERSEDED_TITLE(mode, run.runName)
          : titleFor(mode, result, false, run.runName),
        summary: superseded
          ? [
              kind === "same_sha"
                ? "A newer run of this workflow on the same commit replaced this one before it started."
                : "A newer run of this workflow on another commit cancelled this one before it started.",
              ...(runUrl ? [`[Open the run in Turntable](${runUrl})`] : []),
            ].join("\n\n")
          : summaryFor({ mode, result, runUrl, skipReason, runName: run.runName }),
      },
    };
    await this.#retry("update check run", () => this.#o.api.update(token, repo, id, body));
    await this.#clearQueued(claim);
  }

  /**
   * A check posted as `queued` carries the name of the mode it was posted under. When the mode
   * has changed since (a live to shadow flip, or the reverse), reusing it would end a
   * `turntable / <job>` check as neutral, or leave the new mode's name missing. Complete it as
   * `cancelled`, which passes nothing, forget it, and let the next post create the new one.
   */
  async #dropStaleQueued(
    claim: Claim,
    mode: Exclude<ChecksMode, "off">,
    token: string,
    repo: string,
  ): Promise<void> {
    const { db } = this.#o;
    const { scope, attempt, run } = claim;
    const queued = await getAttemptCheckQueued(db, scope, attempt.id);
    if (queued === null || queued.mode === mode) return;
    const id = await getAttemptCheckRunId(db, scope, attempt.id);
    if (id !== null) {
      const body: CheckRunBody = {
        status: "completed",
        conclusion: "cancelled",
        completed_at: new Date((this.#o.now ?? Date.now)()).toISOString(),
        output: {
          title: "Replaced: the checks mode changed",
          summary: `The project's checks mode changed while this job waited. A new check${
            run.runName ? ` for ${plain(run.runName, 200)}` : ""
          } is posted under the new mode's name.`,
        },
      };
      await this.#retry("update check run", () => this.#o.api.update(token, repo, id, body));
    }
    const ids = (await this.#groupAttempts(claim)).map((a) => a.id);
    await forgetAttemptQueuedCheck(db, scope, ids);
  }

  /** Resolves when everything queued so far has been attempted (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#chains.size > 0) await Promise.all(this.#chains.values());
  }

  /**
   * One attempt's requests run in order; different attempts do not wait for each other. The
   * shards of one split job share one chain, because they share one check.
   */
  #enqueue(attemptId: string, work: () => Promise<void>): Promise<void> {
    const prev = this.#chains.get(attemptId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        // A degraded network (#698): hold the post until it recovers, so it reaches GitHub once
        // instead of burning its retries inside the outage.
        await (this.#o.network ?? processNetwork).waitHealthy(this.#o.networkWaitMs ?? 30 * 60_000);
        return work();
      })
      .catch((err) => this.#log(`check run for ${attemptId} not reported: ${msg(err)}`))
      .finally(() => {
        if (this.#chains.get(attemptId) === next) this.#chains.delete(attemptId);
      });
    this.#chains.set(attemptId, next);
    return next;
  }

  #log(m: string): void {
    this.#o.log?.(m);
  }

  async #retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const max = this.#o.retries ?? 5;
    const sleep = this.#o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        // A refusal (4xx) is final; an outage, a rate limit or an unknown failure (a mint that
        // could not reach GitHub) is retried.
        const retryable =
          err instanceof PermissionNotAcceptedError
            ? false
            : err instanceof CheckRunsError || err instanceof PrCommentsError
              ? err.retryable
              : true;
        if (!retryable || attempt >= max) throw err;
        this.#log(`${what} failed (${msg(err)}); retry ${attempt} of ${max - 1}`);
        await sleep((this.#o.baseDelayMs ?? 1000) * 2 ** (attempt - 1));
      }
    }
  }

  /**
   * The checks-mode gate, shared by every post: the mode (nothing when off), the commit, and a
   * token minted for the one repository with `checks: write` only. Undefined when nothing is to
   * be posted (checks off, a local run, a repo not installed through the App).
   */
  async #target(claim: Claim): Promise<PostTarget | undefined> {
    const t = await this.#gate(claim);
    return "reason" in t ? undefined : t;
  }

  /** `#target`, with the reason when there is nothing to post. */
  async #gate(claim: Claim): Promise<PostTarget | { reason: DismissReason }> {
    const { db } = this.#o;
    const { scope, run } = claim;
    const mode: ChecksMode = await effectiveChecksMode(
      this.#o.settings,
      db,
      scope.orgId,
      scope.projectId,
    );
    if (mode === "off") return { reason: "checks_off" };
    if (!run.repo || !run.sha) return { reason: "local_run" }; // local runs and runs with no forge commit
    // A patch try run (#737) posts nothing to the forge, in any mode.
    if (isTryRun(run.plan)) return { reason: "local_run" };
    const [owner, name] = run.repo.split("/") as [string, string];
    const bound = (await listRepos(db, scope)).find(
      (r) => r.forge === "github" && r.owner === owner && r.repo === name,
    );
    if (!bound) return { reason: "no_binding" };
    // Not installed through the App: no token to mint.
    if (!bound.installationId) return { reason: "no_installation" };

    const installationId = bound.installationId;
    const { token } = await this.#retry("mint token", () =>
      this.#o.auth.mint(installationId, {
        // One repository, and only the permission this needs.
        repositories: [name],
        permissions: { checks: "write" },
      }),
    );
    return { mode, token, repo: run.repo, sha: run.sha };
  }

  /**
   * A `skipped` check for a job that ended skipped without running. For a split job the check is
   * the job's one shared check, posted once every shard is settled and all of them were skipped
   * (when a shard ran, the job already has its check and this shard just records it). Returns
   * `nothing` when there is nothing to post at all, so the sweep stops looking at it.
   */
  async #postSkipped(claim: Claim): Promise<"posted" | "waiting" | { nothing: DismissReason }> {
    const { db } = this.#o;
    const { scope, run, job, attempt } = claim;
    if ((await getAttemptCheckRunId(db, scope, attempt.id)) !== null) return "posted";
    // A newer run owns this sha's check names (#648): posting now could land after its checks.
    if (await isRunSuperseded(db, run)) return { nothing: "superseded" };
    const target = await this.#gate(claim);
    if ("reason" in target) return { nothing: target.reason };
    const all = await listJobs(db, scope, run.id);
    const mine = shardGroup(job.planned);
    const members = mine ? all.filter((j) => shardGroup(j.planned)?.id === mine.id) : [job];
    if (
      !members.every((j) =>
        ["success", "failure", "infra_error", "cancelled", "skipped"].includes(j.state),
      )
    )
      return "waiting";
    const latest = new Map<string, typeof attempt>();
    for (const m of members) {
      const a = (await listAttempts(db, scope, m.id)).at(-1);
      if (a) latest.set(m.id, a);
    }
    if (mine) {
      // A shard ran: the job's check exists (or its last shard makes it). This one joins it.
      for (const a of latest.values()) {
        const lent = await getAttemptCheckRun(db, scope, a.id);
        if (lent !== null) {
          await setAttemptCheckRunId(db, scope, attempt.id, lent.id, lent.mode);
          return "posted";
        }
      }
      if ([...latest.values()].some((a) => a.state !== "skipped" || a.startedAt !== null)) {
        return "waiting";
      }
    }
    // One claim per check: for a split job, on its lowest-id attempt, whichever shard we hold.
    const claimOn = [...latest.values()].map((a) => a.id).toSorted()[0] ?? attempt.id;
    const now = (this.#o.now ?? Date.now)();
    const claimedAt = await claimSkippedCheck(db, scope, claimOn, now, SKIP_CLAIM_TTL_MS);
    if (claimedAt === null) return "waiting";
    try {
      return await this.#postClaimed(claim, target, all, latest, mine);
    } catch (err) {
      await releaseSkippedCheckClaim(db, scope, claimOn, claimedAt).catch(() => {});
      throw err;
    }
  }

  /** Creates the skipped check; the caller holds the claim. */
  async #postClaimed(
    claim: Claim,
    target: PostTarget,
    all: Awaited<ReturnType<typeof listJobs>>,
    latest: Map<string, Claim["attempt"]>,
    mine: { id: string } | undefined,
  ): Promise<"posted" | { nothing: DismissReason }> {
    const { db } = this.#o;
    const { scope, run, job, attempt } = claim;
    const { mode, token } = target;
    const externalId = mine ? `shards-${run.id}-${mine.id}` : `skipped-${job.id}`;
    const name = checkName(mode, job, checkScopeOf(run.plan));
    const runUrl = await this.#runUrl(claim);
    const reason = skipReasonFor({
      errorClass: attempt.errorClass,
      needs: (JSON.parse(job.needs) as string[]).map((key) => {
        const dep = all.find((j) => j.jobKey === key);
        return { name: dep?.name ?? key, state: dep?.state ?? "missing" };
      }),
    });
    const at = new Date((this.#o.now ?? Date.now)()).toISOString();
    const id = await this.#create(claim, mode, token, target.repo, target.sha, externalId, name, {
      name,
      head_sha: target.sha,
      external_id: externalId,
      status: "completed",
      conclusion: conclusionFor(mode, NO_ATTEMPT_SKIP),
      started_at: at,
      completed_at: at,
      ...(runUrl ? { details_url: runUrl } : {}),
      output: {
        title: titleFor(mode, NO_ATTEMPT_SKIP, false, run.runName),
        summary: summaryFor({
          mode,
          result: NO_ATTEMPT_SKIP,
          runUrl,
          skipReason: reason,
          runName: run.runName,
        }),
      },
    });
    if (id === undefined) return { nothing: "superseded" };
    for (const a of latest.values()) await setAttemptCheckRunId(db, scope, a.id, id, mode);
    await setAttemptCheckRunId(db, scope, attempt.id, id, mode);
    return "posted";
  }

  /** The infra kind of the attempt this one retries (#517), or undefined: a first attempt or a rerun. */
  async #retryOf(claim: Claim): Promise<string | undefined> {
    const { attempt, scope, job } = claim;
    if (attempt.attempt < 2 || attempt.rerunReason !== null) return undefined;
    const prev = (await listAttempts(this.#o.db, scope, job.id)).find(
      (a) => a.attempt === attempt.attempt - 1,
    );
    return prev?.state === "infra_error" && prev.infraKind ? prev.infraKind : undefined;
  }

  async #post(
    claim: Claim,
    outcome: AttemptOutcome | undefined,
    terminalAt?: number,
  ): Promise<void> {
    const { db } = this.#o;
    const { scope, job, attempt } = claim;
    const target = await this.#target(claim);
    if (!target) return;
    const { mode, token, repo, sha } = target;
    const checkName_ = checkName(mode, job, checkScopeOf(claim.run.plan));
    const runUrl = await this.#runUrl(claim);
    await this.#dropStaleQueued(claim, mode, token, repo);
    let id = await getAttemptCheckRunId(db, scope, attempt.id);
    // A job the operator splits across sandboxes has ONE check, under the job's own name, shared
    // by its shards: made when the first shard starts, completed when the last one finishes.
    const group = shardGroup(job.planned) ? await this.#shardState(claim) : undefined;

    const retryOf = await this.#retryOf(claim);
    if (outcome === undefined) {
      // A retry after an infra failure (#517) inherits the first attempt's check: show the retry.
      if (id !== null && retryOf && !group) {
        const existing = id;
        const body: CheckRunBody = {
          status: "in_progress",
          output: {
            title: RUNNING_TITLE(mode, claim.run.runName),
            summary: summaryRunning(mode, runUrl, retryOf, claim.run.runName),
          },
        };
        await this.#retry("update check run", () =>
          this.#o.api.update(token, repo, existing, body),
        );
        await this.#clearQueued(claim);
        return;
      }
      // Started, or re-attached after a restart: the id already stored means it exists. A check
      // still marked queued (#733) moves to running now.
      if (id === null && group?.sharedId !== undefined) {
        await setAttemptCheckRunId(db, scope, attempt.id, group.sharedId, group.sharedMode);
        id = group.sharedId;
      }
      if (id !== null) {
        if ((await getAttemptCheckQueued(db, scope, attempt.id)) !== null) {
          const existing = id;
          const body: CheckRunBody = {
            status: "in_progress",
            started_at: new Date((this.#o.now ?? Date.now)()).toISOString(),
            output: {
              title: RUNNING_TITLE(mode, claim.run.runName),
              summary: summaryRunning(mode, runUrl, retryOf, claim.run.runName),
            },
          };
          await this.#retry("update check run", () =>
            this.#o.api.update(token, repo, existing, body),
          );
          await this.#clearQueued(claim);
        }
        return;
      }
      const made = await this.#create(
        claim,
        mode,
        token,
        repo,
        sha,
        group?.externalId ?? attempt.id,
        checkName_,
        {
          name: checkName_,
          head_sha: sha,
          status: "in_progress",
          started_at: new Date((this.#o.now ?? Date.now)()).toISOString(),
          external_id: group?.externalId ?? attempt.id,
          ...(runUrl ? { details_url: runUrl } : {}),
          output: {
            title: RUNNING_TITLE(mode, claim.run.runName),
            summary: summaryRunning(mode, runUrl, retryOf, claim.run.runName),
          },
        },
      );
      if (made !== undefined) await setAttemptCheckRunId(db, scope, attempt.id, made, mode);
      return;
    }

    if (group) {
      // Another shard is still going: the one check stays running. It is completed by the last.
      if (group.sharedId !== undefined && id === null)
        await setAttemptCheckRunId(db, scope, attempt.id, group.sharedId, group.sharedMode);
      if (!group.othersDone) return;
      id = id ?? group.sharedId ?? null;
    }
    const result = (
      group
        ? foldShardStates([...group.otherStates, outcome.state])
        : (outcome.state as AttemptResult)
    ) as AttemptResult;
    let failingStep: string | undefined;
    let excerpt: string | undefined;
    // An infrastructure error publishes only its classified reason: the excerpt of a sandbox that
    // failed says nothing about the code and may carry hosts and paths.
    if (result === "failure") {
      try {
        // For a split job: the first shard that failed (this one, if it did).
        const failed = group ? (group.failedJob ?? job) : job;
        const d = await digestJob(
          { db, scope },
          { id: failed.id, jobKey: failed.jobKey, state: result },
        );
        // Redacted again here (the digest already did) and then capped: nothing leaves unchecked.
        failingStep = d.step?.name === undefined ? undefined : redactString(d.step.name);
        if (d.excerpt) excerpt = capExcerpt(redactString(d.excerpt), SUMMARY_EXCERPT_BYTES).text;
      } catch (err) {
        this.#log(`failure digest for ${job.id} unavailable: ${msg(err)}`);
      }
    }
    let annotations: ReturnType<typeof toCheckAnnotation>[] = [];
    let retriedSteps: string[] = [];
    if (result === "failure" || result === "success") {
      try {
        const of = group ? (group.failedJob ?? job) : job;
        const latest = (await listAttempts(db, scope, of.id)).at(-1);
        if (latest) {
          retriedSteps = (await listSteps(db, scope, latest.id))
            .filter((st) => st.retries > 0)
            .map((st) => redactString(st.name));
        }
      } catch (err) {
        this.#log(`retried steps for ${job.id} unavailable: ${msg(err)}`);
      }
    }
    if (result === "failure" || result === "success") {
      try {
        const failed = group ? (group.failedJob ?? job) : job;
        const latest = (await listAttempts(db, scope, failed.id)).at(-1);
        if (latest) {
          annotations = (await attemptAnnotations({ db, scope }, latest.id)).map(toCheckAnnotation);
        }
      } catch (err) {
        this.#log(`annotations for ${job.id} unavailable: ${msg(err)}`);
      }
    }
    const body: CheckRunBody = {
      status: "completed",
      conclusion: conclusionFor(mode, result),
      completed_at: new Date((this.#o.now ?? Date.now)()).toISOString(),
      ...(runUrl ? { details_url: runUrl } : {}),
      output: {
        title: titleFor(
          mode,
          result,
          !group && result === "failure" && refusalSentence(outcome.reason) !== undefined,
          claim.run.runName,
        ),
        summary: summaryFor({
          mode,
          result,
          runUrl,
          runName: claim.run.runName,
          failingStep,
          retriedSteps,
          excerpt,
          infraClass: result === "infra_error" ? classifyInfra(outcome.reason) : undefined,
          retryOf,
          ...(!group && result === "failure" && refusalSentence(outcome.reason)
            ? { refusal: refusalSentence(outcome.reason) }
            : {}),
          ...(group
            ? {
                shards: [
                  ...group.lines,
                  `shard ${group.index + 1} of ${group.total}: ${outcome.state}`,
                ].toSorted(),
              }
            : {}),
        }),
        ...(annotations.length > 0 ? { annotations } : {}),
      },
    };
    if (id !== null) {
      const existing = id;
      try {
        await this.#retry("update check run", () =>
          this.#o.api.update(token, repo, existing, body),
        );
      } catch (err) {
        // GitHub refuses a malformed annotation with 422 and would leave the check in_progress:
        // post the conclusion without annotations.
        if (!(err instanceof CheckRunsError && err.status === 422 && annotations.length > 0)) {
          throw err;
        }
        this.#log(`annotations for ${job.id} refused (${msg(err)}); posting without them`);
        const { annotations: _dropped, ...output } = body.output!;
        await this.#retry("update check run", () =>
          this.#o.api.update(token, repo, existing, { ...body, output }),
        );
      }
      await this.#clearQueued(claim);
      this.#logLag(attempt.id, terminalAt);
      return;
    }
    // The start was never reported (an outage, a restart before it): create it completed.
    const made = await this.#create(
      claim,
      mode,
      token,
      repo,
      sha,
      group?.externalId ?? attempt.id,
      checkName_,
      {
        ...body,
        name: checkName_,
        head_sha: sha,
        external_id: group?.externalId ?? attempt.id,
      },
    );
    if (made !== undefined) await setAttemptCheckRunId(db, scope, attempt.id, made, mode);
    this.#logLag(attempt.id, terminalAt);
  }

  /** One line per completed check: how long after the job's terminal state it was completed. */
  #logLag(attemptId: string, terminalAt: number | undefined): void {
    if (terminalAt === undefined) return;
    const ms = Math.max(0, (this.#o.now ?? Date.now)() - terminalAt);
    this.#log(`check run for ${attemptId} completed ${ms}ms after the job finished`);
  }

  /**
   * Where the shards of this attempt's job stand: the check they share (if one exists), whether
   * every other shard is finished, their states, and one line per other shard. A rerun of one
   * shard, when all the others are finished, gets a check of its own.
   */
  async #shardState(claim: Claim): Promise<ShardState> {
    const { db } = this.#o;
    const { scope, run, job, attempt } = claim;
    const mine = shardGroup(job.planned)!;
    const all = await listJobs(db, scope, run.id);
    const others = all.filter((j) => j.id !== job.id && shardGroup(j.planned)?.id === mine.id);
    const terminal = ["success", "failure", "infra_error", "cancelled", "skipped"];
    const othersDone = others.every((j) => terminal.includes(j.state));
    let sharedId: string | undefined;
    let sharedMode: string | null = null;
    const lines: string[] = [];
    let failedJob: (typeof all)[number] | undefined;
    for (const o of others) {
      const attempts = await listAttempts(db, scope, o.id);
      const latest = attempts.at(-1);
      const lent = latest ? await getAttemptCheckRun(db, scope, latest.id) : null;
      if (lent !== null && sharedId === undefined) {
        sharedId = lent.id;
        sharedMode = lent.mode;
      }
      const g = shardGroup(o.planned)!;
      lines.push(`shard ${g.index + 1} of ${g.total}: ${o.state}`);
      if (o.state === "failure" && failedJob === undefined) failedJob = o;
    }
    // A rerun of a single shard (every other shard already finished): its own check.
    if (attempt.attempt > 1 && othersDone) sharedId = undefined;
    return {
      sharedId,
      sharedMode,
      externalId: attempt.attempt > 1 && othersDone ? attempt.id : `shards-${run.id}-${mine.id}`,
      othersDone,
      otherStates: others.map((j) => j.state),
      lines,
      index: mine.index,
      total: mine.total,
      ...(failedJob ? { failedJob } : {}),
    };
  }

  /**
   * Creates the check run once: an existing one with this attempt's external id (created by a
   * worker that died before it could store the id) is reused and brought up to date.
   */
  async #create(
    claim: Claim,
    mode: Exclude<ChecksMode, "off">,
    token: string,
    repo: string,
    sha: string,
    attemptId: string,
    name: string,
    body: CheckRunBody,
  ): Promise<string | undefined> {
    // One creator at a time per (repo, sha), with the staleness check inside the lock (#648): any
    // check a newer run creates comes after its run row exists, so it either waits behind this
    // create (and is then the most recent) or is seen by the check here.
    return this.#locked(`${repo}@${sha}`, async () => {
      if (await this.#stale(claim, mode, name)) return undefined;
      const found = await this.#retry("find check run", () =>
        this.#o.api.findByExternalId(token, repo, sha, name, attemptId),
      );
      // GitHub refuses a malformed annotation with 422: retry once without them.
      const send = async (b: CheckRunBody): Promise<string> => {
        const go = (x: CheckRunBody): Promise<string> =>
          found !== undefined
            ? this.#retry("update check run", () => this.#o.api.update(token, repo, found, x)).then(
                () => found,
              )
            : this.#retry("create check run", () => this.#o.api.create(token, repo, x));
        try {
          return await go(b);
        } catch (err) {
          if (!(err instanceof CheckRunsError && err.status === 422 && b.output?.annotations)) {
            throw err;
          }
          this.#log(`annotations for ${attemptId} refused (${msg(err)}); posting without them`);
          const { annotations: _dropped, ...output } = b.output;
          return go({ ...b, output });
        }
      };
      return send(body);
    });
  }

  /** True when this run was superseded, or a newer run on the sha already holds a check by this name. */
  async #stale(claim: Claim, mode: Exclude<ChecksMode, "off">, name: string): Promise<boolean> {
    const { db } = this.#o;
    if (await isRunSuperseded(db, claim.run)) return true;
    for (const n of await listNewerCheckedJobs(db, claim.run)) {
      if (checkName(mode, n.job, checkScopeOf(n.run.plan)) === name) return true;
    }
    return false;
  }

  readonly #locks = new Map<string, Promise<unknown>>();
  async #locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.catch(() => {});
    this.#locks.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    }
  }

  async #runUrl(claim: Claim): Promise<string | undefined> {
    const base = this.#o.publicUrl?.replace(/\/$/, "");
    if (!base) return undefined;
    const org = await getOrgById(this.#o.db, claim.scope.orgId);
    const project = (await listProjects(this.#o.db, claim.scope)).find(
      (p) => p.id === claim.scope.projectId,
    );
    if (!org || !project) return undefined;
    // A project that opted in to public runs (and whose repos are all public) links to the page
    // a contributor can open without signing in.
    const pub = (await publicRunTarget(this.#o.db, org.slug, project.slug)) ? "public/" : "";
    return `${base}/${pub}${encodeURIComponent(org.slug)}/${encodeURIComponent(project.slug)}/runs/${encodeURIComponent(claim.run.id)}`;
  }
}

function summaryQueued(
  mode: Exclude<ChecksMode, "off">,
  runUrl: string | undefined,
  runName?: string | null,
): string {
  const lines = [
    mode === "shadow"
      ? "This job is waiting for a sandbox. Turntable will run it as a shadow check: the result will be neutral."
      : "This job is waiting for a sandbox. Turntable will run it when capacity is free.",
  ];
  if (runName) lines.push(`**Run:** ${plain(runName, 200)}`);
  if (runUrl) lines.push(`[Open the run in Turntable](${runUrl})`);
  return lines.join("\n\n");
}

function summaryRunning(
  mode: Exclude<ChecksMode, "off">,
  runUrl: string | undefined,
  retryOf?: string,
  runName?: string | null,
): string {
  const lines = [
    mode === "shadow"
      ? "Turntable is running this job as a shadow check: the result will be neutral."
      : "Turntable is running this job.",
  ];
  if (runName) lines.push(`**Run:** ${plain(runName, 200)}`);
  const retry = infraRetryLine(retryOf);
  if (retry) lines.push(retry);
  if (runUrl) lines.push(`[Open the run in Turntable](${runUrl})`);
  return lines.join("\n\n");
}

type StepRow = {
  name: string;
  stage: string;
  stepIndex: number;
  result: string | null;
  startedAt: number | null;
};

/** The headline, tick list and change key of a running attempt's steps; undefined with no steps. */
export function progressView(
  steps: readonly StepRow[],
  now: number,
): { headline: string; list: string; signature: string } | undefined {
  if (steps.length === 0) return undefined;
  const rows = steps.slice(0, 100);
  let cur = rows.findIndex((r) => r.result === null && r.startedAt !== null);
  if (cur < 0) cur = rows.findIndex((r) => r.result === null);
  if (cur < 0) cur = rows.length - 1;
  const mark = (r: StepRow, i: number): string =>
    r.result === "success"
      ? "✅"
      : r.result === "failure"
        ? "❌"
        : r.result === "skipped" || r.result === "cancelled"
          ? "⏭️"
          : i === cur
            ? "▶️"
            : "⬜";
  const label = (r: StepRow): string => plain(redactString(r.name), 80);
  const here = rows[cur]!;
  const elapsed =
    here.startedAt === null ? "" : `, ${Math.max(0, Math.round((now - here.startedAt) / 1000))}s`;
  const headline = `step ${cur + 1} of ${rows.length}`;
  const list = [
    `**Step ${cur + 1} of ${rows.length}:** ${label(here)}${elapsed}`,
    ...rows.map((r, i) => `- ${mark(r, i)} ${label(r)}`),
  ].join("\n");
  const signature = rows
    .map((r, i) => `${i === cur ? ">" : ""}${r.name}:${r.result ?? ""}`)
    .join("|");
  return { headline, list, signature };
}

type ShardState = {
  sharedId: string | undefined;
  sharedMode: string | null;
  externalId: string;
  othersDone: boolean;
  otherStates: string[];
  lines: string[];
  index: number;
  total: number;
  failedJob?: { id: string; jobKey: string };
};

/** The workflow job id and shard of a job row's stored plan, when it is a shard. */
function shardGroup(
  planned: string | null,
): { id: string; index: number; total: number } | undefined {
  if (!planned) return undefined;
  try {
    const p = JSON.parse(planned) as { id?: unknown; shard?: { index?: unknown; total?: unknown } };
    return typeof p.id === "string" &&
      typeof p.shard?.index === "number" &&
      typeof p.shard.total === "number"
      ? { id: p.id, index: p.shard.index, total: p.shard.total }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The shards of one job share a chain (and a check); every other attempt has its own. */
const chainKey = (c: Claim): string => {
  const g = shardGroup(c.job.planned);
  return g ? `shards:${c.run.id}:${g.id}` : c.attempt.id;
};

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
