// Sandbox usage: the one definition behind the Usage page, quotas and `instance_run_summary`, so
// what is shown and what is limited cannot differ (#598). Only an attempt with a recorded
// `sandbox_created_at` counts (one that never made a sandbox counts 0). It runs from there to
// `sandbox_destroyed_at`, else to the attempt's `finished_at`, and only a still-running attempt
// runs to now. An estimated end (no confirmed destroy) never exceeds the attempt's recorded
// sandbox TTL. The interval is clipped to the window. An attempt's own duration also covers
// waiting for provider capacity, so it is not used.
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db, Orm } from "..";
import * as s from "../schema";
import { asBigint, greatestOf, leastOf } from "../sql-dialect";
import { PREEMPTED } from "./lease";
import { yieldProjects } from "./project-settings";
import { type Scope, scoped } from "./scope";

const DAY_MS = 86_400_000;

export interface SandboxDay {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  /** Sandbox time that fell on this day, in seconds (to the millisecond). */
  seconds: number;
  minutes: number;
  /** Attempts whose sandbox was alive at some point of this day. */
  attempts: number;
  /** Of those, how many are still running: their end is now, so the figure is an estimate. */
  estimated: number;
}

export interface SandboxUsageWindow {
  /** Epoch ms, inclusive. */
  from: number;
  /** Epoch ms, exclusive. */
  to: number;
  /** The clock: where a sandbox still alive ends. */
  now: number;
}

/** The start of the UTC day containing `ms`. */
export const utcDayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;
const dayName = (start: number): string => new Date(start).toISOString().slice(0, 10);
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

export interface Span {
  orgId: string;
  projectId: string;
  jobId: string;
  /** The attempt was preempted (#355): its time is reported apart from useful time. */
  preempted: boolean;
  start: number;
  end: number;
  confirmed: boolean;
}

/**
 * The longest a sandbox can stay alive after its recorded create time, so an attempt created
 * before `window.from - MAX_SPAN` cannot overlap the window, and `sandboxSpans` leaves it out by a
 * range bound on `(org_id, sandbox_created_at)` instead of reading the org's whole history.
 *
 * Why 48 hours: the job runner asks the provider for a TTL of `timeoutSeconds + 900`, default
 * 3600 + 900 = 4500 s (job-exec.ts), and a provider cap shortens it (Daytona: 30 min, policy.ts;
 * the effective value is stored as `sandbox_ttl_seconds`). An attempt with a TTL ends at
 * `min(end, created + ttl)`, and the provider destroys the sandbox at that TTL, so a recorded
 * destroy follows it closely. The TTL is a per-job request, not a global cap (Docker has none,
 * and the job timeout is an operator setting), so no config value bounds it; 48 h is two orders
 * above the default and far above any cap, and it is a margin, not a limit on sandboxes.
 * The one thing it drops: an attempt older than that with no destroy, no finish and no TTL
 * (stuck "running" or lost), which today would count as alive up to now. That is an unbounded
 * estimate for a row nothing will ever close, and the scheduler's reconcile ends such rows.
 */
export const MAX_SPAN_MS = 48 * 3_600_000;

/** The rows `sandboxSpans` reads (exported so a test can ask the database for its plan). */
export function spanRowsQuery(orm: Orm, scope: Partial<Scope>, w: SandboxUsageWindow) {
  return orm
    .select({
      created: s.jobAttempts.sandboxCreatedAt,
      destroyed: s.jobAttempts.sandboxDestroyedAt,
      finished: s.jobAttempts.finishedAt,
      state: s.jobAttempts.state,
      ttl: s.jobAttempts.sandboxTtlSeconds,
      orgId: s.jobAttempts.orgId,
      projectId: s.jobAttempts.projectId,
      jobId: s.jobAttempts.jobId,
      errorClass: s.jobAttempts.errorClass,
    })
    .from(s.jobAttempts)
    .where(spanWhere(scope, w));
}

/**
 * Where an attempt's sandbox life ends: the confirmed destroy, else the finish, else now for a
 * running attempt (`live`: an estimate), else its start (lost: counts 0). An estimate never
 * outlives the recorded TTL.
 */
export function sandboxEnd(
  r: {
    created: number | null;
    destroyed: number | null;
    finished: number | null;
    state: string;
    ttl: number | null;
  },
  now: number,
): { end: number; live: boolean } {
  const begin = r.created as number;
  if (r.destroyed !== null) return { end: r.destroyed, live: false };
  const live = r.finished === null && r.state === "running";
  let end = r.finished ?? (live ? now : begin);
  if (r.ttl !== null && r.ttl > 0) end = Math.min(end, begin + r.ttl * 1000);
  return { end, live };
}

/**
 * The sandbox lives of attempts that overlap the window, for an org, a project or (no org) the
 * whole instance. Only attempts with a recorded sandbox create time have one.
 */
export async function sandboxSpans(
  db: Db,
  scope: Partial<Scope>,
  w: SandboxUsageWindow,
): Promise<Span[]> {
  const rows = await db.run((h) => spanRowsQuery(h.orm, scope, w));
  return rows.flatMap((r) => {
    const begin = r.created as number;
    const { end: e, live } = sandboxEnd(r, w.now);
    const end = Math.max(begin, e);
    return [
      {
        orgId: r.orgId,
        projectId: r.projectId,
        jobId: r.jobId,
        preempted: r.errorClass === PREEMPTED,
        start: begin,
        end,
        confirmed: !live,
      },
    ];
  });
}

const overlap = (a: Span, from: number, to: number): number =>
  Math.max(0, Math.min(a.end, to) - Math.max(a.start, from));

/** Sandbox ms inside [from, to) over a set of spans. */
export const spanMs = (all: Span[], from: number, to: number): number =>
  all.reduce((n, sp) => n + overlap(sp, from, to), 0);

/** Per-day figures for a set of spans. Days with no usage are still listed. */
function dayRows(all: Span[], w: SandboxUsageWindow): SandboxDay[] {
  const out: SandboxDay[] = [];
  for (let d = utcDayStart(w.from); d < w.to; d += DAY_MS) {
    const from = Math.max(d, w.from);
    const to = Math.min(d + DAY_MS, w.to);
    let ms = 0;
    let attempts = 0;
    let estimated = 0;
    for (const sp of all) {
      const o = overlap(sp, from, to);
      if (o === 0 && !(sp.start >= from && sp.start < to)) continue;
      ms += o;
      attempts += 1;
      if (!sp.confirmed) estimated += 1;
    }
    const seconds = round3(ms / 1000);
    out.push({ day: dayName(d), seconds, minutes: round3(seconds / 60), attempts, estimated });
  }
  return out;
}

/** Sandbox time, per UTC day, for the days the window covers. Days with no usage are still listed. */
export async function sandboxUsage(
  db: Db,
  scope: Scope,
  w: SandboxUsageWindow,
): Promise<SandboxDay[]> {
  return dayRows(await sandboxSpans(db, scope, w), w);
}

export interface ProjectSandboxUsage {
  projectId: string;
  slug: string;
  name: string;
  /** The project's `scheduling_class`. Minutes of preempted attempts count to the project. */
  schedulingClass: "normal" | "yield";
  days: SandboxDay[];
  /** Attempts of the project preempted in the window (a yield project only; #355). */
  preemptions: number;
  /** Sandbox seconds of those attempts: counted in `days`, and reported apart here as waste. */
  preemptedSeconds: number;
  /** The jobs preempted most, with their counts (at most `TOP_PREEMPTED_JOBS`). */
  preemptedJobs: { jobId: string; jobKey: string; runId: string; preemptions: number }[];
}

const TOP_PREEMPTED_JOBS = 10;

/**
 * The same figures per project, for the projects that had a sandbox alive in the window (a project
 * with no usage is left out). The scope narrows it exactly as it does `sandboxUsage`, so a project
 * token sees only its own project, and each day's rows across projects add up to the org's day.
 */
export async function sandboxUsageByProject(
  db: Db,
  scope: Scope,
  w: SandboxUsageWindow,
): Promise<ProjectSandboxUsage[]> {
  const all = await sandboxSpans(db, scope, w);
  const byProject = new Map<string, Span[]>();
  for (const sp of all) {
    const list = byProject.get(sp.projectId);
    if (list) list.push(sp);
    else byProject.set(sp.projectId, [sp]);
  }
  if (byProject.size === 0) return [];
  const projects = await db.run((h) =>
    h.orm
      .select({ id: s.projects.id, slug: s.projects.slug, name: s.projects.name })
      .from(s.projects)
      .where(eq(s.projects.orgId, scope.orgId)),
  );
  const meta = new Map(projects.map((p) => [p.id, p]));
  const yielding = await yieldProjects(db);
  const preemptedIds = [...new Set(all.filter((sp) => sp.preempted).map((sp) => sp.jobId))];
  const jobRows =
    preemptedIds.length === 0
      ? []
      : await db.run((h) =>
          h.orm
            .select({ id: s.jobs.id, jobKey: s.jobs.jobKey, runId: s.jobs.runId })
            .from(s.jobs)
            .where(and(eq(s.jobs.orgId, scope.orgId), inArray(s.jobs.id, preemptedIds))),
        );
  const jobMeta = new Map(jobRows.map((j) => [j.id, j]));
  return [...byProject.entries()]
    .map(([projectId, list]) => {
      const lost = list.filter((sp) => sp.preempted);
      const perJob = new Map<string, number>();
      for (const sp of lost) perJob.set(sp.jobId, (perJob.get(sp.jobId) ?? 0) + 1);
      return {
        projectId,
        slug: meta.get(projectId)?.slug ?? projectId,
        name: meta.get(projectId)?.name ?? projectId,
        schedulingClass: yielding.has(projectId) ? ("yield" as const) : ("normal" as const),
        days: dayRows(list, w),
        preemptions: lost.length,
        preemptedSeconds: round3(lost.reduce((n, sp) => n + overlap(sp, w.from, w.to), 0) / 1000),
        preemptedJobs: [...perJob.entries()]
          .filter(([id]) => jobMeta.has(id))
          .map(([id, n]) => ({
            jobId: id,
            jobKey: jobMeta.get(id)!.jobKey,
            runId: jobMeta.get(id)!.runId,
            preemptions: n,
          }))
          .sort((a, b) => b.preemptions - a.preemptions || a.jobId.localeCompare(b.jobId))
          .slice(0, TOP_PREEMPTED_JOBS),
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The attempt-level `where` shared by the span rows and the SQL sum. */
function spanWhere(scope: Partial<Scope>, w: SandboxUsageWindow): SQL | undefined {
  return and(
    scope.orgId === undefined ? undefined : eq(s.jobAttempts.orgId, scope.orgId),
    scope.projectId === undefined ? undefined : eq(s.jobAttempts.projectId, scope.projectId),
    isNotNull(s.jobAttempts.sandboxCreatedAt),
    lt(s.jobAttempts.sandboxCreatedAt, w.to),
    gte(s.jobAttempts.sandboxCreatedAt, w.from - MAX_SPAN_MS),
    or(
      gt(s.jobAttempts.sandboxDestroyedAt, w.from),
      and(
        isNull(s.jobAttempts.sandboxDestroyedAt),
        or(isNull(s.jobAttempts.finishedAt), gt(s.jobAttempts.finishedAt, w.from)),
      ),
    ),
  );
}

/**
 * The same arithmetic as `sandboxSpans` plus `overlap`, in SQL: the end is the destroy, else the
 * finish, else now for a running attempt (else the create time), capped by the TTL when there is
 * no destroy, and never before the create time. Returns the overlap in ms and whether the span is
 * an estimate (still running with no destroy).
 */
function overlapSql(w: SandboxUsageWindow): { ms: SQL; live: SQL } {
  const c = s.jobAttempts.sandboxCreatedAt;
  const est = sql`coalesce(${s.jobAttempts.finishedAt}, case when ${s.jobAttempts.state} = 'running' then ${asBigint(w.now)} else ${c} end)`;
  const capped = sql`case when ${s.jobAttempts.sandboxTtlSeconds} > 0 then ${leastOf(est, sql`${c} + ${s.jobAttempts.sandboxTtlSeconds} * 1000`)} else ${est} end`;
  const end = greatestOf(
    sql`${c}`,
    sql`case when ${s.jobAttempts.sandboxDestroyedAt} is not null then ${s.jobAttempts.sandboxDestroyedAt} else ${capped} end`,
  );
  const ms = greatestOf(
    sql`cast(0 as bigint)`,
    sql`${leastOf(end, asBigint(w.to))} - ${greatestOf(sql`${c}`, asBigint(w.from))}`,
  );
  const live = sql`${s.jobAttempts.sandboxDestroyedAt} is null and ${s.jobAttempts.finishedAt} is null and ${s.jobAttempts.state} = 'running'`;
  return { ms, live };
}

/**
 * Sandbox ms inside the window per (org, project), summed by the database: no attempt row reaches
 * JS, so the claim and poll paths cost one aggregate however many attempts the window holds (#891).
 * `estimated` counts the running spans that overlap it.
 */
export function sandboxMsQuery(orm: Orm, scope: Partial<Scope>, w: SandboxUsageWindow) {
  const { ms, live } = overlapSql(w);
  return orm
    .select({
      orgId: s.jobAttempts.orgId,
      projectId: s.jobAttempts.projectId,
      ms: sql<number>`coalesce(sum(${ms}), 0)`.mapWith(Number),
      estimated:
        sql<number>`coalesce(sum(case when ${live} and ${ms} > 0 then 1 else 0 end), 0)`.mapWith(
          Number,
        ),
    })
    .from(s.jobAttempts)
    .where(spanWhere(scope, w))
    .groupBy(s.jobAttempts.orgId, s.jobAttempts.projectId);
}

export async function sandboxMsByProject(
  db: Db,
  scope: Partial<Scope>,
  w: SandboxUsageWindow,
): Promise<{ orgId: string; projectId: string; ms: number; estimated: number }[]> {
  return db.run((h) => sandboxMsQuery(h.orm, scope, w));
}

/** Total sandbox seconds in a window, for a quota that limits a rolling period. */
export async function sandboxSeconds(
  db: Db,
  scope: Scope,
  w: SandboxUsageWindow,
): Promise<{ seconds: number; estimated: number }> {
  const rows = await sandboxMsByProject(db, scope, w);
  let ms = 0;
  let estimated = 0;
  for (const r of rows) {
    ms += r.ms;
    estimated += r.estimated;
  }
  return { seconds: round3(ms / 1000), estimated };
}

/**
 * How long recent attempts of a provider took from their start to the create's return (#829),
 * newest first, for the org in `scope`. Covers the capacity wait too, as the attempt records it.
 */
export async function recentCreateDurations(
  db: Db,
  scope: Scope,
  provider: string,
  limit = 50,
): Promise<number[]> {
  const rows = await db.orm
    .select({ started: s.jobAttempts.startedAt, created: s.jobAttempts.sandboxCreatedAt })
    .from(s.jobAttempts)
    .where(
      scoped(
        scope,
        { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
        eq(s.jobAttempts.provider, provider),
        isNotNull(s.jobAttempts.startedAt),
        isNotNull(s.jobAttempts.sandboxCreatedAt),
      ),
    )
    .orderBy(desc(s.jobAttempts.sandboxCreatedAt))
    .limit(limit);
  return rows.map((r) => r.created! - r.started!).filter((ms) => ms >= 0);
}

/**
 * The token and every token it minted, directly or not, revoked ones included (#739). A token's
 * budget covers its whole subtree: a child inherits the cap but counts on its own actor, so
 * minting, using and revoking children must not shed the usage.
 */
export async function tokenSubtreeIds(db: Db, orgId: string, tokenId: string): Promise<string[]> {
  const rows = await db.run((h) =>
    h.orm
      .select({ id: s.apiTokens.id, createdBy: s.apiTokens.createdBy })
      .from(s.apiTokens)
      .where(eq(s.apiTokens.orgId, orgId)),
  );
  const kids = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.createdBy.startsWith("token:")) continue;
    const parent = r.createdBy.slice("token:".length);
    kids.set(parent, [...(kids.get(parent) ?? []), r.id]);
  }
  const out = [tokenId];
  for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i]!) ?? []));
  return [...new Set(out)];
}

/**
 * Sandbox use of the runs one token and its descendants started (#739), over the 24 hours before
 * `now`: the attempts of runs whose `actor` is `token:<id>` (what `run_dispatch` stores), for the
 * token and every token below it. `resetAt(capMinutes)` is
 * the first moment the rolling-day usage is under the cap again if nothing new starts: usage
 * falls as old sandbox time leaves the window, at one second per second for each sandbox that
 * entered it then (swept piecewise between span starts and ends).
 */
export async function tokenSandboxUsage(
  db: Db,
  scope: Scope,
  tokenId: string,
  now: number,
): Promise<{ minutes: number; resetAt: (capMinutes: number) => number }> {
  const w = { from: now - DAY_MS, to: now, now };
  const actors = (await tokenSubtreeIds(db, scope.orgId, tokenId)).map((id) => `token:${id}`);
  const rows = await db.run((h) =>
    h.orm
      .select({
        created: s.jobAttempts.sandboxCreatedAt,
        destroyed: s.jobAttempts.sandboxDestroyedAt,
        finished: s.jobAttempts.finishedAt,
        state: s.jobAttempts.state,
        ttl: s.jobAttempts.sandboxTtlSeconds,
        orgId: s.jobAttempts.orgId,
        projectId: s.jobAttempts.projectId,
        jobId: s.jobAttempts.jobId,
        errorClass: s.jobAttempts.errorClass,
      })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .innerJoin(s.runs, eq(s.runs.id, s.jobs.runId))
      .where(and(spanWhere({ orgId: scope.orgId }, w), inArray(s.runs.actor, actors))),
  );
  const spans: Span[] = rows.map((r) => {
    const begin = r.created as number;
    const { end, live } = sandboxEnd(r, now);
    return {
      orgId: r.orgId,
      projectId: r.projectId,
      jobId: r.jobId,
      preempted: r.errorClass === PREEMPTED,
      start: begin,
      end: Math.max(begin, end),
      confirmed: !live,
    };
  });
  return {
    minutes: spanMs(spans, w.from, w.to) / 60_000,
    resetAt(capMinutes) {
      const cap = capMinutes * 60_000;
      // Usage at a later time T (no new sandboxes; running ones are held at their end `now`).
      const at = (T: number): number => spanMs(spans, T - DAY_MS, now);
      if (at(now) < cap) return now;
      const marks = [
        ...new Set(
          spans.flatMap((sp) => [sp.start + DAY_MS, sp.end + DAY_MS]).filter((m) => m > now),
        ),
      ].sort((a, b) => a - b);
      let prevT = now;
      for (const m of marks) {
        if (at(m) < cap) {
          // Linear between prevT and m: find where it crosses the cap.
          const hi = at(prevT);
          const lo = at(m);
          return Math.ceil(prevT + ((hi - cap) / (hi - lo || 1)) * (m - prevT)) + 1;
        }
        prevT = m;
      }
      return prevT;
    },
  };
}
