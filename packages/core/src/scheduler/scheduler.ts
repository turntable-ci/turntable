import { randomUUID } from "node:crypto";
import { type InfraKind, isRetryableInfra, retryableAfterSteps } from "@turntable/act-runner";
import { type Db, onAttemptsCancelled } from "../db";
import { isCreateTimeout, isSandboxLostMessage } from "./create-stats";
import {
  addCut,
  allProjectRefs,
  getOrgById,
  getProject,
  projectsWithCaps,
  projectsWithQueued,
  appendLogFenced,
  type Claim,
  claimNextAttempt,
  earlierInfraReason,
  listAttempts,
  CREATE_TIMEOUT_MAX_WAIT_MS,
  createTimeoutWaitSpent,
  CREATE_TIMEOUT_REQUEUE,
  NETWORK_REQUEUE,
  sinceLastRerun,
  attemptRanNothing,
  requeuePreSandbox,
  CONTROLLER_LOST,
  finishAttempt,
  getAttempt,
  getRun,
  handOffAttempt,
  heartbeatAttempt,
  ifLeaseHeld,
  isAdoptable,
  clearDrainCut,
  isSetupPhase,
  markDrainCut,
  markWaiting,
  isDefaultBranchPush,
  attemptHasStartedSteps,
  DRAIN_CUT,
  type Readiness,
  recordExec,
  recordLateSandbox,
  recordLateSandboxDestroyed,
  recordLogCheckpoint,
  recordPlan,
  recordCapacityWait,
  recordTrustClass,
  DRAIN_CUT_NOT_RETRIED,
  requeueInfraFailureOnce,
  requeueLostAttemptOnce,
  resetAttemptOutput,
  truncateAttemptOutput,
  upsertStep,
  updateAttempt,
  type Job,
  type Run,
} from "../db/repos";
import { type NetworkHealth, processNetwork } from "../network";
import { effectiveChecksMode } from "../ops/setting-guard";
import { ambientSettings } from "../settings/ambient";
import { appendEvent } from "../db/repos/events";
import { PHASE_NAMES, phasesOf } from "./phase-timing";
import {
  slowPhaseAlertSecondsSetting,
  preemptMaxPerJobSetting,
  preemptWindowMinutesSetting,
  reservedSlotsNewRunsSetting,
} from "../settings/definitions";
import { LiveLimits } from "./live-limits";
import { resolveSetting, type SettingsRuntime } from "../settings/resolve";
import { type ErrorDetail, errorDetailOf } from "./error-detail";
import { type DrainState, processDrain } from "./drain";
import { workflowReadiness } from "./workflow-readiness";
import { DETACHED } from "../run/job-exec";
import type {
  AttemptContext,
  AttemptObserver,
  AttemptOutcome,
  AttemptRunner,
  AttemptStore,
  ProviderResolver,
} from "./types";

export type SchedulerOptions = {
  db: Db;
  runner: AttemptRunner;
  providers: ProviderResolver;
  /** Names the row an attempt's recorded provider belongs to (a pre-rows kind name is `default`). */
  rowName?: (name: string) => string;
  /** The kind of a provider row, recorded on the attempt when it starts so its usage is priced by it. */
  kindOf?: (name: string) => string | undefined;
  /**
   * Picks the provider row a NEW attempt's sandbox is created on (#906). Absent: the name the
   * attempt carries. A refusal fails the attempt closed with its reason; a resumed attempt keeps
   * the row it started on.
   */
  route?: (
    scope: {
      orgId: string;
      projectId: string;
    },
    job: { job: Job; run: Run },
  ) => Promise<{ ok: true; name: string } | { ok: false; reason: string }>;
  /** Unique per worker process. Default: a random id. */
  owner?: string;
  /** How long a claim lasts without a heartbeat. Default 30 s. */
  leaseMs?: number;
  /** Heartbeat interval. Default a third of the lease. */
  heartbeatMs?: number;
  /** How often an idle scheduler looks for work. Default 1 s. */
  pollMs?: number;
  /** Fixes the global cap (`turntable run`, tests). Default: the live `scheduler_global_cap` setting (#661). */
  globalCap?: number;
  /** Fixes the per-org cap. Default: the live `scheduler_org_cap` setting. */
  perOrgCap?: number;
  /** The live limits, shared with the provider's create-time hook. Default: its own. */
  limits?: LiveLimits;
  /** Decides when a queued job may run and what becomes of dependents of a failed one. */
  readiness?: Readiness;
  /** Told when attempts start and finish (check runs). Never awaited; its errors are logged. */
  observer?: AttemptObserver;
  /**
   * Called with a run's id once the run has reached a terminal state (success, failure, cancelled,
   * infra_error), after an attempt of it finished here: frees what is kept for the run (shared
   * checkouts). Never awaited; its errors are logged.
   */
  onRunFinished?: (runId: string) => void;
  /** Run only this run's attempts (see ClaimOptions.onlyRun): `turntable run`'s own scheduler. */
  onlyRun?: string;
  /** The settings layers (env, `turntable.toml`): where the preemption limits come from. Default: the process's own (`ambientSettings`). */
  settings?: SettingsRuntime;
  /** While draining it claims nothing (#446). Default: the process's own (`processDrain`). */
  drain?: DrainState;
  /** While degraded it claims nothing and requeues pre-sandbox failures (#698). Default: the process's own. */
  network?: NetworkHealth;
  /** Wait before an infra retry (#517) starts its new attempt. Default 10 s. */
  infraRetryBackoffMs?: number;
  /** Total wait a job gets for sandbox create timeouts before it ends `infra_error` (#814). Default 10 min. */
  createTimeoutMaxWaitMs?: number;
  now?: () => number;
  log?: (message: string) => void;
};

/** The longest an infra retry waits for a forge's rate limit to reset (#621). */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * How long before its lease ends, by its own clock, a controller stops using an attempt's
 * credentials (#789): room for the clocks of two controllers to differ. A tenth of the lease when
 * that is less.
 */
export const LEASE_GUARD_MARGIN_MS = 2_000;

/** The fixed wait before an infra retry (#517). */
export const INFRA_RETRY_BACKOFF_MS = 10_000;

/** The longest single backoff before a create-timeout requeue (#814). */
const MAX_CREATE_BACKOFF_MS = 60_000;

const fmtWait = (ms: number): string =>
  ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;

/** What the scheduler records when a runner throws or returns nonsense. */
const infra = (reason: string, infraKind?: InfraKind, cause?: unknown): AttemptOutcome => {
  const d = errorDetailOf(cause);
  return {
    state: "infra_error",
    reason,
    ...(infraKind ? { infraKind } : {}),
    ...(d.name ? { errorName: d.name } : {}),
    ...(d.code ? { errorCode: d.code } : {}),
  };
};

const detailOf = (o: AttemptOutcome): { errorDetail?: ErrorDetail } =>
  o.errorName || o.errorCode
    ? {
        errorDetail: {
          ...(o.errorName ? { name: o.errorName } : {}),
          ...(o.errorCode ? { code: o.errorCode } : {}),
        },
      }
    : {};

/**
 * Claims queued attempts and runs them through the runner, within the global and per-org caps.
 * It keeps each lease alive with heartbeats and records the outcome fenced by the lease. A
 * worker that dies stops heartbeating; the reconciler resolves what it left behind.
 */
export class Scheduler {
  readonly owner: string;
  readonly #o: Required<
    Omit<
      SchedulerOptions,
      | "owner"
      | "route"
      | "rowName"
      | "kindOf"
      | "log"
      | "readiness"
      | "onlyRun"
      | "observer"
      | "onRunFinished"
      | "settings"
      | "drain"
      | "network"
      | "globalCap"
      | "perOrgCap"
      | "limits"
    >
  > & {
    globalCap?: number | undefined;
    perOrgCap?: number | undefined;
    limits: LiveLimits;
    observer?: AttemptObserver | undefined;
    onRunFinished?: ((runId: string) => void) | undefined;
    onlyRun?: string | undefined;
    route?: SchedulerOptions["route"];
    rowName?: SchedulerOptions["rowName"];
    kindOf?: SchedulerOptions["kindOf"];
    settings?: SettingsRuntime | undefined;
    log: (message: string) => void;
    readiness: Readiness;
    drain: DrainState;
    network: NetworkHealth;
  };
  readonly #active = new Map<
    string,
    {
      controller: AbortController;
      /** Hand-off (#761): stops the runner without touching the exec, sandbox or token. */
      detach: AbortController;
      done: Promise<void>;
      /** Resolves once no heartbeat write is in flight: a late one must not undo a hand-off. */
      heartbeatIdle: () => Promise<void>;
      scope: Claim["scope"];
      /** The run's event and ref, for the ref-aware drain cut (#784). */
      run: { event: string; ref: string };
    }
  >();
  /** Attempts being handed off to the next controller (#761): no outcome is recorded for them. */
  readonly #handingOff = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #wake: (() => void) | undefined;
  readonly #unsubscribe: () => void;

  constructor(o: SchedulerOptions) {
    this.owner = o.owner ?? `worker-${randomUUID()}`;
    // A manual cancel (or supersession) of a run with attempts running here stops them at once.
    this.#unsubscribe = onAttemptsCancelled((attempts) =>
      this.abort(attempts.map((a) => a.attemptId)),
    );
    const leaseMs = o.leaseMs ?? 30_000;
    this.#o = {
      db: o.db,
      runner: o.runner,
      providers: o.providers,
      ...(o.route ? { route: o.route } : {}),
      ...(o.rowName ? { rowName: o.rowName } : {}),
      ...(o.kindOf ? { kindOf: o.kindOf } : {}),
      leaseMs,
      heartbeatMs: o.heartbeatMs ?? Math.max(1, Math.floor(leaseMs / 3)),
      pollMs: o.pollMs ?? 1000,
      globalCap: o.globalCap,
      perOrgCap: o.perOrgCap,
      limits: o.limits ?? new LiveLimits(o.db, () => o.settings ?? ambientSettings()),
      readiness: o.readiness ?? workflowReadiness,
      onlyRun: o.onlyRun,
      settings: o.settings,
      observer: o.observer,
      onRunFinished: o.onRunFinished,
      drain: o.drain ?? processDrain,
      network: o.network ?? processNetwork,
      infraRetryBackoffMs: o.infraRetryBackoffMs ?? INFRA_RETRY_BACKOFF_MS,
      createTimeoutMaxWaitMs: o.createTimeoutMaxWaitMs ?? CREATE_TIMEOUT_MAX_WAIT_MS,
      now: o.now ?? Date.now,
      log: o.log ?? (() => {}),
    };
    this.#o.drain.trackRunning(() => this.#active.size);
    this.#o.drain.trackShadowCutter((mode) => this.cutShadow(mode));
  }

  /** Attempts a drain is cutting (#480): their runner is stopped and the job requeued once. */
  readonly #cutting = new Map<string, "cut" | "requeue" | "requeue_repeat">();

  /**
   * Drain `shadow: "cancel"` (#480): for each running attempt of a project whose checks mode is
   * not `live`, marks it cut by the drain (the same mark #448's timeout uses) and stops its runner,
   * which destroys the sandbox like a supersede does. The attempt ends as an infra retry (see
   * `#launch`), never a job failure. Live projects' attempts are left to finish. Returns the count.
   *
   * `cut_branches` (#784): an attempt on a ref other than the project's default branch is cut (it
   * ends cancelled, reason `drain_cut`, no requeue). A default-branch push attempt with no step
   * started is requeued, as `cancel` does but without the one-requeue limit; one with steps started
   * is waited for (left running, counted in the drain's wait).
   */
  async cutShadow(mode: "cancel" | "cut_branches" = "cancel"): Promise<number> {
    let n = 0;
    for (const [id, a] of [...this.#active.entries()]) {
      if (this.#cutting.has(id)) continue;
      try {
        if (
          (await effectiveChecksMode(
            this.#o.settings ?? ambientSettings(),
            this.#o.db,
            a.scope.orgId,
            a.scope.projectId,
          )) === "live"
        )
          continue;
        let how: "cut" | "requeue" | "requeue_repeat" = "requeue";
        if (mode === "cut_branches") {
          if (await isDefaultBranchPush(this.#o.db, a.scope, a.run)) {
            // A default-branch push with steps started is waited for: it stays running and counts
            // in the drain's wait, never cut and never an infra_error. Before any step, requeue.
            if (await attemptHasStartedSteps(this.#o.db, a.scope, id)) continue;
            how = "requeue_repeat";
          } else how = "cut";
        }
        if (!(await markDrainCut(this.#o.db, a.scope, id, this.owner))) continue;
        this.#cutting.set(id, how);
      } catch (err) {
        this.#o.log(`could not cut ${id} for the drain: ${String(err)}`);
        continue;
      }
      a.controller.abort("drain_cut");
      n++;
    }
    return n;
  }

  #limit: { at: number; value: { max: number; windowMs: number } } | undefined;

  /** The anti-thrash limits (#355), read through the settings and kept a few seconds. */
  async #preemptLimit(now: number): Promise<{ max: number; windowMs: number }> {
    const rt = this.#o.settings ?? ambientSettings();
    if (this.#limit && Math.abs(now - this.#limit.at) < 5_000) return this.#limit.value;
    const max = (await resolveSetting(rt, this.#o.db, preemptMaxPerJobSetting.key)).value;
    const minutes = (await resolveSetting(rt, this.#o.db, preemptWindowMinutesSetting.key)).value;
    const value = { max: max as number, windowMs: (minutes as number) * 60_000 };
    this.#limit = { at: now, value };
    return value;
  }

  /**
   * Raises an `attempt.slow_phase` event for each phase just recorded that ran past the
   * `slow_phase_alert_seconds` setting (#1032). Never fails the attempt.
   */
  async #alertSlowPhases(
    scope: Claim["scope"],
    attempt: { id: string; jobId: string },
    where: {
      checkoutMs?: number | undefined;
      resolveMs?: number | undefined;
      providerCreateMs?: number | undefined;
      uploadMs?: number | undefined;
      setupMs?: number | undefined;
    },
  ): Promise<void> {
    try {
      const phases = phasesOf({
        checkoutMs: where.checkoutMs ?? null,
        resolveMs: where.resolveMs ?? null,
        providerCreateMs: where.providerCreateMs ?? null,
        uploadMs: where.uploadMs ?? null,
        setupMs: where.setupMs ?? null,
      });
      if (PHASE_NAMES.every((n) => phases[`${n}_ms`] === null)) return;
      const secs = (
        await resolveSetting(
          this.#o.settings ?? ambientSettings(),
          this.#o.db,
          slowPhaseAlertSecondsSetting.key,
        )
      ).value as number;
      for (const name of PHASE_NAMES) {
        const ms = phases[`${name}_ms`];
        if (ms === null || secs <= 0 || ms < secs * 1000) continue;
        await appendEvent(this.#o.db, scope, {
          type: "attempt.slow_phase",
          jobId: attempt.jobId,
          attemptId: attempt.id,
          payload: { phase: name, ms, threshold_seconds: secs },
        });
      }
    } catch {
      // an alert is never a reason to fail the attempt
    }
  }

  #reserve: { at: number; value: Map<string, number> } | undefined;

  /**
   * The new-run reserve (#821) of each project with a cap, resolved through the settings so a
   * TOML value applies as it is shown. Kept a few seconds.
   */
  async #reserveSlots(now: number): Promise<Map<string, number>> {
    if (this.#reserve && Math.abs(now - this.#reserve.at) < 5_000) return this.#reserve.value;
    const rt = this.#o.settings ?? ambientSettings();
    const db = this.#o.db;
    const value = new Map<string, number>();
    // Only projects with queued work can hold a reserve; an empty queue costs one query.
    const queued = await projectsWithQueued(db);
    if (queued.size === 0) {
      this.#reserve = { at: now, value };
      return value;
    }
    const refs = new Map((await allProjectRefs(db)).map((r) => [r.id, r.orgId]));
    for (const projectId of (await projectsWithCaps(db)).keys()) {
      if (!queued.has(projectId)) continue;
      const orgId = refs.get(projectId);
      if (!orgId) continue;
      const org = await getOrgById(db, orgId);
      const project = await getProject(db, { orgId, projectId }, projectId);
      const subject = {
        orgId,
        projectId,
        ...(org ? { orgSlug: org.slug } : {}),
        ...(project ? { projectSlug: project.slug } : {}),
      };
      value.set(
        projectId,
        (await resolveSetting(rt, db, reservedSlotsNewRunsSetting.key, subject)).value as number,
      );
    }
    this.#reserve = { at: now, value };
    return value;
  }

  /** Attempts this worker is running right now. */
  get activeCount(): number {
    return this.#active.size;
  }

  /**
   * Claims as many attempts as the caps allow and starts them. Returns how many it started.
   * Safe to call concurrently with other workers and other calls.
   */
  async tick(): Promise<number> {
    let started = 0;
    for (;;) {
      // Draining: nothing new starts. Queued work stays queued; running attempts carry on.
      if (this.#o.drain.draining) {
        // Say why they wait (#775); a no-op once every queued attempt already says so.
        await markWaiting(this.#o.db, {
          reason: "drain",
          now: this.#o.now(),
          onlyRun: this.#o.onlyRun,
        }).catch((err) => this.#o.log(`could not mark the queue as draining: ${String(err)}`));
        return started;
      }
      // Degraded network (#698): nothing is claimed; the queue waits and resumes in order.
      if (this.#o.network.degraded) return started;
      const now = this.#o.now();
      // Read at every claim (cached for seconds): a raised cap applies to the next one, a lowered
      // one holds new claims and never touches what is running.
      const live = await this.#o.limits.read(now);
      const claim = await claimNextAttempt(this.#o.db, {
        owner: this.owner,
        leaseMs: this.#o.leaseMs,
        now,
        preemptLimit: await this.#preemptLimit(now),
        reserve: await this.#reserveSlots(now),
        globalCap: this.#o.globalCap ?? live.globalCap,
        perOrgCap: this.#o.perOrgCap ?? live.orgCap,
        quotaCacheMs: 5_000,
        readiness: this.#o.readiness,
        ...(this.#o.onlyRun ? { onlyRun: this.#o.onlyRun } : {}),
      });
      if (!claim) {
        this.#notify((o) => o.tick?.());
        return started;
      }
      this.#launch(claim);
      started++;
    }
  }

  /** Runs the claim loop until `stop`. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    const loop = async (): Promise<void> => {
      if (!this.#running) return;
      try {
        await this.tick();
      } catch (err) {
        this.#o.log(`scheduler tick failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!this.#running) return;
      this.#timer = setTimeout(() => void loop(), this.#o.pollMs);
      this.#wake = () => {
        clearTimeout(this.#timer);
        void loop();
      };
    };
    void loop();
  }

  /** Wakes an idle loop now (a new attempt was queued in this process). */
  nudge(): void {
    this.#wake?.();
  }

  /**
   * Stops claiming. With `abort`, running attempts are told to stop (their sandboxes are
   * destroyed and they end as cancelled or infra_error); without it, waits for them to finish.
   */
  async stop(opts: { abort?: boolean } = {}): Promise<void> {
    this.#running = false;
    this.#unsubscribe();
    clearTimeout(this.#timer);
    if (opts.abort) for (const a of this.#active.values()) a.controller.abort("scheduler stopping");
    await Promise.all([...this.#active.values()].map((a) => a.done));
  }

  /**
   * Hands every running attempt that another controller can re-attach to over to it (#761): act
   * runs in a live sandbox (its exec is recorded) and the attempt holds no credential only this
   * process has. For each, the runner stops watching (the exec keeps running, the sandbox stays,
   * the log ends at its last checkpoint), then the lease is expired and the attempt marked cut by
   * the drain in one fenced write, so the next reconcile takes it over at once with no wait for
   * the lease. Attempts in other phases are left running. Returns how many were handed off.
   */
  async handoff(): Promise<number> {
    let n = 0;
    for (const [id, a] of [...this.#active.entries()]) {
      if (this.#handingOff.has(id) || this.#cutting.has(id)) continue;
      try {
        const row = await getAttempt(this.#o.db, a.scope, id);
        if (!row || !isAdoptable(row)) continue;
      } catch (err) {
        this.#o.log(`could not read ${id} for the hand-off: ${String(err)}`);
        continue;
      }
      this.#handingOff.add(id);
      a.detach.abort("handoff");
      await a.done;
      // A heartbeat started before the detach may still be writing; it would push the lease out
      // past the hand-off, so wait for it to settle first.
      await a.heartbeatIdle();
      const ok = await handOffAttempt(this.#o.db, a.scope, id, this.owner).catch((err) => {
        this.#o.log(`could not hand off ${id}: ${String(err)}`);
        return false;
      });
      // Not handed off (the lease was already gone): the attempt is someone else's now anyway.
      if (ok) n++;
    }
    return n;
  }

  /**
   * During a drain (#827), hands attempts that have not started act back to the queue. They have
   * run no user code, so waiting for them only delays the deploy: each is cut like a
   * default-branch push (`requeue_repeat`, the existing drain requeue: its runner stops and
   * destroys the sandbox it created, the job goes back to `queued` under a new attempt, no rerun
   * is used and no check is reported). An attempt that records an exec between the read and the
   * cut is left running. Returns how many were cut.
   */
  async requeueSetup(): Promise<number> {
    let n = 0;
    for (const [id, a] of [...this.#active.entries()]) {
      if (this.#handingOff.has(id) || this.#cutting.has(id)) continue;
      try {
        const row = await getAttempt(this.#o.db, a.scope, id);
        if (!row || !isSetupPhase(row)) continue;
        // Reserve before marking, so a concurrent cut cannot mark the same attempt in between.
        this.#cutting.set(id, "requeue_repeat");
        let kept = false;
        try {
          if (!(await markDrainCut(this.#o.db, a.scope, id, this.owner))) continue;
          // The exec may have been recorded just before the mark: then act runs, so keep waiting.
          const after = await getAttempt(this.#o.db, a.scope, id);
          if (!after || !isSetupPhase(after)) {
            await clearDrainCut(this.#o.db, a.scope, id, this.owner);
            continue;
          }
          kept = true;
        } finally {
          if (!kept) this.#cutting.delete(id);
        }
      } catch (err) {
        this.#o.log(`could not requeue ${id} for the drain: ${String(err)}`);
        continue;
      }
      a.controller.abort("drain_cut");
      n++;
    }
    return n;
  }

  /**
   * Graceful shutdown (#446): starts a drain (no new attempt starts), waits up to `timeoutMs` for
   * the running ones, then marks those still running as cut by the drain so the next boot's
   * reconcile re-attaches to their execs or, failing that, retries each job once as an infra
   * error. Never aborts them. Returns how many were still running.
   *
   * With `handoff` (#761) it does not wait for attempts another controller can re-attach to: they
   * are handed off at once, and again every `handoffEveryMs` as more reach that phase, so the wait
   * covers only attempts in phases that cannot be handed off. `handedOff` counts them.
   */
  async drainAndWait(
    timeoutMs: number,
    reason = "shutdown",
    opts: { handoff?: boolean; handoffEveryMs?: number } = {},
  ): Promise<{ remaining: number; handedOff?: number }> {
    this.#o.drain.set(true, reason, this.#o.now());
    let handedOff = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, timeoutMs));
    });
    const handing = async (): Promise<void> => {
      while (!stopped && this.#active.size > 0) {
        await this.requeueSetup();
        handedOff += await this.handoff();
        if (stopped || this.#active.size === 0) return;
        await Promise.race([Bun.sleep(opts.handoffEveryMs ?? 1000), timedOut, this.idle()]);
      }
    };
    try {
      await Promise.race([
        opts.handoff ? Promise.all([this.idle(), handing()]) : this.idle(),
        timedOut,
      ]);
      // Late sandboxes of cut attempts are recorded, then destroyed: wait for that too, within the
      // same timeout (a process that exits anyway leaves them recorded for the next boot's sweep).
      while (this.#pending.size > 0) {
        const r = await Promise.race([Promise.all([...this.#pending]), timedOut]);
        if (r === "timeout") {
          this.#o.log(
            `${this.#pending.size} sandbox cleanup(s) still pending at the drain timeout`,
          );
          break;
        }
      }
    } finally {
      stopped = true;
      clearTimeout(timer);
    }
    const left = [...this.#active.entries()];
    for (const [id, a] of left) {
      await markDrainCut(this.#o.db, a.scope, id, this.owner).catch((err) =>
        this.#o.log(`could not mark ${id} as cut by the drain: ${String(err)}`),
      );
    }
    // The loop ends here either way: the process is going away, and what still runs is left.
    this.#running = false;
    this.#unsubscribe();
    clearTimeout(this.#timer);
    return opts.handoff ? { remaining: left.length, handedOff } : { remaining: left.length };
  }

  /**
   * Stops attempts of this worker now (a newer run superseded them, or they were cancelled). Their
   * runners destroy the sandboxes. Returns how many were running here.
   */
  abort(attemptIds: readonly string[]): number {
    let n = 0;
    for (const id of attemptIds) {
      const a = this.#active.get(id);
      if (a) {
        a.controller.abort("superseded or cancelled");
        n++;
      }
    }
    return n;
  }

  /** Background work runners leave behind (late sandboxes being destroyed); a drain waits for it. */
  readonly #pending = new Set<Promise<void>>();

  #track(work: Promise<void>): void {
    const p = work.catch((err) => {
      this.#o.log(`background sandbox cleanup failed: ${String(err)}`);
    });
    this.#pending.add(p);
    void p.finally(() => this.#pending.delete(p));
  }

  /** Resolves when every attempt this worker started has finished. */
  async idle(): Promise<void> {
    while (this.#active.size > 0) await Promise.all([...this.#active.values()].map((a) => a.done));
  }

  /**
   * Takes over an attempt a dead worker left running (see reconcileExpired) and re-attaches to its
   * exec: the runner is called with `resume`, so it replays the exec and records the real result.
   * The claim comes from `takeExpiredLease`, so this worker already holds the lease.
   */
  adopt(claim: Claim, resume: { sandboxId: string; execId: string }): boolean {
    // Never twice in one process: an attempt this worker already runs keeps its one runner (its
    // lease lapsed under a stall and the reconcile retook it for the same owner).
    if (this.#active.has(claim.attempt.id)) return false;
    this.#launch(claim, resume);
    return true;
  }

  /** Tells `onRunFinished` when the attempt's run is in a terminal state. */
  async #runFinished(claim: Claim): Promise<void> {
    const cb = this.#o.onRunFinished;
    if (!cb) return;
    try {
      const run = await getRun(this.#o.db, claim.scope, claim.run.id);
      if (run && ["success", "failure", "cancelled", "infra_error", "skipped"].includes(run.status))
        cb(run.id);
    } catch (err) {
      this.#o.log(`run-finished hook failed: ${String(err)}`);
    }
  }

  /** Calls the observer without letting it affect the run. */
  #notify(f: (o: AttemptObserver) => void): void {
    const obs = this.#o.observer;
    if (!obs) return;
    try {
      f(obs);
    } catch (err) {
      this.#o.log(`attempt observer failed: ${String(err)}`);
    }
  }

  /**
   * After a pre-sandbox failure: probes once more (the failure may land before two scheduled probes
   * have said so), and requeues when the network is degraded or the probe just failed.
   */
  async #requeueForNetwork(claim: Claim, reason: string): Promise<boolean> {
    const net = this.#o.network;
    await net.probeNow();
    if (!net.degraded && !net.suspect) return false;
    return requeuePreSandbox(this.#o.db, claim.scope, {
      attemptId: claim.attempt.id,
      owner: this.owner,
      reason,
      now: this.#o.now(),
    });
  }

  /**
   * After a sandbox create that timed out or lost its sandbox before it was usable (#814): waits a
   * growing backoff (the lease is held, a cancel still lands), then requeues without spending the
   * job's infra retry, until the job's total wait passes `createTimeoutMaxWaitMs`.
   */
  async #requeueForCreateTimeout(
    claim: Claim,
    reason: string,
    signal: AbortSignal,
    allowSandbox = false,
  ): Promise<"requeued" | "exhausted" | "no"> {
    // A sandbox lost after something ran is not ours to requeue: leave it to the normal infra
    // retry, before any wait or "exhausted" wording.
    if (allowSandbox && !(await attemptRanNothing(this.#o.db, claim.scope, claim.attempt.id))) {
      return "no";
    }
    const all = await listAttempts(this.#o.db, claim.scope, claim.job.id);
    const earlier = sinceLastRerun(all).filter((a) =>
      a.errorClass?.startsWith(CREATE_TIMEOUT_REQUEUE),
    ).length;
    // Already past the total wait: end now rather than holding the lease for one more backoff.
    if (earlier > 0 && createTimeoutWaitSpent(all, this.#o.now(), this.#o.createTimeoutMaxWaitMs)) {
      return "exhausted";
    }
    const waitMs = Math.min(this.#o.infraRetryBackoffMs * 2 ** earlier, MAX_CREATE_BACKOFF_MS);
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, waitMs);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
    if (signal.aborted) return "no";
    const ok = await requeuePreSandbox(this.#o.db, claim.scope, {
      attemptId: claim.attempt.id,
      owner: this.owner,
      reason,
      now: this.#o.now(),
      cause: "create_timeout",
      maxWaitMs: this.#o.createTimeoutMaxWaitMs,
      ...(allowSandbox ? { allowSandbox: true } : {}),
    });
    return ok ? "requeued" : earlier > 0 ? "exhausted" : "no";
  }

  /** One job-log line for each degraded window a requeued job waited through (#698). */
  async #networkNotices(claim: Claim): Promise<string[]> {
    if (claim.attempt.attempt <= 1) return [];
    // Only the requeues directly behind this attempt: a later retry does not repeat the line.
    const before = (await listAttempts(this.#o.db, claim.scope, claim.job.id)).filter(
      (a) => a.attempt < claim.attempt.attempt,
    );
    const earlier: typeof before = [];
    for (const a of before.toReversed()) {
      if (!a.errorClass?.startsWith(NETWORK_REQUEUE)) break;
      earlier.push(a);
    }
    if (earlier.length === 0) return [];
    const now = this.#o.now();
    const seen = new Map<number, string>();
    let unknown = false;
    for (const a of earlier) {
      const wins = this.#o.network.windowsBetween(a.finishedAt ?? now, now);
      if (wins.length === 0) unknown = true;
      for (const w of wins) {
        if (seen.has(w.start)) continue;
        const end = w.end ?? now;
        const secs = Math.max(0, Math.round((end - w.start) / 1000));
        seen.set(
          w.start,
          `[turntable] waited out a network degraded window (${new Date(w.start).toISOString()} to ${new Date(end).toISOString()}, ${secs}s)`,
        );
      }
    }
    const lines = [...seen.values()];
    if (lines.length === 0 && unknown) {
      lines.push(
        "[turntable] waited out a network degraded window (re-queued before a sandbox existed)",
      );
    }
    return lines;
  }

  #launch(claim: Claim, resume?: { sandboxId: string; execId: string }): void {
    const { attempt, scope } = claim;
    const controller = new AbortController();
    const detach = new AbortController();
    const db = this.#o.db;
    const owner = this.owner;
    // The class this attempt runs as, once known: a mid-run infra kind is retried only for PR jobs.
    let recordedClass: string | undefined;

    const store: AttemptStore = {
      setExec: async (where) => {
        // Fail closed: a lost lease (the attempt was requeued) must stop this worker, never let
        // it run on beside its replacement.
        if (!(await recordExec(db, scope, attempt.id, owner, where))) {
          throw new Error("lease lost: attempt no longer owned by this worker");
        }
        await this.#alertSlowPhases(scope, attempt, where);
      },
      // The late-create record runs after the attempt row is settled, so it is not lease-fenced.
      setLateSandbox: async (sandboxId, createdAt) => {
        await recordLateSandbox(db, scope, attempt.id, { sandboxId, createdAt });
      },
      setLateSandboxDestroyed: async (sandboxId, at) => {
        await recordLateSandboxDestroyed(db, scope, attempt.id, { sandboxId, at });
      },
      setCapacityWait: async (event, at) => {
        await recordCapacityWait(db, scope, attempt.id, owner, event, at);
      },
      setPlan: async (planJson) => {
        await recordPlan(db, scope, attempt.id, owner, planJson);
      },
      setTrustClass: async (klass) => {
        recordedClass = klass;
        await recordTrustClass(db, scope, attempt.id, owner, klass);
      },
      reset: async () => {
        await resetAttemptOutput(db, scope, attempt.id, owner, { signal: controller.signal });
      },
      truncate: async (logOffset) => {
        const kept = await truncateAttemptOutput(db, scope, attempt.id, owner, logOffset);
        if (!kept) throw new Error("lease lost before re-attaching");
        return kept;
      },
      setLogCheckpoint: async (execOffset, logOffset) => {
        await recordLogCheckpoint(db, scope, attempt.id, owner, execOffset, logOffset);
      },
      // Everything a worker writes is fenced by its lease: after it loses the lease (reconciled,
      // cancelled) its writes are dropped instead of landing in a log someone else now owns.
      appendLog: async (offset, bytes) => {
        await appendLogFenced(db, scope, attempt.id, owner, offset, bytes);
      },
      recordStep: async (step) => {
        await ifLeaseHeld(db, scope, attempt.id, owner, () =>
          upsertStep(db, scope, { ...step, attemptId: attempt.id }),
        );
      },
      addCut: async (cut) => {
        await ifLeaseHeld(db, scope, attempt.id, owner, () =>
          addCut(db, scope, { ...cut, attemptId: attempt.id }),
        );
      },
    };

    // When this controller's lease ends by its own clock, unless a heartbeat renews it (#789): the
    // time the database holds, from the claim and from each heartbeat that landed. Past it (less a
    // margin for the clocks of two controllers) another one may take the attempt over and mint its
    // own credentials, so `leaseValid` turns false and the secrets proxy stops using this one's.
    // At most one controller's GitHub token is usable for the attempt, but for clock skew beyond
    // the margin.
    let leaseUntil = attempt.leaseExpiresAt ?? this.#o.now() + this.#o.leaseMs;
    const margin = Math.min(LEASE_GUARD_MARGIN_MS, Math.floor(this.#o.leaseMs / 10));
    const leaseValid = (): boolean => this.#o.now() < leaseUntil - margin;
    let beating = false;
    let inFlight: Promise<void> = Promise.resolve();
    const beat = setInterval(() => {
      // Beats do not overlap (#813): a tick is skipped while one is still in flight, and
      // none starts once the hand-off has begun (#783).
      if (beating || this.#handingOff.has(attempt.id)) return;
      beating = true;
      const at = this.#o.now();
      inFlight = heartbeatAttempt(db, scope, attempt.id, owner, at, this.#o.leaseMs)
        .then((ok) => {
          if (ok) leaseUntil = Math.max(leaseUntil, at + this.#o.leaseMs);
          else controller.abort("lease lost");
        })
        .catch((err) => {
          // A failed heartbeat is not a lost lease yet; the next one may succeed. If the
          // database stays unreachable the lease expires and the reconciler takes over.
          this.#o.log(`heartbeat failed for ${attempt.id}: ${String(err)}`);
        })
        .finally(() => {
          beating = false;
        });
    }, this.#o.heartbeatMs);

    const run = async (): Promise<void> => {
      let outcome: AttemptOutcome;
      try {
        let providerName = attempt.provider;
        let refused: string | undefined;
        if (!resume && this.#o.route) {
          const r = await this.#o.route(scope, { job: claim.job, run: claim.run });
          if (r.ok) {
            providerName = r.name;
            if (r.name !== attempt.provider) {
              await updateAttempt(db, scope, attempt.id, { provider: r.name });
            }
          } else refused = r.reason;
        } else if (this.#o.rowName) {
          // A pre-rows attempt carries the kind name: its sandboxes are labelled with the row.
          const n = this.#o.rowName(attempt.provider);
          if (n !== attempt.provider) {
            providerName = n;
            await updateAttempt(db, scope, attempt.id, { provider: n });
          }
        }
        // Snapshot the row's kind when the attempt starts; a resumed attempt keeps the one it has.
        const kind =
          refused || (resume && attempt.providerKind) ? undefined : this.#o.kindOf?.(providerName);
        if (kind && kind !== attempt.providerKind) {
          await updateAttempt(db, scope, attempt.id, { providerKind: kind });
        }
        const provider = refused ? undefined : this.#o.providers(providerName);
        if (refused) {
          outcome = infra(refused);
        } else if (!provider) {
          outcome = infra(`no provider named ${providerName}`);
        } else {
          const notices = resume ? [] : await this.#networkNotices(claim);
          const ctx: AttemptContext = {
            ...(notices.length > 0 ? { notices } : {}),
            attempt:
              providerName === attempt.provider ? attempt : { ...attempt, provider: providerName },
            job: claim.job,
            run: claim.run,
            scope,
            provider,
            signal: controller.signal,
            leaseValid,
            detach: detach.signal,
            track: (w) => this.#track(w),
            store,
            ...(resume ? { resume } : {}),
          };
          outcome = await this.#o.runner(ctx);
        }
      } catch (err) {
        // An exception the runner did not classify: kind `unknown`, retried once (#670).
        outcome = infra(err instanceof Error ? err.message : String(err), "unknown", err);
      }
      // Handed off (#761): the next controller records the outcome. Nothing is finished here.
      // A runner that reached its verdict before the hand-off landed records it as usual.
      if (this.#handingOff.delete(attempt.id) && outcome.reason === DETACHED) {
        clearInterval(beat);
        return;
      }
      // The network is degraded and this attempt failed before its sandbox existed (#698): it is
      // requeued, not finished, and does not use the one automatic retry. An attempt that had a
      // sandbox is never requeued here (see `requeuePreSandbox`).
      if (
        outcome.state === "infra_error" &&
        (outcome.infraKind === "sandbox_create_failed" ||
          outcome.infraKind === "checkout_fetch_failed" ||
          outcome.infraKind === "unknown") &&
        !controller.signal.aborted &&
        !this.#cutting.has(attempt.id)
      ) {
        const requeued = await this.#requeueForNetwork(claim, outcome.reason).catch((err) => {
          this.#o.log(`could not requeue ${attempt.id} for the network: ${String(err)}`);
          return false;
        });
        if (requeued) {
          clearInterval(beat);
          this.nudge();
          return;
        }
      }
      // A sandbox create that timed out or lost its sandbox (#814): requeued with backoff, up to a
      // bounded total wait, without spending the infra retry. Once the wait is spent the job ends
      // `infra_error` with a reason that says so.
      if (
        outcome.state === "infra_error" &&
        // A sandbox lost mid-run, before act started (#829), is requeued the same way, whatever
        // kind the runner gave it (an InfraError from the upload has none): the requeue itself
        // refuses an attempt that has an exec or a started step.
        ((outcome.infraKind === "sandbox_create_failed" && isCreateTimeout(outcome.reason)) ||
          isSandboxLostMessage(outcome.reason)) &&
        !controller.signal.aborted &&
        !this.#cutting.has(attempt.id)
      ) {
        const r = await this.#requeueForCreateTimeout(
          claim,
          outcome.reason,
          controller.signal,
          outcome.infraKind !== "sandbox_create_failed",
        ).catch((err) => {
          this.#o.log(`could not requeue ${attempt.id} for a create timeout: ${String(err)}`);
          return "no" as const;
        });
        if (r === "requeued") {
          clearInterval(beat);
          this.nudge();
          return;
        }
        if (r === "exhausted") {
          outcome = {
            ...outcome,
            infraKind: "other",
            reason: isCreateTimeout(outcome.reason)
              ? `the sandbox could not be created after repeated timeouts (waited out ${fmtWait(this.#o.createTimeoutMaxWaitMs)}): ${outcome.reason}`
              : `the sandbox could not be created or kept after repeated failures, the last one not a timeout (waited out ${fmtWait(this.#o.createTimeoutMaxWaitMs)}): ${outcome.reason}`,
          };
        }
      }
      // A transient infra failure waits out the backoff while the lease is still held (the
      // heartbeat runs, a cancel still lands), then retries below. The sandbox is already gone.
      let retryable =
        outcome.state === "infra_error" &&
        isRetryableInfra(outcome.infraKind, recordedClass ?? attempt.trustClass) &&
        !controller.signal.aborted &&
        !this.#cutting.has(attempt.id);
      try {
        if (retryable) {
          const waitMs = Math.max(
            this.#o.infraRetryBackoffMs,
            Math.min(outcome.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS),
          );
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, waitMs);
            controller.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          retryable = !controller.signal.aborted;
        }
      } finally {
        clearInterval(beat);
      }
      // A shadow attempt the drain cut ends as a requeue, not a result: its job goes back to the
      // queue under a new attempt (once) and no check is reported. A verdict it reached before the
      // stop landed is kept.
      const cutKind = this.#cutting.get(attempt.id);
      this.#cutting.delete(attempt.id);
      if (cutKind && (outcome.state === "infra_error" || outcome.state === "cancelled")) {
        if (cutKind === "cut") {
          // #784: a branch attempt is cut for good, labelled as a deploy drain, not a human cancel.
          const done = await finishAttempt(db, scope, {
            attemptId: attempt.id,
            owner,
            state: "cancelled",
            exitCode: null,
            errorClass: DRAIN_CUT,
            readiness: this.#o.readiness,
          }).catch((err) => {
            this.#o.log(`could not record the drain cut of ${attempt.id}: ${String(err)}`);
            return false;
          });
          if (done) {
            this.#notify((o) => o.finished(claim, { ...outcome, state: "cancelled" }));
            await this.#runFinished(claim);
          }
          return;
        }
        const requeued = await requeueLostAttemptOnce(db, scope, {
          attemptId: attempt.id,
          owner,
          errorClass: cutKind === "requeue" ? `${CONTROLLER_LOST} (drain cancel)` : DRAIN_CUT,
          ...(cutKind === "requeue_repeat"
            ? { repeatable: true, sandboxAfterCut: !outcome.execStarted }
            : {}),
          now: this.#o.now(),
          requireExpired: false,
          retryableAfterSteps,
        }).catch((err) => {
          this.#o.log(`could not requeue ${attempt.id} after the drain cut: ${String(err)}`);
          return "no" as const;
        });
        if (requeued === "requeued") return;
        // The one infra retry is spent (or the requeue failed, or steps ran for a protected or
        // release job): the stop must not read as a human cancel. The job ends infra_error, like a
        // drain-timeout cut with no retry left.
        outcome = infra(
          requeued === "not_retried" ? DRAIN_CUT_NOT_RETRIED : `${CONTROLLER_LOST} (drain cancel)`,
        );
      }
      // Retry a transient infra failure once, on a fresh sandbox: a NEW attempt for the same job.
      // Every run-step check and refusal applies again, since the new attempt is claimed and run
      // like any other. A job that already used its infra retry ends below with both reasons.
      let reason = outcome.reason;
      if (outcome.state === "infra_error") {
        if (retryable && outcome.infraKind) {
          const retried = await requeueInfraFailureOnce(db, scope, {
            attemptId: attempt.id,
            owner,
            kind: outcome.infraKind,
            reason: outcome.reason,
            ...detailOf(outcome),
            now: this.#o.now(),
          }).catch((err) => {
            this.#o.log(`could not retry ${attempt.id} after an infra error: ${String(err)}`);
            return false;
          });
          if (retried) {
            this.nudge();
            return;
          }
        }
        // The job's own infra retry is spent: this attempt's reason carries the first one too.
        const earlier = await earlierInfraReason(db, scope, attempt).catch(() => undefined);
        if (earlier) reason = `${reason.slice(0, 100)} (after: ${earlier.slice(0, 80)})`;
      }
      const exitCode =
        outcome.state === "success"
          ? 0
          : outcome.state === "failure"
            ? outcome.exitCode && outcome.exitCode !== 0
              ? outcome.exitCode
              : 1
            : null;
      try {
        const done = await finishAttempt(db, scope, {
          attemptId: attempt.id,
          owner,
          state: outcome.state,
          exitCode,
          errorClass: outcome.state === "infra_error" ? reason.slice(0, 200) : null,
          ...(outcome.state === "infra_error" && outcome.infraKind
            ? { infraKind: outcome.infraKind }
            : {}),
          ...(outcome.state === "infra_error" ? detailOf(outcome) : {}),
          readiness: this.#o.readiness,
          ...(outcome.outputs ? { outputs: outcome.outputs } : {}),
        });
        if (!done)
          this.#o.log(`attempt ${attempt.id} was already resolved elsewhere; dropped result`);
      } catch (err) {
        this.#o.log(`could not record outcome of ${attempt.id}: ${String(err)}`);
      }
      this.#notify((o) => o.finished(claim, outcome));
      await this.#runFinished(claim);
    };

    const done = run().finally(() => this.#active.delete(attempt.id));
    this.#active.set(attempt.id, {
      controller,
      detach,
      done,
      heartbeatIdle: () => inFlight,
      scope,
      run: { event: claim.run.event, ref: claim.run.ref },
    });
    this.#notify((o) => o.started(claim));
  }
}
