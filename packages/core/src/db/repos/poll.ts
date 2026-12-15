// Poll ingest persistence. Part of the only code that names tenant tables.
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  max,
  notLike,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { TRY_PLAN_PREFIX } from "../../run/try-run";
import { SCHEDULE_BASELINE_EVENT } from "../../poll/schedule";
import { DIALECT } from "../dialect";
import type { Db } from "..";
import * as s from "../schema";
import {
  cancelRunJobs,
  REPLACED_BY_PENDING_RUN,
  REPLACED_BY_PR_PUSH,
  SUPERSEDED_BY_RUN,
  supersededReason,
  createAttempt,
  createJob,
  createRun,
  getRun,
  type Job,
  listJobs,
  type JobAttempt,
  type Run,
  type RunInput,
  setRunStatus,
  transitionJob,
  updateAttempt,
} from "./index";
import { clearRecentDismissals, type DismissReason } from "./dismissals";
import { getEnvPolicy, plannedEnvironment } from "./approvals";
import { appendAudit } from "./audit";
import { appendEvent } from "./events";
import { getGate, isGateApproved } from "./gates";
import { finishAttempt } from "./lease";
import { type Readiness, resolveDependents } from "./readiness";
import { requireProject, type Scope, scoped } from "./scope";
import { HELD_FOR_APPROVAL } from "./waiting";

const SEEN_COLS = { orgId: s.pollSeen.orgId, projectId: s.pollSeen.projectId };

/** Most jobs one run may have. A workflow with more is refused at ingest. */
export const MAX_JOBS_PER_RUN = 256;

/**
 * Checks a run's job graph: at most MAX_JOBS_PER_RUN jobs, unique keys, every `needs` entry names
 * a job of the run, and no cycles (a self-dependency is one). Returns the first problem, or
 * undefined when the graph is sound.
 */
export function validateJobGraph(
  jobs: readonly { key: string; needs: readonly string[] }[],
): string | undefined {
  if (jobs.length > MAX_JOBS_PER_RUN) {
    return `workflow has ${jobs.length} jobs; the limit is ${MAX_JOBS_PER_RUN}`;
  }
  const byKey = new Map<string, readonly string[]>();
  for (const job of jobs) {
    if (byKey.has(job.key)) return `duplicate job key ${job.key}`;
    byKey.set(job.key, job.needs);
  }
  for (const job of jobs) {
    for (const need of job.needs) {
      if (!byKey.has(need)) return `job ${job.key} needs unknown job ${need}`;
    }
  }
  // Depth-first search with colours: grey on the current path, black when finished.
  const colour = new Map<string, "grey" | "black">();
  const visit = (key: string, path: string[]): string | undefined => {
    colour.set(key, "grey");
    for (const need of byKey.get(key) ?? []) {
      if (colour.get(need) === "grey")
        return `dependency cycle: ${[...path, key, need].join(" -> ")}`;
      if (!colour.has(need)) {
        const found = visit(need, [...path, key]);
        if (found) return found;
      }
    }
    colour.set(key, "black");
    return undefined;
  };
  for (const job of jobs) {
    if (!colour.has(job.key)) {
      const found = visit(job.key, []);
      if (found) return found;
    }
  }
  return undefined;
}

export type PolledJob = {
  key: string;
  name: string;
  needs: readonly string[];
  matrix?: Record<string, unknown> | undefined;
  /** The planned job (see PlannedJob in act-runner), kept as JSON for the scheduler. */
  planned?: unknown;
};

/** What a newer run took from older ones in its concurrency group. */
export type Superseded = {
  runIds: string[];
  /** Attempts that were running: their workers must stop and their sandboxes be destroyed. */
  running: { attemptId: string; sandboxId: string | null; provider: string }[];
};

/** The run, its jobs and a queued attempt per job. Shared by the poller and `turntable run`. */
async function insertPlannedRun(
  tx: Db,
  scope: Scope,
  input: {
    run: RunInput;
    jobs: readonly PolledJob[];
    provider: string;
    hold?: boolean | undefined;
    autoRelease?: AutoRelease | undefined;
    /**
     * Decides which jobs can never run (#1092). A job held for its environment whose verdict is
     * skip (a false `if:`, no need that can run) is skipped now and never waits for approval.
     */
    readiness?: Readiness | undefined;
  },
): Promise<Run> {
  const run = await createRun(tx, scope, input.run);
  // Jobs of protected environments, held after readiness has run (#1092): a job that can never run
  // is skipped while still queued, so it never enters awaiting_approval and never emits
  // approval.required.
  const envPending: { jobId: string; attemptId: string }[] = [];
  const gateFailed: { jobId: string; attemptId: string; gate: string }[] = [];
  for (const job of input.jobs) {
    // A job in a protected environment waits for human approval from the moment it exists (an
    // untrusted run is already held whole). A local run is the developer's own and is not gated.
    const environment = plannedEnvironment(job.planned);
    const envGated =
      !input.hold &&
      !input.run.local &&
      environment !== undefined &&
      (await getEnvPolicy(tx, scope.orgId, environment)).gated;
    // `release_approval_level: auto` (#1070) releases every protected environment hold of the
    // release run, whatever the environment. `autoRelease` is only set for a release-class run
    // (autoReleaseFor), so other runs keep their holds. It creates no approval, so nothing counts
    // as one.
    const autoEnv = envGated && input.autoRelease !== undefined;
    const gated = envGated && !autoEnv;
    // A named approval gate (#816): held, or failed, until a person approves this exact sha. A
    // protected environment keeps its own signed quorum, so a gate never applies to one.
    const gate =
      !input.hold && !envGated && !input.run.local && environment !== undefined
        ? await getGate(tx, scope, environment)
        : undefined;
    // An unknown sha cannot be approved, so a gate stays closed (fail closed).
    const gateOpen =
      gate !== undefined &&
      (!input.run.sha || !(await isGateApproved(tx, scope, gate.name, input.run.sha)));
    const gateHeld = gateOpen && gate?.onUnapproved === "wait";
    const created = await createJob(tx, scope, {
      runId: run.id,
      jobKey: job.key,
      name: job.name,
      needs: job.needs,
      ...(job.matrix ? { matrix: job.matrix } : {}),
      ...(job.planned === undefined ? {} : { planned: job.planned }),
      // A held run's jobs wait for a human, from the moment they exist: in this same transaction,
      // so no scheduler tick can claim one in between.
      ...(input.hold ? { approvalKind: "untrusted_author" as const } : {}),
      ...(gated ? { approvalKind: "environment" as const } : {}),
      ...(gate ? { approvalKind: "gate" as const } : {}),
    });
    if (!created) continue;
    const attempt = await createAttempt(tx, scope, { jobId: created.id, provider: input.provider });
    if (autoEnv) {
      await recordAutoRelease(tx, scope, "environment.auto_released", run, input.autoRelease!, {
        job: job.key,
        job_id: created.id,
        environment,
      });
    }
    if (gateOpen && !gateHeld && attempt)
      gateFailed.push({ jobId: created.id, attemptId: attempt.id, gate: gate!.name });
    if (gated && attempt && input.readiness) {
      envPending.push({ jobId: created.id, attemptId: attempt.id });
    } else if ((input.hold || gated || gateHeld) && attempt) {
      await transitionJob(tx, scope, created.id, "awaiting_approval");
      await updateAttempt(tx, scope, attempt.id, {
        state: "awaiting_approval",
        ...HELD_FOR_APPROVAL,
      });
    }
  }
  // A gate set to `fail` ends its jobs now, once every job of the run exists (the run's status and
  // its dependents are settled by the same path as any failed job).
  for (const f of gateFailed) {
    const reason = `approval_gate:${f.gate}: sha not approved`;
    await updateAttempt(tx, scope, f.attemptId, { state: "running" });
    await tx.orm
      .update(s.jobAttempts)
      .set({ leaseOwner: GATE_OWNER, leaseExpiresAt: Date.now() + 60_000 })
      .where(eq(s.jobAttempts.id, f.attemptId));
    await transitionJob(tx, scope, f.jobId, "running");
    await finishAttempt(tx, scope, {
      attemptId: f.attemptId,
      owner: GATE_OWNER,
      state: "failure",
      exitCode: 1,
      errorClass: reason,
    });
  }
  if (input.hold) return (await setRunStatus(tx, scope, run.id, "awaiting_approval")) ?? run;
  if (input.readiness && envPending.length > 0) {
    await resolveDependents(tx, scope, run.id, input.readiness);
    // Same transaction: no scheduler tick can claim a queued job before it is held.
    for (const p of envPending) {
      const now = (await listJobs(tx, scope, run.id)).find((j) => j.id === p.jobId);
      if (now?.state !== "queued") continue;
      await transitionJob(tx, scope, p.jobId, "awaiting_approval");
      await updateAttempt(tx, scope, p.attemptId, {
        state: "awaiting_approval",
        ...HELD_FOR_APPROVAL,
      });
    }
  }
  return (await getRun(tx, scope, run.id)) ?? run;
}

const GATE_OWNER = "approval-gate";

/**
 * What `release_approval_level: auto` released for a run (#1070): the facts the audit row
 * carries. Since #1086 every protected environment job of the run is created queued, not only
 * the signing environment's, each with its own audit row. Written in the run's own
 * transaction, so no scheduler tick can claim the run before the trail exists.
 */
export type AutoRelease = {
  /** The project's signing environment; auto applies only while it is the default `release`. */
  signingEnvironment: string;
  /** Whether the run's own creation hold was waived (a release ref that would have been held). */
  runWaived: boolean;
  /** The git blob sha of the workflow file at the run's sha. */
  workflowBlobSha: string;
};

async function recordAutoRelease(
  tx: Db,
  scope: Scope,
  type: "release.auto_released" | "environment.auto_released" | "release.superseded_held",
  run: Run,
  auto: AutoRelease,
  extra: Record<string, unknown>,
): Promise<void> {
  const facts = {
    run: run.id,
    sha: run.sha,
    ref: run.ref,
    workflow: run.workflowPath,
    workflow_blob_sha: auto.workflowBlobSha,
    ...extra,
  };
  await appendAudit(tx, scope, {
    principalKind: "system",
    principalId: "release-approval-level",
    op: type,
    effect: "write",
    outcome: "ok",
    input: facts,
  });
  await appendEvent(tx, scope, {
    // Literals, so the event-types test can see every type emitted here.
    type:
      type === "release.auto_released"
        ? "release.auto_released"
        : type === "release.superseded_held"
          ? "release.superseded_held"
          : "environment.auto_released",
    runId: run.id,
    payload: facts,
  });
}

/**
 * Creates a run started by `turntable run`: the planned jobs with queued attempts, marked
 * `local` so only the starting process runs them. No poll marker, no concurrency group (a local
 * run never waits for, or cancels, another).
 */
export function createLocalRun(
  db: Db,
  scope: Scope,
  input: { run: RunInput; jobs: readonly PolledJob[]; provider: string },
): Promise<Run> {
  const invalid = validateJobGraph(input.jobs);
  if (invalid) return Promise.reject(new Error(`invalid job graph: ${invalid}`));
  return db.transaction((tx) =>
    insertPlannedRun(tx, scope, {
      ...input,
      run: { ...input.run, local: true, concurrencyGroup: undefined },
    }),
  );
}

/** A patch try run's per-principal cap was reached; `oldest` is when the earliest start leaves the window. */
export class TryLimitReached extends Error {
  readonly oldest: number;
  constructor(oldest: number) {
    super("patch try limit reached");
    this.oldest = oldest;
  }
}

/** Marker event and sha of a dispatch idempotency key (#1094). */
export const idempotencyEvent = (key: string): string => `idem:${key}`;
export const IDEMPOTENCY_SHA = "-";
/** How long a dispatch idempotency key replays the original run. */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;

/** The run a marker made, with when it was written; undefined when none or only a sentinel. */
export function pollMarkerRun(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; event: string; sha: string },
): Promise<{ run: Run; markedAt: number } | undefined> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ run: s.runs, at: s.pollSeen.createdAt })
      .from(s.pollSeen)
      .innerJoin(s.runs, and(eq(s.runs.id, s.pollSeen.runId), eq(s.runs.orgId, s.pollSeen.orgId)))
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.orgId, scope.orgId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.event, input.event),
          eq(s.pollSeen.sha, input.sha),
        ),
      )
      .limit(1);
    return row ? { run: row.run, markedAt: row.at } : undefined;
  });
}

/** The run a dispatch idempotency key made, if the key is still inside its 24 h window. */
export async function findIdempotentRun(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; key: string; now: number },
): Promise<Run | undefined> {
  const hit = await pollMarkerRun(db, scope, {
    repo: input.repo,
    workflowPath: input.workflowPath,
    event: idempotencyEvent(input.key),
    sha: IDEMPOTENCY_SHA,
  });
  if (hit && input.now - hit.markedAt < IDEMPOTENCY_TTL_MS) return hit.run;
  // Expired, or a marker whose run is not in this org (a copied 'moved' sentinel): free the key
  // so it can be used again. The delete is bounded by age, so a fresh marker is never touched.
  await db.run(async (h) => {
    const { projectId } = requireProject(scope);
    await h.orm
      .delete(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.event, idempotencyEvent(input.key)),
          eq(s.pollSeen.sha, IDEMPOTENCY_SHA),
          lt(s.pollSeen.createdAt, input.now - IDEMPOTENCY_TTL_MS),
        ),
      );
  });
  return undefined;
}

/**
 * Creates the run, its jobs and a queued attempt per job for something the poller found, once
 * per (repo, workflow, event, sha): a second call for the same key returns `undefined` and
 * changes nothing. The key check, the rows and the marker commit in one transaction.
 */
export function createPolledRun(
  db: Db,
  scope: Scope,
  input: {
    /** `owner/name`, any case. */
    repo: string;
    run: RunInput & { sha: string };
    jobs: readonly PolledJob[];
    provider: string;
    /** Epoch ms stamped on the marker; the hourly cap counts by it. Default: the clock. */
    now?: number | undefined;
    /** Cancel older runs of the same concurrency group (cancel-in-progress). */
    cancelInProgress?: boolean | undefined;
    /** Pending runs a group may queue instead of replacing (`concurrency_queue_max`; 0 = GitHub's one). */
    queueMax?: number | undefined;
    /** Hold every job for approval (an untrusted class): nothing can start until approved. */
    hold?: boolean | undefined;
    /** `release_approval_level: auto` released a hold of this run (#1070); see AutoRelease. */
    autoRelease?: AutoRelease | undefined;
    /** See insertPlannedRun: lets a protected-environment job that can never run skip (#1092). */
    readiness?: Readiness | undefined;
    /**
     * What the dedupe marker is keyed on instead of the run's event: a tag run is keyed
     * `tag:<name>` so a tag at the same commit as the default branch head is still its own run.
     */
    seenEvent?: string | undefined;
    /**
     * A patch try run's per-principal cap (#737), counted inside the creating transaction so
     * parallel starts cannot all read the same count. Over it nothing is created and the result
     * throws TryLimitReached.
     */
    tryLimit?: { actor: string; since: number; max: number } | undefined;
    /**
     * A dispatch's idempotency key (#1094): a second marker (`idem:<key>`) written in the same
     * transaction, so two calls with one key cannot both create a run. When the key is already
     * marked nothing is created and the result is `undefined`, as for a seen event.
     */
    idempotencyKey?: string | undefined;
  },
): Promise<{ run: Run; superseded: Superseded } | undefined> {
  const invalid = validateJobGraph(input.jobs);
  if (invalid) return Promise.reject(new Error(`invalid job graph: ${invalid}`));
  return db.transaction(async (tx) => {
    const { projectId } = requireProject(scope);
    const key = {
      projectId,
      repo: input.repo.toLowerCase(),
      workflowPath: input.run.workflowPath,
      event: input.seenEvent ?? input.run.event,
      sha: input.run.sha,
    };
    const [seen] = await tx.orm
      .select({ n: count() })
      .from(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, key.projectId),
          eq(s.pollSeen.repo, key.repo),
          eq(s.pollSeen.workflowPath, key.workflowPath),
          eq(s.pollSeen.event, key.event),
          eq(s.pollSeen.sha, key.sha),
        ),
      );
    if (Number(seen?.n ?? 0) > 0) return undefined;
    const idemKey = input.idempotencyKey
      ? { ...key, event: idempotencyEvent(input.idempotencyKey), sha: IDEMPOTENCY_SHA }
      : undefined;
    if (idemKey) {
      const [dup] = await tx.orm
        .select({ n: count() })
        .from(s.pollSeen)
        .where(
          and(
            eq(s.pollSeen.projectId, idemKey.projectId),
            eq(s.pollSeen.repo, idemKey.repo),
            eq(s.pollSeen.workflowPath, idemKey.workflowPath),
            eq(s.pollSeen.event, idemKey.event),
            eq(s.pollSeen.sha, idemKey.sha),
          ),
        );
      if (Number(dup?.n ?? 0) > 0) return undefined;
    }
    if (input.tryLimit) {
      const used = await tx.orm
        .select({ createdAt: s.pollSeen.createdAt })
        .from(s.pollSeen)
        .innerJoin(s.runs, and(eq(s.runs.id, s.pollSeen.runId), eq(s.runs.orgId, s.pollSeen.orgId)))
        .where(
          and(
            eq(s.pollSeen.orgId, scope.orgId),
            gte(s.pollSeen.createdAt, input.tryLimit.since),
            eq(s.runs.actor, input.tryLimit.actor),
            like(s.runs.plan, `${TRY_PLAN_PREFIX}%`),
          ),
        )
        .orderBy(s.pollSeen.createdAt)
        .limit(input.tryLimit.max);
      if (used.length >= input.tryLimit.max) {
        throw new TryLimitReached(used[0]?.createdAt ?? input.tryLimit.since);
      }
    }
    const run = await insertPlannedRun(tx, scope, {
      ...input,
      run: { ...input.run, repo: input.repo },
    });
    if (input.autoRelease?.runWaived) {
      await recordAutoRelease(tx, scope, "release.auto_released", run, input.autoRelease, {});
    }
    await tx.orm.insert(s.pollSeen).values({
      orgId: scope.orgId,
      ...key,
      runId: run.id,
      ...(input.now === undefined ? {} : { createdAt: input.now }),
    });
    if (idemKey) {
      await tx.orm.insert(s.pollSeen).values({
        orgId: scope.orgId,
        ...idemKey,
        runId: run.id,
        ...(input.now === undefined ? {} : { createdAt: input.now }),
      });
    }
    // The new run exists (rows and marker) before anything is cancelled: if this transaction
    // fails, nothing was superseded, and no moment has neither run (reliability rule R3).
    // An auto-released release run frees its group from an older run of the same ref that waits
    // only on environment holds (#1088): nothing of it started, and no human stop remains. This
    // runs first, and the pending-mode rule then counts such a run as started, so a newer queued
    // run that was blocked behind it is replaced as well and cannot block this one.
    const superseded: Superseded = { runIds: [], running: [] };
    if (input.autoRelease?.runWaived) {
      for (const held of await olderEnvHeldRuns(tx, run)) {
        const res = await cancelRunJobs(tx, scope, held.id, {
          errorClass: `superseded: auto-released release run ${run.id} for the same ref`,
        });
        if (!res) continue;
        superseded.runIds.push(held.id);
        superseded.running.push(...res.running);
        await recordAutoRelease(tx, scope, "release.superseded_held", run, input.autoRelease, {
          old_run: held.id,
          new_run: run.id,
        });
      }
    }
    if (run.concurrencyGroup) {
      const rest = await supersedeOlderRuns(
        tx,
        scope,
        run,
        input.cancelInProgress ? "all" : "pending",
        input.queueMax ?? 0,
        superseded.runIds.length > 0,
      );
      superseded.runIds.push(...rest.runIds);
      superseded.running.push(...rest.running);
    }
    // A new head sha of a pull request makes older runs of it that still wait for approval
    // stale: an approval is for one sha, so they could never be used.
    if (run.prNumber !== null) {
      for (const stale of await olderWaitingForPr(tx, run)) {
        const res = await cancelRunJobs(tx, scope, stale.id, {
          errorClass: `${REPLACED_BY_PR_PUSH} (run ${run.id})`,
        });
        if (res) superseded.runIds.push(stale.id);
      }
    }
    return { run, superseded };
  });
}

/**
 * Runs the poller created for one workflow of a repo since `since` (epoch ms): the per-hour cap
 * of that poll entry counts these. Other workflows of the repo have their own entries and caps.
 */
export function countPolledSince(
  db: Db,
  scope: Scope,
  repo: string,
  workflowPath: string,
  since: number,
): Promise<number> {
  return db.run(async (h) => {
    // Runs held for approval are not counted: strangers' pull requests must not use up the cap
    // that the default branch's own runs depend on (they have their own cap, see countWaitingRuns).
    const [row] = await h.orm
      .select({ n: count() })
      .from(s.pollSeen)
      .leftJoin(s.runs, and(eq(s.runs.id, s.pollSeen.runId), eq(s.runs.orgId, s.pollSeen.orgId)))
      .where(
        and(
          scoped(
            scope,
            SEEN_COLS,
            eq(s.pollSeen.repo, repo.toLowerCase()),
            eq(s.pollSeen.workflowPath, workflowPath),
            gte(s.pollSeen.createdAt, since),
            // An idempotency marker (#1094) repeats the run its dispatch marker already counts.
            notLike(s.pollSeen.event, "idem:%"),
          ),
          // Only markers that created a run count: a push or tick marker with no run (no trigger
          // match, skipped, dropped) used no run budget, and GitHub API use is limited
          // separately. A run that is untrusted or not yet classified is never counted, so it
          // cannot use the trusted budget.
          sql`(${s.runs.id} IS NOT NULL AND (${s.runs.trust} IS NULL OR ${s.runs.trust} NOT LIKE '{"class":"untrusted_pr"%'))`,
        ),
      );
    return Number(row?.n ?? 0);
  });
}

/**
 * A patch try run (#737) posts nothing, so it never owns a check name and never supersedes a real
 * run that shares its repo, sha and workflow. Every supersede query leaves try runs out.
 */
const notTryRun = (): SQL =>
  or(isNull(s.runs.plan), notLike(s.runs.plan, `${TRY_PLAN_PREFIX}%`)) as SQL;

/** Matches runs of the same repo as `run` (a run with no repo matches only runs with none). */
const sameRepoAs = (run: Run) =>
  run.repo === null ? isNull(s.runs.repo) : eq(s.runs.repo, run.repo);

/**
 * Older runs of the same org, project, repo, group, ref and workflow that sit in
 * `awaiting_approval` on environment holds alone (#1088): no job is running and no attempt is
 * leased or running, at least one job is held, and every held job is an environment hold (none is
 * a gate or untrusted-author hold). Queued jobs are allowed: they are dependents of a held job
 * and have not started. Only an auto-released release run supersedes these.
 */
async function olderEnvHeldRuns(db: Db, run: Run): Promise<Run[]> {
  if (!run.concurrencyGroup) return [];
  const candidates = await db.orm
    .select()
    .from(s.runs)
    .where(
      and(
        eq(s.runs.orgId, run.orgId),
        eq(s.runs.projectId, run.projectId),
        eq(s.runs.concurrencyGroup, run.concurrencyGroup),
        sameRepoAs(run),
        eq(s.runs.ref, run.ref),
        eq(s.runs.workflowPath, run.workflowPath),
        lt(s.runs.id, run.id),
        // A run whose only unfinished jobs are held keeps the status it was created with
        // (`queued`) until a job finishes, so it is told apart by its jobs below.
        // `running` too: a finished job beside a held one and its queued dependent aggregates
        // to `running`. The job checks below still skip any run that really started.
        inArray(s.runs.status, ["queued", "awaiting_approval", "running"]),
        notTryRun(),
      ),
    );
  const out: Run[] = [];
  for (const old of candidates) {
    const jobs = await db.orm
      .select()
      .from(s.jobs)
      .where(and(eq(s.jobs.orgId, old.orgId), eq(s.jobs.runId, old.id)));
    const attempts = await db.orm
      .select({ state: s.jobAttempts.state, leaseOwner: s.jobAttempts.leaseOwner })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(and(eq(s.jobs.orgId, old.orgId), eq(s.jobs.runId, old.id)));
    // A queued job (a dependent of the held one) is not a start: only a lease or a running job is.
    if (jobs.some((j) => j.state === "running")) continue;
    if (attempts.some((a) => a.state === "running" || a.leaseOwner !== null)) continue;
    const held = jobs.filter((j) => j.state === "awaiting_approval");
    if (held.length === 0 || held.some((j) => j.approvalKind !== "environment")) continue;
    out.push(old);
  }
  return out;
}

/** Unfinished runs of a run's concurrency group that are older than it. */
export async function olderUnfinished(db: Db, run: Run): Promise<Run[]> {
  if (!run.concurrencyGroup) return [];
  return db.orm
    .select()
    .from(s.runs)
    .where(
      and(
        eq(s.runs.orgId, run.orgId),
        eq(s.runs.projectId, run.projectId),
        eq(s.runs.concurrencyGroup, run.concurrencyGroup),
        // A group is per repo: a project can bind several, and one must not touch another's.
        sameRepoAs(run),
        lt(s.runs.id, run.id),
        inArray(s.runs.status, ["queued", "running", "awaiting_approval"]),
      ),
    );
}

/** Older runs of the same pull request and workflow that wait for approval. */
async function olderWaitingForPr(db: Db, run: Run): Promise<Run[]> {
  return db.orm
    .select()
    .from(s.runs)
    .where(
      and(
        eq(s.runs.orgId, run.orgId),
        eq(s.runs.projectId, run.projectId),
        eq(s.runs.workflowPath, run.workflowPath),
        sameRepoAs(run),
        run.prNumber === null ? sql`0` : eq(s.runs.prNumber, run.prNumber),
        lt(s.runs.id, run.id),
        eq(s.runs.status, "awaiting_approval"),
      ),
    );
}

/** Runs of one repo waiting for approval. A cap on this keeps strangers from filling the queue. */
export function countWaitingRuns(
  db: Db,
  scope: Scope,
  repo: string,
  /** A pull request whose waiting runs a new push is about to replace: not counted. */
  exceptPr?: number,
): Promise<number> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ n: count() })
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, scope.orgId),
          eq(s.runs.projectId, projectId),
          eq(s.runs.repo, repo.toLowerCase()),
          eq(s.runs.status, "awaiting_approval"),
          ...(exceptPr === undefined
            ? []
            : [sql`(${s.runs.prNumber} IS NULL OR ${s.runs.prNumber} != ${exceptPr})`]),
        ),
      );
    return Number(row?.n ?? 0);
  });
}

/**
 * The pull request runs of one repo that wait for approval, oldest first. Only runs made for a
 * pull request: a label can never release a held tag or any other run.
 */
export function listWaitingPrRuns(db: Db, scope: Scope, repo: string): Promise<Run[]> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    return h.orm
      .select()
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, scope.orgId),
          eq(s.runs.projectId, projectId),
          eq(s.runs.repo, repo.toLowerCase()),
          eq(s.runs.status, "awaiting_approval"),
          eq(s.runs.event, "pull_request"),
          sql`${s.runs.prNumber} IS NOT NULL`,
        ),
      )
      .orderBy(s.runs.createdAt, s.runs.id);
  });
}

export type EgressMode = "none" | "open" | "allowlist";

/** The project's default sandbox egress (`projects.egress`); `none` when the project is unknown. */
export function getProjectEgress(db: Db, scope: Scope): Promise<EgressMode> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ egress: s.projects.egress })
      .from(s.projects)
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .limit(1);
    const v = row?.egress;
    return v === "open" || v === "allowlist" ? v : "none";
  });
}

export type ChecksMode = "off" | "shadow" | "live";
export const CHECKS_MODES: readonly ChecksMode[] = ["off", "shadow", "live"];

/** The project's check-run reporting mode; `off` when unset or unknown. */
export function getProjectChecksMode(db: Db, scope: Scope): Promise<ChecksMode> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ mode: s.projects.checksMode })
      .from(s.projects)
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .limit(1);
    return row?.mode === "shadow" || row?.mode === "live" ? row.mode : "off";
  });
}

export function setProjectChecksMode(db: Db, scope: Scope, mode: ChecksMode): Promise<void> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [cur] = await h.orm
      .select({ mode: s.projects.checksMode })
      .from(s.projects)
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .limit(1);
    const before: ChecksMode = cur?.mode === "shadow" || cur?.mode === "live" ? cur.mode : "off";
    await h.orm
      .update(s.projects)
      .set({ checksMode: mode })
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)));
    // Checks turned on: skips dismissed while they were off get their check on the next sweep.
    if (mode !== "off") await clearRecentDismissals(h, { ...scope, projectId }, ["checks_off"]);
    // Off to on, or shadow to live: the latest run of each ref gets every job's current state
    // posted under the new mode (#630). A flip to off, or to the same mode, posts nothing.
    if (before !== mode && (mode === "live" || (mode === "shadow" && before === "off"))) {
      await markChecksBackfill(h, { ...scope, projectId }, before === "shadow");
    }
  });
}

/** The time a job attempt settled, else when it was created (the sweep windows run on it). */
const settledAt = sql<number>`coalesce(${s.jobAttempts.finishedAt}, ${s.jobAttempts.createdAt})`;

/** The marker `checks_repost` puts on a skipped attempt, so the skip sweep posts it at any age. */
export const REPOST_MARKER = "repost";

/** The marker on an attempt whose current state is still to be posted after a mode flip. */
export const BACKFILL_MARKER = "backfill";
/** Runs older than this are not backfilled (the same bound as the skipped-check sweep). */
export const BACKFILL_WINDOW_MS = 3 * 24 * 3600_000;

/**
 * Marks, for the reporter's next sweep, the jobs of the project's latest run per repo, ref and
 * workflow (within the window) that ran or are running. Skipped-without-attempt jobs need no mark:
 * the skip sweep posts them. Moving to `live` from `shadow` also forgets the stored check ids of
 * those attempts (and skips), so the real `turntable / <job>` checks are created, not the neutral
 * ones updated. The marker is the bookkeeping: it is cleared once the check is posted, so a
 * restart neither loses nor repeats the backfill.
 */
async function markChecksBackfill(
  h: Db,
  scope: Required<Scope>,
  forgetIds: boolean,
  now = Date.now(),
): Promise<number> {
  const runs = await h.run((x) =>
    x.orm
      .select({
        id: s.runs.id,
        repo: s.runs.repo,
        ref: s.runs.ref,
        workflowPath: s.runs.workflowPath,
      })
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, scope.orgId),
          eq(s.runs.projectId, scope.projectId),
          eq(s.runs.local, false),
          gte(s.runs.createdAt, now - BACKFILL_WINDOW_MS),
        ),
      )
      .orderBy(desc(s.runs.createdAt), desc(s.runs.id)),
  );
  const latest = new Map<string, string>();
  for (const r of runs) {
    if (!r.repo) continue;
    const key = JSON.stringify([r.repo, r.ref, r.workflowPath]);
    if (!latest.has(key)) latest.set(key, r.id);
  }
  const runIds = [...latest.values()];
  if (runIds.length === 0) return 0;
  const rows = await h.run((x) =>
    x.orm
      .select({ attempt: s.jobAttempts })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(and(eq(s.jobs.projectId, scope.projectId), inArray(s.jobs.runId, runIds))),
  );
  const newest = new Map<string, JobAttempt>();
  for (const { attempt } of rows) {
    const cur = newest.get(attempt.jobId);
    if (!cur || attempt.attempt > cur.attempt) newest.set(attempt.jobId, attempt);
  }
  const ran: string[] = [];
  const skipped: string[] = [];
  for (const a of newest.values()) {
    if (a.state === "queued") continue; // its start event posts it
    if (a.state === "skipped" && a.startedAt === null) skipped.push(a.id);
    else ran.push(a.id);
  }
  for (let i = 0; i < ran.length; i += 200) {
    const ids = ran.slice(i, i + 200);
    await h.run((x) =>
      x.orm
        .update(s.jobAttempts)
        .set({
          checkDismissedAt: null,
          checkDismissedReason: BACKFILL_MARKER,
        })
        .where(and(eq(s.jobAttempts.projectId, scope.projectId), inArray(s.jobAttempts.id, ids))),
    );
    // Forget the old check ids, except a check still queued: its sweep closes it (as cancelled,
    // under the old mode's name) and forgets it then, so it never stays queued on the forge.
    if (forgetIds) {
      await h.run((x) =>
        x.orm
          .update(s.jobAttempts)
          .set({ checkRunId: null, checkQueuedAt: null, checkQueuedMode: null })
          .where(
            and(
              eq(s.jobAttempts.projectId, scope.projectId),
              inArray(s.jobAttempts.id, ids),
              isNull(s.jobAttempts.checkQueuedAt),
            ),
          ),
      );
    }
  }
  if (forgetIds) {
    for (let i = 0; i < skipped.length; i += 200) {
      const ids = skipped.slice(i, i + 200);
      await h.run((x) =>
        x.orm
          .update(s.jobAttempts)
          .set({
            checkRunId: null,
            checkQueuedAt: null,
            checkQueuedMode: null,
            skipCheckClaimedAt: null,
            checkDismissedAt: null,
          })
          .where(
            and(
              eq(s.jobAttempts.projectId, scope.projectId),
              inArray(s.jobAttempts.id, ids),
              isNull(s.jobAttempts.checkQueuedAt),
            ),
          ),
      );
    }
  }
  return ran.length + (forgetIds ? skipped.length : 0);
}

/** Attempts marked for backfill and not yet settled, newest first. */
export function listBackfillAttempts(
  db: Db,
  opts: { limit: number },
): Promise<{ attempt: JobAttempt; job: Job; run: Run }[]> {
  return db.run((h) =>
    h.orm
      .select({ attempt: s.jobAttempts, job: s.jobs, run: s.runs })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .innerJoin(s.runs, eq(s.runs.id, s.jobs.runId))
      .where(
        and(
          eq(s.jobAttempts.checkDismissedReason, BACKFILL_MARKER),
          isNull(s.jobAttempts.checkDismissedAt),
        ),
      )
      .orderBy(desc(s.jobAttempts.id))
      .limit(opts.limit),
  );
}

/** Settles a backfill mark: the check is posted (no reason) or there is nothing to post (why). */
export function settleBackfill(
  db: Db,
  scope: Scope,
  attemptId: string,
  now: number,
  nothing?: DismissReason,
): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .update(s.jobAttempts)
      .set(
        nothing
          ? { checkDismissedAt: now, checkDismissedReason: nothing }
          : { checkDismissedAt: null, checkDismissedReason: null },
      )
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          and(
            eq(s.jobAttempts.id, attemptId),
            eq(s.jobAttempts.checkDismissedReason, BACKFILL_MARKER),
          )!,
        ),
      );
  });
}

/** The audiences the project's jobs may mint OIDC tokens for, or null when any audience is allowed. */
export function getProjectOidcAudiences(db: Db, scope: Scope): Promise<string[] | null> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ a: s.projects.oidcAudiences })
      .from(s.projects)
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .limit(1);
    if (!row?.a) return null;
    try {
      const v: unknown = JSON.parse(row.a);
      // A stored value that is not a list of strings is treated as a list that allows nothing,
      // never as "any audience": a damaged restriction must not widen access.
      return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : [];
    } catch {
      return [];
    }
  });
}

/** Sets the allowed audiences, or clears the restriction with null. Returns false for no such project. */
export function setProjectOidcAudiences(
  db: Db,
  scope: Scope,
  audiences: readonly string[] | null,
): Promise<boolean> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const rows = await h.orm
      .update(s.projects)
      .set({ oidcAudiences: audiences === null ? null : JSON.stringify([...audiences]) })
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .returning({ id: s.projects.id });
    return rows.length > 0;
  });
}

/** The forge check run stored on an attempt, if one was created. */
export function getAttemptCheckRunId(
  db: Db,
  scope: Scope,
  attemptId: string,
): Promise<string | null> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({ id: s.jobAttempts.checkRunId })
      .from(s.jobAttempts)
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          eq(s.jobAttempts.id, attemptId),
        ),
      )
      .limit(1);
    return row?.id ?? null;
  });
}

/** The check run stored on an attempt with the mode it was posted under (null: stored before modes). */
export function getAttemptCheckRun(
  db: Db,
  scope: Scope,
  attemptId: string,
): Promise<{ id: string; mode: string | null } | null> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({ id: s.jobAttempts.checkRunId, mode: s.jobAttempts.checkQueuedMode })
      .from(s.jobAttempts)
      .where(scoped(scope, ATTEMPT_SCOPE, eq(s.jobAttempts.id, attemptId)))
      .limit(1);
    return row?.id != null ? { id: row.id, mode: row.mode } : null;
  });
}

/**
 * Attempts that ended `skipped` without ever starting (the scheduler resolved the job: a false
 * `if:`, a failed need, every shard path-skipped) and have no forge check yet and were not dismissed, newest first, across
 * every org (system work for the check reporter). An attempt that ran and was skipped by its
 * runner has `started_at` and is reported through the observer instead.
 */
export function listUnreportedSkips(
  db: Db,
  opts: { since: number; limit: number },
): Promise<{ attempt: JobAttempt; job: Job; run: Run }[]> {
  return db.run((h) =>
    h.orm
      .select({ attempt: s.jobAttempts, job: s.jobs, run: s.runs })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .innerJoin(s.runs, eq(s.runs.id, s.jobs.runId))
      .where(
        and(
          eq(s.jobAttempts.state, "skipped"),
          isNull(s.jobAttempts.startedAt),
          isNull(s.jobAttempts.checkRunId),
          // A dismissal made while the job waited (#733) does not hide its skipped check.
          or(
            isNull(s.jobAttempts.checkDismissedAt),
            like(s.jobAttempts.checkDismissedReason, "queued:%"),
          ),
          eq(s.runs.local, false),
          // The window is on when the job settled, not when it was created: a run held for days
          // and then approved settles now, and its checks are not moot (#1082). A repost marker
          // (`checks_repost`) overrides it.
          or(gte(settledAt, opts.since), eq(s.jobAttempts.checkDismissedReason, REPOST_MARKER)),
        ),
      )
      .orderBy(desc(s.jobAttempts.id))
      .limit(opts.limit),
  );
}

/**
 * The runs the summary comment of a pull request shows (#735): the newest run of each workflow
 * file, among the runs of the newest commit that has one. Runs of an older commit are left out.
 * A run held for an untrusted author and not yet approved is left out whole: its job and workflow
 * names come from a fork and must not be published under the App before a person approves.
 */
export function listPrSummaryRuns(
  db: Db,
  o: { orgId: string; projectId: string; repo: string; prNumber: number },
): Promise<Run[]> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select()
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, o.orgId),
          eq(s.runs.projectId, o.projectId),
          eq(s.runs.repo, o.repo),
          eq(s.runs.prNumber, o.prNumber),
          eq(s.runs.local, false),
          or(
            isNotNull(s.runs.approval),
            sql`NOT EXISTS (SELECT 1 FROM ${s.jobs} WHERE ${s.jobs.runId} = ${s.runs.id} AND ${s.jobs.approvalKind} = 'untrusted_author')`,
          ),
        ),
      )
      .orderBy(desc(s.runs.id));
    const head = rows[0];
    if (!head) return [];
    const seen = new Set<string>();
    const out: Run[] = [];
    for (const r of rows) {
      if (r.sha !== head.sha || seen.has(r.workflowPath)) continue;
      seen.add(r.workflowPath);
      out.push(r);
    }
    return out;
  });
}

/**
 * True when a run has been superseded (#648): a job of it was cancelled by a newer run of its
 * concurrency group, or a newer run exists for the same repo, sha and workflow file (for example
 * the re-ingest after a draft PR is marked ready). Its skipped checks must not be posted: the
 * newer run owns the check names on that sha, and GitHub shows the newest check run per name.
 */
export function isRunSuperseded(db: Db, run: Run): Promise<boolean> {
  return db.run(async (h) => {
    const [newer] = await h.orm
      .select({ id: s.runs.id })
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, run.orgId),
          eq(s.runs.projectId, run.projectId),
          eq(s.runs.workflowPath, run.workflowPath),
          sameRepoAs(run),
          run.sha === null ? isNull(s.runs.sha) : eq(s.runs.sha, run.sha),
          sql`${s.runs.id} > ${run.id}`,
          eq(s.runs.local, false),
          notTryRun(),
        ),
      )
      .limit(1);
    if (newer) return true;
    const [cut] = await h.orm
      .select({ id: s.jobAttempts.id })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(
        and(
          eq(s.jobs.runId, run.id),
          eq(s.jobAttempts.state, "cancelled"),
          or(
            like(s.jobAttempts.errorClass, `${SUPERSEDED_BY_RUN}%`),
            like(s.jobAttempts.errorClass, `${REPLACED_BY_PENDING_RUN}%`),
          ),
        ),
      )
      .limit(1);
    return cut !== undefined;
  });
}

/**
 * How a run was superseded: `same_sha` when a newer run of the same workflow exists on its commit
 * (or the run that cancelled it is on that commit), `other_sha` when a concurrency group cancelled
 * it from a run on another commit, `none` otherwise. The old commit can still be a PR head in the
 * `other_sha` case, so its queued check must not pass a required check (#733).
 */
export async function supersedeKind(db: Db, run: Run): Promise<"none" | "same_sha" | "other_sha"> {
  return db.run(async (h) => {
    const [newer] = await h.orm
      .select({ id: s.runs.id })
      .from(s.runs)
      .where(
        and(
          eq(s.runs.orgId, run.orgId),
          eq(s.runs.projectId, run.projectId),
          eq(s.runs.workflowPath, run.workflowPath),
          sameRepoAs(run),
          run.sha === null ? isNull(s.runs.sha) : eq(s.runs.sha, run.sha),
          sql`${s.runs.id} > ${run.id}`,
          eq(s.runs.local, false),
          notTryRun(),
        ),
      )
      .limit(1);
    if (newer) return "same_sha";
    const cuts = await h.orm
      .select({ errorClass: s.jobAttempts.errorClass })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(
        and(
          eq(s.jobs.runId, run.id),
          eq(s.jobAttempts.state, "cancelled"),
          or(
            like(s.jobAttempts.errorClass, `${SUPERSEDED_BY_RUN}%`),
            like(s.jobAttempts.errorClass, `${REPLACED_BY_PENDING_RUN}%`),
          ),
        ),
      );
    if (cuts.length === 0) return "none";
    for (const c of cuts) {
      const head = [SUPERSEDED_BY_RUN, REPLACED_BY_PENDING_RUN].find((x) =>
        c.errorClass?.startsWith(x),
      );
      const byId = head ? c.errorClass?.slice(head.length).trim().split(" ")[0] : undefined;
      if (!byId) continue;
      const [by] = await h.orm
        .select({ sha: s.runs.sha })
        .from(s.runs)
        .where(
          and(
            eq(s.runs.id, byId),
            eq(s.runs.orgId, run.orgId),
            eq(s.runs.projectId, run.projectId),
          ),
        )
        .limit(1);
      if (by && (by.sha ?? null) === (run.sha ?? null)) return "same_sha";
    }
    return "other_sha";
  });
}

/**
 * The jobs of NEWER runs of the same repo and sha (any workflow) that already hold a check run
 * (#648). A check for a (sha, name) one of them holds must not be created by an older run: GitHub
 * shows the most recently created check run per name.
 */
export function listNewerCheckedJobs(
  db: Db,
  run: Run,
): Promise<{ job: Job; run: Run; checkMode: string | null }[]> {
  return db.run((h) =>
    h.orm
      .select({
        job: s.jobs,
        run: s.runs,
        queuedMode: s.jobAttempts.checkQueuedMode,
      })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .innerJoin(s.runs, eq(s.runs.id, s.jobs.runId))
      .where(
        and(
          eq(s.runs.orgId, run.orgId),
          eq(s.runs.projectId, run.projectId),
          sameRepoAs(run),
          run.sha === null ? isNull(s.runs.sha) : eq(s.runs.sha, run.sha),
          sql`${s.runs.id} > ${run.id}`,
          sql`${s.jobAttempts.checkRunId} is not null`,
          notTryRun(),
        ),
      )
      .then((rows) =>
        rows.map((r) => ({
          job: r.job,
          run: r.run,
          checkMode: r.queuedMode,
        })),
      ),
  );
}

/** Marks a skipped attempt as having nothing to post (and why), so the sweep stops selecting it. */
export function dismissSkippedCheck(
  db: Db,
  scope: Scope,
  attemptId: string,
  now: number,
  reason: DismissReason,
): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .update(s.jobAttempts)
      .set({ checkDismissedAt: now, checkDismissedReason: reason })
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          eq(s.jobAttempts.id, attemptId),
        ),
      );
  });
}

/**
 * Takes the exclusive claim to post an attempt's skipped check: one conditional UPDATE, atomic on
 * both dialects. It wins only while the attempt has no check and no live claim (none, or one
 * older than `ttlMs`, whose holder is presumed dead). The winner alone creates the check, and
 * gets back its claim stamp (`now`) to release with. `null` means the claim was not won.
 */
export function claimSkippedCheck(
  db: Db,
  scope: Scope,
  attemptId: string,
  now: number,
  ttlMs: number,
): Promise<number | null> {
  return db.run(async (h) => {
    const rows = await h.orm
      .update(s.jobAttempts)
      .set({ skipCheckClaimedAt: now })
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          and(
            eq(s.jobAttempts.id, attemptId),
            isNull(s.jobAttempts.checkRunId),
            or(
              isNull(s.jobAttempts.skipCheckClaimedAt),
              lt(s.jobAttempts.skipCheckClaimedAt, now - ttlMs),
            ),
          ),
        ),
      )
      .returning({ id: s.jobAttempts.id });
    return rows.length > 0 ? now : null;
  });
}

/**
 * Drops a claim whose post failed, so the next sweep retries without waiting out the TTL. It
 * clears only the claim stamped `claimedAt`: if this holder stalled past the TTL and another
 * worker retook the claim, that live claim is left alone.
 */
export function releaseSkippedCheckClaim(
  db: Db,
  scope: Scope,
  attemptId: string,
  claimedAt: number,
): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .update(s.jobAttempts)
      .set({ skipCheckClaimedAt: null })
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          and(
            eq(s.jobAttempts.id, attemptId),
            isNull(s.jobAttempts.checkRunId),
            eq(s.jobAttempts.skipCheckClaimedAt, claimedAt),
          ),
        ),
      );
  });
}

export function setAttemptCheckRunId(
  db: Db,
  scope: Scope,
  attemptId: string,
  checkRunId: string,
  mode: string | null,
): Promise<void> {
  // The mode is kept on every stored id, not only queued ones: a superseded run's check is covered
  // only by a newer holder whose check provably carries the same mode's name.
  return db.run(async (h) => {
    await h.orm
      .update(s.jobAttempts)
      .set({ checkRunId, checkQueuedMode: mode })
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          eq(s.jobAttempts.id, attemptId),
        ),
      );
  });
}

const ATTEMPT_SCOPE = { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId };

/**
 * Records a check posted as `queued` (#733): its id, when, and the mode whose name it carries, so
 * a sweep can close it later and a mode flip never reuses a check under the wrong name.
 */
export function setAttemptCheckQueued(
  db: Db,
  scope: Scope,
  attemptId: string,
  checkRunId: string,
  now: number,
  mode: string,
): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .update(s.jobAttempts)
      .set({ checkRunId, checkQueuedAt: now, checkQueuedMode: mode })
      .where(scoped(scope, ATTEMPT_SCOPE, eq(s.jobAttempts.id, attemptId)));
  });
}

/** The check no longer waits (it is running or completed): forget the queued mark, keep its mode. */
export function clearAttemptCheckQueued(db: Db, scope: Scope, attemptIds: string[]): Promise<void> {
  return db.run(async (h) => {
    if (attemptIds.length === 0) return;
    await h.orm
      .update(s.jobAttempts)
      .set({ checkQueuedAt: null })
      .where(scoped(scope, ATTEMPT_SCOPE, inArray(s.jobAttempts.id, attemptIds)));
  });
}

/** Forgets a queued check an attempt cannot reuse (its mode changed): the next post makes a new one. */
export function forgetAttemptQueuedCheck(
  db: Db,
  scope: Scope,
  attemptIds: string[],
): Promise<void> {
  return db.run(async (h) => {
    if (attemptIds.length === 0) return;
    await h.orm
      .update(s.jobAttempts)
      .set({ checkRunId: null, checkQueuedAt: null, checkQueuedMode: null })
      .where(scoped(scope, ATTEMPT_SCOPE, inArray(s.jobAttempts.id, attemptIds)));
  });
}

/** The queued mark of an attempt's check: when it was posted and under which mode, or null. */
export function getAttemptCheckQueued(
  db: Db,
  scope: Scope,
  attemptId: string,
  /** Also answer for a mark whose check id is gone (#1082): the sweep creates that check. */
  opts: { withoutId?: boolean } = {},
): Promise<{ at: number; mode: string | null } | null> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({
        at: s.jobAttempts.checkQueuedAt,
        id: s.jobAttempts.checkRunId,
        mode: s.jobAttempts.checkQueuedMode,
      })
      .from(s.jobAttempts)
      .where(scoped(scope, ATTEMPT_SCOPE, eq(s.jobAttempts.id, attemptId)))
      .limit(1);
    return row?.at != null && (row.id !== null || opts.withoutId === true)
      ? { at: row.at, mode: row.mode }
      : null;
  });
}

/**
 * Attempts still waiting for a sandbox that have no check yet (#733): a `queued` check is posted
 * for each. Not local runs, not dismissed, and within the window (a check on an old commit is moot).
 */
export function listAttemptsNeedingQueuedCheck(
  db: Db,
  opts: { since: number; limit: number },
): Promise<{ attempt: JobAttempt; job: Job; run: Run }[]> {
  return db.run((h) =>
    h.orm
      .select({ attempt: s.jobAttempts, job: s.jobs, run: s.runs })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .innerJoin(s.runs, eq(s.runs.id, s.jobs.runId))
      .where(
        and(
          eq(s.jobAttempts.state, "queued"),
          isNull(s.jobAttempts.checkRunId),
          isNull(s.jobAttempts.checkQueuedAt),
          isNull(s.jobAttempts.checkDismissedAt),
          eq(s.runs.local, false),
          // A run released from approval after days is live work, whatever its age (#1082).
          or(gte(s.jobAttempts.createdAt, opts.since), isNotNull(s.runs.approval)),
          // A dynamic matrix placeholder is renamed when it expands (#797): its legs get their own
          // checks, so a queued one under the template name would never be completed.
          sql`(${s.jobs.planned} IS NULL OR ${s.jobs.planned} NOT LIKE '%"dynamicMatrix"%')`,
        ),
      )
      .orderBy(desc(s.jobAttempts.id))
      .limit(opts.limit),
  );
}

/**
 * Attempts whose queued check is still pending although the attempt is no longer queued or
 * running (it was skipped or cancelled without ever starting, or superseded): a sweep completes
 * the check. An attempt that ran clears its mark through the event path.
 */
export function listSettledQueuedChecks(
  db: Db,
  opts: { since: number; limit: number },
): Promise<{ attempt: JobAttempt; job: Job; run: Run }[]> {
  return db.run((h) =>
    h.orm
      .select({ attempt: s.jobAttempts, job: s.jobs, run: s.runs })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .innerJoin(s.runs, eq(s.runs.id, s.jobs.runId))
      .where(
        and(
          isNotNull(s.jobAttempts.checkQueuedAt),
          inArray(s.jobAttempts.state, [
            "success",
            "failure",
            "infra_error",
            "cancelled",
            "skipped",
          ]),
          gte(settledAt, opts.since),
        ),
      )
      .orderBy(desc(s.jobAttempts.id))
      .limit(opts.limit),
  );
}

export function setProjectEgress(db: Db, scope: Scope, egress: EgressMode): Promise<void> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    await h.orm
      .update(s.projects)
      .set({ egress })
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)));
  });
}

/**
 * Applies a concurrency group to a run that was just created (call it in the same transaction,
 * after the run exists, so there is no moment with neither run).
 *
 * - `all` (`cancel-in-progress: true`): every older unfinished run of the group is cancelled,
 *   queued and running jobs alike.
 * - `pending` (no cancel-in-progress, GitHub's semantics): a group has at most one running run
 *   and one pending run. If a run is running, an older PENDING run (one that has not started) is
 *   replaced, that is cancelled, and this run waits as the new pending one. The running run is
 *   left alone, and this run's jobs are not claimed until it finishes (see `groupBlocked`).
 *
 * - `pending` with `queueMax > 0` (the project's `concurrency_queue_max`): pending runs are not
 *   replaced. They wait in order (a run is blocked by every older unfinished run, see
 *   `groupBlocked`). Only when more than `queueMax` runs would wait are the oldest queued ones
 *   cancelled; a run that has started is never cancelled, and while nothing in the group has
 *   started, the one next to start keeps its place too (once one is running, the oldest queued
 *   run is the next in line and is the first the cap cancels).
 *
 * Running attempts that were cancelled are reported (and announced on the abort bus after
 * commit) so their workers stop and their sandboxes are destroyed.
 */
export async function supersedeOlderRuns(
  db: Db,
  scope: Scope,
  run: Run,
  mode: "all" | "pending" = "all",
  queueMax = 0,
  /** An older run of the group was just cancelled for being held: the group counts as started. */
  assumeStarted = false,
): Promise<Superseded> {
  const out: Superseded = { runIds: [], running: [] };
  const older = (await olderUnfinished(db, run)).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (mode === "pending" && queueMax > 0) {
    const queued = older.filter((r) => r.status === "queued");
    // With nothing started, the oldest queued run is the one that runs next: it keeps its place.
    const pool = older.some((r) => r.status !== "queued") ? queued : queued.slice(1);
    const excess = pool.length + 1 - queueMax;
    for (const old of pool.slice(0, Math.max(0, excess))) {
      const res = await cancelRunJobs(db, scope, old.id, {
        errorClass: supersededReason(mode, run),
      });
      if (!res) continue;
      out.runIds.push(old.id);
      out.running.push(...res.running);
    }
    return out;
  }
  // "Started" means the aggregate is anything but queued: some job ran or is waiting on approval.
  const naturallyStarted = older.some((r) => r.status !== "queued");
  for (const old of older) {
    if (mode === "pending") {
      if (old.status !== "queued") continue;
      // A held run that was just superseded only unblocks queued runs of its own ref and workflow.
      if (
        !naturallyStarted &&
        !(assumeStarted && old.ref === run.ref && old.workflowPath === run.workflowPath)
      )
        continue;
    }
    const res = await cancelRunJobs(db, scope, old.id, {
      errorClass: supersededReason(mode, run),
    });
    if (!res) continue;
    out.runIds.push(old.id);
    out.running.push(...res.running);
  }
  return out;
}

/**
 * True when a run must wait for its concurrency group: it has not started and an older run of the
 * same group is still unfinished. The scheduler does not claim its jobs until then.
 */
export async function groupBlocked(db: Db, run: Run): Promise<boolean> {
  if (!run.concurrencyGroup || run.status !== "queued") return false;
  return (await olderUnfinished(db, run)).length > 0;
}

/**
 * Remembers a (repo, workflow, event, sha) the poller looked at and decided not to run (the
 * workflow's triggers did not match, e.g. a path filter), so it is not looked at again. No run is
 * created. Returns false when the key was already recorded.
 */
export function markPollSkipped(
  db: Db,
  scope: Scope,
  input: {
    repo: string;
    workflowPath: string;
    event: string;
    sha: string;
    now?: number | undefined;
    /** Sentinel stored as the run id; default "skipped". The PR baseline uses "baseline". */
    runId?: string | undefined;
  },
): Promise<boolean> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const rows = await h.orm
      .insert(s.pollSeen)
      .values({
        orgId: scope.orgId,
        projectId,
        repo: input.repo.toLowerCase(),
        workflowPath: input.workflowPath,
        event: input.event,
        sha: input.sha,
        // Sentinel for "no run" (a binding move writes "moved", see MOVED_RUN_ID in repos/github.ts).
        runId: input.runId ?? "skipped",
        ...(input.now === undefined ? {} : { createdAt: input.now }),
      })
      .onConflictDoNothing()
      .returning({ sha: s.pollSeen.sha });
    return rows.length > 0;
  });
}

/** When a marker was first written (epoch ms), or undefined when there is none. */
export function pollMarkedAt(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; event: string; sha: string },
): Promise<number | undefined> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ at: s.pollSeen.createdAt })
      .from(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.event, input.event),
          eq(s.pollSeen.sha, input.sha),
        ),
      )
      .limit(1);
    return row?.at;
  });
}

/** The `event` of the one marker of a sha that starts with `prefix` (no `%` or `_`), or undefined. */
export function pollMarkerEvent(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; sha: string; prefix: string },
): Promise<string | undefined> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ event: s.pollSeen.event })
      .from(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.sha, input.sha),
          like(s.pollSeen.event, `${input.prefix}%`),
        ),
      )
      .limit(1);
    return row?.event;
  });
}

/** The `sha` of every marker of a repo and workflow whose event is exactly `event`. */
export function listPollMarkerShas(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; event: string },
): Promise<string[]> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const rows = await h.orm
      .select({ sha: s.pollSeen.sha })
      .from(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.event, input.event),
          eq(s.pollSeen.runId, "skipped"),
        ),
      )
      .limit(50);
    return rows.map((r) => r.sha);
  });
}

/** Removes a marker written by `markPollSkipped` (only ones that are state, never ones that made a run). */
export function clearPollMarker(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; event: string; sha: string },
): Promise<void> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    await h.orm
      .delete(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.event, input.event),
          eq(s.pollSeen.sha, input.sha),
          eq(s.pollSeen.runId, "skipped"),
        ),
      );
  });
}

/** Whether the key was already handled (run created or deliberately skipped). */
export function pollSeen(
  db: Db,
  scope: Scope,
  input: { repo: string; workflowPath: string; event: string; sha: string },
): Promise<boolean> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ n: count() })
      .from(s.pollSeen)
      .where(
        and(
          eq(s.pollSeen.projectId, projectId),
          eq(s.pollSeen.repo, input.repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, input.workflowPath),
          eq(s.pollSeen.event, input.event),
          eq(s.pollSeen.sha, input.sha),
        ),
      );
    return Number(row?.n ?? 0) > 0;
  });
}

/**
 * A workflow's schedule marks: the latest `schedule:<tick>` marker (a max over the primary key
 * index, one row) and the baseline marker's time. Tick markers older than the latest one and
 * older than the hourly cap window (they still count as runs inside it) are deleted: only the
 * latest is ever read, so the rows stay bounded.
 */
export function scheduleMarks(
  db: Db,
  scope: Scope,
  repo: string,
  workflowPath: string,
  now: number,
): Promise<{ tick?: number | undefined; baseline?: number | undefined }> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const where = (...extra: SQL[]) =>
      and(
        eq(s.pollSeen.projectId, projectId),
        eq(s.pollSeen.repo, repo.toLowerCase()),
        eq(s.pollSeen.workflowPath, workflowPath),
        ...extra,
      );
    const [top] = await h.orm
      .select({ event: max(s.pollSeen.event) })
      .from(s.pollSeen)
      .where(where(like(s.pollSeen.event, "schedule:%")));
    const [base] = await h.orm
      .select({ at: s.pollSeen.createdAt })
      .from(s.pollSeen)
      .where(where(eq(s.pollSeen.event, SCHEDULE_BASELINE_EVENT)))
      .limit(1);
    let tick: number | undefined;
    if (top?.event) {
      const ms = Date.parse(top.event.slice("schedule:".length));
      if (!Number.isNaN(ms)) tick = ms;
      await h.orm
        .delete(s.pollSeen)
        .where(
          where(
            like(s.pollSeen.event, "schedule:%"),
            lt(s.pollSeen.event, top.event),
            lt(s.pollSeen.createdAt, now - 3_600_000),
          ),
        );
    }
    return { tick, baseline: base?.at };
  });
}

/** The sha the poller last handled for a repo and event (the `before` of the next push). */
export function lastPolledSha(
  db: Db,
  scope: Scope,
  repo: string,
  workflowPath: string,
  event: string,
): Promise<string | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({ sha: s.pollSeen.sha })
      .from(s.pollSeen)
      .where(
        scoped(
          scope,
          SEEN_COLS,
          eq(s.pollSeen.repo, repo.toLowerCase()),
          eq(s.pollSeen.workflowPath, workflowPath),
          eq(s.pollSeen.event, event),
        ),
      )
      .orderBy(desc(s.pollSeen.createdAt), desc(s.pollSeen.sha))
      .limit(1);
    return row?.sha;
  });
}

// ---- ingest from installation bindings ----

/** The project's ingest settings as stored (JSON text), or null when it is not ingested. */
export function getProjectIngest(db: Db, scope: Scope): Promise<string | null> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const [row] = await h.orm
      .select({ v: s.projects.ingestConfig })
      .from(s.projects)
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .limit(1);
    return row?.v ?? null;
  });
}

/**
 * Reads the project's ingest settings and holds the row until the transaction ends (`FOR UPDATE`
 * on Postgres), so a read-modify-write cannot lose a concurrent edit. SQLite's write transactions
 * are already exclusive, so there it is a plain read. Call it inside a transaction.
 */
export function getProjectIngestForUpdate(db: Db, scope: Scope): Promise<string | null> {
  if (DIALECT !== "pg") return getProjectIngest(db, scope);
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    const q = h.orm
      .select({ v: s.projects.ingestConfig })
      .from(s.projects)
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)))
      .limit(1) as unknown as { for(strength: "update"): Promise<{ v: string | null }[]> };
    const [row] = await q.for("update");
    return row?.v ?? null;
  });
}

export function setProjectIngest(db: Db, scope: Scope, json: string | null): Promise<void> {
  return db.run(async (h) => {
    const { projectId } = requireProject(scope);
    await h.orm
      .update(s.projects)
      .set({ ingestConfig: json })
      .where(and(eq(s.projects.id, projectId), eq(s.projects.orgId, scope.orgId)));
  });
}

/**
 * Every GitHub repo bound to a project that has ingest settings, with the org and project slugs
 * the poller targets. Intentionally unscoped (the poller serves every tenant); a project without
 * settings contributes nothing, so binding a repo never makes it ingested by itself.
 */
export function listIngestBindings(db: Db): Promise<
  {
    orgId: string;
    projectId: string;
    orgSlug: string;
    projectSlug: string;
    owner: string;
    repo: string;
    config: string;
    forgeRepoId: string | null;
    repoPublic: boolean;
  }[]
> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({
        orgId: s.orgs.id,
        projectId: s.projects.id,
        orgSlug: s.orgs.slug,
        projectSlug: s.projects.slug,
        owner: s.projectRepos.owner,
        repo: s.projectRepos.repo,
        config: s.projects.ingestConfig,
        forge: s.projectRepos.forge,
        forgeRepoId: s.projectRepos.forgeRepoId,
        repoPublic: s.projectRepos.repoPublic,
      })
      .from(s.projectRepos)
      .innerJoin(
        s.projects,
        and(
          eq(s.projects.id, s.projectRepos.projectId),
          eq(s.projects.orgId, s.projectRepos.orgId),
        ),
      )
      .innerJoin(s.orgs, eq(s.orgs.id, s.projects.orgId));
    return rows.flatMap((r) =>
      r.forge === "github" && r.config !== null
        ? [
            {
              orgId: r.orgId,
              projectId: r.projectId,
              orgSlug: r.orgSlug,
              projectSlug: r.projectSlug,
              owner: r.owner,
              repo: r.repo,
              config: r.config,
              forgeRepoId: r.forgeRepoId,
              repoPublic: r.repoPublic === 1,
            },
          ]
        : [],
    );
  });
}

/**
 * GitHub repos bound through an App installation, across every tenant (the poller serves all of
 * them), so the poller can read each with a token minted for that one repo.
 */
export function listInstalledRepos(db: Db): Promise<
  {
    orgSlug: string;
    projectSlug: string;
    owner: string;
    repo: string;
    installationId: string;
    forgeRepoId: string | null;
  }[]
> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({
        orgSlug: s.orgs.slug,
        projectSlug: s.projects.slug,
        owner: s.projectRepos.owner,
        repo: s.projectRepos.repo,
        forge: s.projectRepos.forge,
        installationId: s.projectRepos.installationId,
        forgeRepoId: s.projectRepos.forgeRepoId,
      })
      .from(s.projectRepos)
      .innerJoin(
        s.projects,
        and(
          eq(s.projects.id, s.projectRepos.projectId),
          eq(s.projects.orgId, s.projectRepos.orgId),
        ),
      )
      .innerJoin(s.orgs, eq(s.orgs.id, s.projects.orgId));
    return rows.flatMap((r) =>
      r.forge === "github" && r.installationId !== null
        ? [
            {
              orgSlug: r.orgSlug,
              projectSlug: r.projectSlug,
              owner: r.owner,
              repo: r.repo,
              installationId: r.installationId,
              forgeRepoId: r.forgeRepoId,
            },
          ]
        : [],
    );
  });
}

/**
 * `checks_repost` (#1082): forgets the stored forge check ids of a finished run's newest attempts
 * and marks them, so the reporter's next sweep creates and completes each check again from the
 * stored result, at any run age. Jobs that ran get the backfill mark; jobs skipped without an
 * attempt get the repost mark for the skip sweep (which says why they skipped). Posting finds an
 * existing check by name and external id first, so a check that did reach the forge is updated,
 * never duplicated. Returns the job keys marked and those left alone (not finished yet).
 */
export async function markRunChecksRepost(
  db: Db,
  scope: Scope,
  runId: string,
): Promise<{ marked: string[]; unfinished: string[] } | undefined> {
  return db.transaction(async (tx) => {
    const run = await tx.orm
      .select({ id: s.runs.id })
      .from(s.runs)
      .where(
        scoped(scope, { orgId: s.runs.orgId, projectId: s.runs.projectId }, eq(s.runs.id, runId)),
      )
      .limit(1);
    if (run.length === 0) return undefined;
    const rows = await tx.orm
      .select({ attempt: s.jobAttempts, jobKey: s.jobs.jobKey })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(
        scoped(
          scope,
          { orgId: s.jobs.orgId, projectId: s.jobs.projectId },
          eq(s.jobs.runId, runId),
        ),
      );
    const newest = new Map<string, { attempt: JobAttempt; jobKey: string }>();
    for (const r of rows) {
      const cur = newest.get(r.attempt.jobId);
      if (!cur || r.attempt.attempt > cur.attempt.attempt) newest.set(r.attempt.jobId, r);
    }
    const terminal = ["success", "failure", "infra_error", "cancelled", "skipped"];
    const marked: string[] = [];
    const unfinished: string[] = [];
    for (const { attempt, jobKey } of newest.values()) {
      if (!terminal.includes(attempt.state)) {
        unfinished.push(jobKey);
        continue;
      }
      const skippedUnrun = attempt.state === "skipped" && attempt.startedAt === null;
      await tx.orm
        .update(s.jobAttempts)
        .set({
          checkRunId: null,
          checkQueuedAt: null,
          checkQueuedMode: null,
          skipCheckClaimedAt: null,
          checkDismissedAt: null,
          checkDismissedReason: skippedUnrun ? REPOST_MARKER : BACKFILL_MARKER,
        })
        .where(
          and(eq(s.jobAttempts.id, attempt.id), eq(s.jobAttempts.projectId, attempt.projectId)),
        );
      marked.push(jobKey);
    }
    return { marked, unfinished };
  });
}
