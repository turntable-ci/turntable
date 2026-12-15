// The job result cache's tables (#870, slice 1): successful results and the shadow record of what
// a lookup would have done. Nothing here reuses a result; the shadow row only records the answer.
import { and, count, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import type { Scope } from "./scope";
import { requireProject } from "./scope";
import { ulid } from "../ulid";

export type JobResultRow = typeof s.jobResults.$inferSelect;
export type JobResultShadowRow = typeof s.jobResultShadow.$inferSelect;

/** A shadow row with no conclusion after this long counts as a lost finish. */
const STALE_PENDING_MS = 86_400_000;

/** Shadow rows older than this are deleted by the sweep (the report's window is at most 90 days). */
export const SHADOW_RETENTION_MS = 90 * 86_400_000;

export type JobResultInput = {
  key: string;
  keyVersion: number;
  klass: string;
  event: string;
  tree: string;
  outputs: Record<string, string>;
  artifactIds: string[];
  sourceRunId: string;
  sourceJobId: string;
  sourceAttempt: number;
  durationMs: number;
  /** The key's input document (values of `vars.*` already hashed). */
  inputs: unknown;
  now: number;
  ttlMs: number;
};

/** Stores a success, replacing the older result of the same key and class. */
export function putJobResult(db: Db, scope: Scope, i: JobResultInput): Promise<void> {
  const { projectId } = requireProject(scope);
  return db.run(async (h) => {
    const row = {
      keyVersion: i.keyVersion,
      event: i.event,
      tree: i.tree,
      conclusion: "success",
      outputs: JSON.stringify(i.outputs),
      artifactIds: JSON.stringify(i.artifactIds),
      sourceRunId: i.sourceRunId,
      sourceJobId: i.sourceJobId,
      sourceAttempt: i.sourceAttempt,
      durationMs: Math.max(0, Math.round(i.durationMs)),
      inputs: JSON.stringify(i.inputs),
      createdAt: i.now,
      expiresAt: i.now + i.ttlMs,
    };
    await h.orm
      .insert(s.jobResults)
      .values({
        id: ulid(i.now),
        orgId: scope.orgId,
        projectId,
        key: i.key,
        klass: i.klass,
        ...row,
      })
      .onConflictDoUpdate({
        target: [s.jobResults.projectId, s.jobResults.key, s.jobResults.klass],
        set: row,
      });
  });
}

/** Every stored result of a key in this project (at most one per trust class), expired ones too. */
export function findJobResults(db: Db, scope: Scope, key: string): Promise<JobResultRow[]> {
  const { projectId } = requireProject(scope);
  return db.run((h) =>
    h.orm
      .select()
      .from(s.jobResults)
      .where(
        and(
          eq(s.jobResults.orgId, scope.orgId),
          eq(s.jobResults.projectId, projectId),
          eq(s.jobResults.key, key),
        ),
      ),
  );
}

export type ShadowInput = {
  runId: string;
  jobId: string;
  key: string | null;
  klass: string;
  eligible: boolean;
  reason: string | null;
  wouldHit: boolean;
  uplift: boolean;
  /** `digest`, `name`, or null when the job had no image identity at all. */
  imageIdentity: "digest" | "name" | null;
  source?: { resultId: string; runId: string; jobId: string };
  now: number;
};

/** Records the shadow decision for a job; a later attempt of the same job replaces it. */
export function putShadow(db: Db, scope: Scope, i: ShadowInput): Promise<void> {
  const { projectId } = requireProject(scope);
  return db.run(async (h) => {
    const row = {
      runId: i.runId,
      key: i.key,
      klass: i.klass,
      eligible: i.eligible ? 1 : 0,
      reason: i.reason,
      wouldHit: i.wouldHit ? 1 : 0,
      uplift: i.uplift ? 1 : 0,
      imageIdentity: i.imageIdentity,
      sourceResultId: i.source?.resultId ?? null,
      sourceRunId: i.source?.runId ?? null,
      sourceJobId: i.source?.jobId ?? null,
      conclusion: null,
      durationMs: null,
      createdAt: i.now,
      finishedAt: null,
    };
    await h.orm
      .insert(s.jobResultShadow)
      .values({ id: ulid(i.now), orgId: scope.orgId, projectId, jobId: i.jobId, ...row })
      .onConflictDoUpdate({ target: [s.jobResultShadow.jobId], set: row });
  });
}

/** Writes the job's real conclusion onto its shadow row (no row, no effect). */
export function finishShadow(
  db: Db,
  scope: Scope,
  jobId: string,
  o: { conclusion: string; durationMs?: number | undefined; now: number },
): Promise<void> {
  const { projectId } = requireProject(scope);
  return db.run(async (h) => {
    const t = s.jobResultShadow;
    const where = and(eq(t.orgId, scope.orgId), eq(t.projectId, projectId), eq(t.jobId, jobId));
    let durationMs = o.durationMs;
    if (durationMs === undefined) {
      // A re-attached or adopted attempt does not know when the job started: use the row's start.
      const [row] = await h.orm.select({ createdAt: t.createdAt }).from(t).where(where);
      durationMs = row ? o.now - row.createdAt : 0;
    }
    await h.orm
      .update(t)
      .set({
        conclusion: o.conclusion,
        durationMs: Math.max(0, Math.round(durationMs)),
        finishedAt: o.now,
      })
      .where(where);
  });
}

export type ResultCacheReport = {
  jobs: number;
  eligible: number;
  wouldHits: number;
  upliftHits: number;
  /** A would-hit whose real conclusion was `failure`: the work really failed. */
  falseHits: number;
  /** A would-hit whose job was cancelled: not evidence against reuse. */
  cancelledHits: number;
  /** A would-hit whose job ended in an infrastructure error: not evidence against reuse. */
  infraErrorHits: number;
  /** A would-hit whose job has not finished yet and started less than a day ago. */
  pendingHits: number;
  /** Rows of any kind with no conclusion that started more than a day ago: a lost finish. */
  stalePending: number;
  /** Ineligible reasons and lookup misses, count by reason. */
  misses: Record<string, number>;
  /** Run time of the would-hit jobs that really succeeded: what reuse would have saved. */
  savedMs: number;
  /** Would-hits and false hits split by how strongly the image was pinned. */
  byIdentity: Record<"digest" | "name", { wouldHits: number; falseHits: number }>;
};

/** Counts the shadow rows created in [from, to). */
export function resultCacheReport(
  db: Db,
  scope: Scope,
  from: number,
  to: number,
  now: number = to,
): Promise<ResultCacheReport> {
  const { projectId } = requireProject(scope);
  const staleBefore = now - STALE_PENDING_MS;
  return db.run(async (h) => {
    const t = s.jobResultShadow;
    const where = and(
      eq(t.orgId, scope.orgId),
      eq(t.projectId, projectId),
      gte(t.createdAt, from),
      lt(t.createdAt, to),
    );
    const [tot] = await h.orm
      .select({
        jobs: count(),
        eligible: sql<number>`coalesce(sum(${t.eligible}), 0)`,
        hits: sql<number>`coalesce(sum(${t.wouldHit}), 0)`,
        uplift: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 then ${t.uplift} else 0 end), 0)`,
        falseHits: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.conclusion} is not null and ${t.conclusion} not in ('success', 'cancelled', 'infra_error') then 1 else 0 end), 0)`,
        digestHits: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.imageIdentity} = 'digest' then 1 else 0 end), 0)`,
        nameHits: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.imageIdentity} = 'name' then 1 else 0 end), 0)`,
        digestFalse: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.imageIdentity} = 'digest' and ${t.conclusion} is not null and ${t.conclusion} not in ('success', 'cancelled', 'infra_error') then 1 else 0 end), 0)`,
        nameFalse: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.imageIdentity} = 'name' and ${t.conclusion} is not null and ${t.conclusion} not in ('success', 'cancelled', 'infra_error') then 1 else 0 end), 0)`,
        cancelled: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.conclusion} = 'cancelled' then 1 else 0 end), 0)`,
        infraError: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.conclusion} = 'infra_error' then 1 else 0 end), 0)`,
        pending: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.conclusion} is null and ${t.createdAt} >= ${staleBefore} then 1 else 0 end), 0)`,
        stale: sql<number>`coalesce(sum(case when ${t.conclusion} is null and ${t.createdAt} < ${staleBefore} then 1 else 0 end), 0)`,
        savedMs: sql<number>`coalesce(sum(case when ${t.wouldHit} = 1 and ${t.conclusion} = 'success' then ${t.durationMs} else 0 end), 0)`,
      })
      .from(t)
      .where(where);
    const reasons = await h.orm
      .select({ reason: t.reason, n: count() })
      .from(t)
      .where(and(where, eq(t.wouldHit, 0)))
      .groupBy(t.reason);
    const misses: Record<string, number> = {};
    for (const r of reasons) misses[r.reason ?? "unknown"] = Number(r.n);
    return {
      jobs: Number(tot?.jobs ?? 0),
      eligible: Number(tot?.eligible ?? 0),
      wouldHits: Number(tot?.hits ?? 0),
      upliftHits: Number(tot?.uplift ?? 0),
      falseHits: Number(tot?.falseHits ?? 0),
      cancelledHits: Number(tot?.cancelled ?? 0),
      infraErrorHits: Number(tot?.infraError ?? 0),
      pendingHits: Number(tot?.pending ?? 0),
      stalePending: Number(tot?.stale ?? 0),
      misses,
      savedMs: Number(tot?.savedMs ?? 0),
      byIdentity: {
        digest: {
          wouldHits: Number(tot?.digestHits ?? 0),
          falseHits: Number(tot?.digestFalse ?? 0),
        },
        name: { wouldHits: Number(tot?.nameHits ?? 0), falseHits: Number(tot?.nameFalse ?? 0) },
      },
    };
  });
}

/** Deletes expired results and old shadow rows, across projects. Returns what it removed. */
export function sweepJobResults(
  db: Db,
  now: number,
): Promise<{ results: number; shadows: number }> {
  return db.run(async (h) => {
    const dead = await h.orm
      .select({ id: s.jobResults.id })
      .from(s.jobResults)
      .where(lt(s.jobResults.expiresAt, now))
      .limit(1000);
    if (dead.length > 0)
      await h.orm.delete(s.jobResults).where(
        inArray(
          s.jobResults.id,
          dead.map((d) => d.id),
        ),
      );
    const old = await h.orm
      .select({ id: s.jobResultShadow.id })
      .from(s.jobResultShadow)
      .where(lt(s.jobResultShadow.createdAt, now - SHADOW_RETENTION_MS))
      .limit(1000);
    if (old.length > 0)
      await h.orm.delete(s.jobResultShadow).where(
        inArray(
          s.jobResultShadow.id,
          old.map((d) => d.id),
        ),
      );
    return { results: dead.length, shadows: old.length };
  });
}

/** One stored result's footprint, for the eviction pass. */
export type JobResultSize = {
  id: string;
  orgId: string;
  projectId: string;
  bytes: number;
  createdAt: number;
  expiresAt: number;
};

/** Every stored result with its approximate size (the stored outputs and key inputs, in characters). */
export function listJobResultSizes(db: Db): Promise<JobResultSize[]> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({
        id: s.jobResults.id,
        orgId: s.jobResults.orgId,
        projectId: s.jobResults.projectId,
        bytes: sql<number>`length(${s.jobResults.outputs}) + length(${s.jobResults.inputs}) + length(${s.jobResults.key}) + 256`,
        createdAt: s.jobResults.createdAt,
        expiresAt: s.jobResults.expiresAt,
      })
      .from(s.jobResults);
    return rows.map((r) => ({ ...r, bytes: Number(r.bytes) }));
  });
}

/** Deletes results by id, in batches. Returns how many rows went. */
export function deleteJobResults(db: Db, ids: readonly string[]): Promise<number> {
  return db.run(async (h) => {
    for (let i = 0; i < ids.length; i += 500)
      await h.orm.delete(s.jobResults).where(inArray(s.jobResults.id, ids.slice(i, i + 500)));
    return ids.length;
  });
}
