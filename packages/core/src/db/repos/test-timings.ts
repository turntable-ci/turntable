// Per-file test durations and the shard plans built from them (#1039). Every row is scoped to a
// project. Retention is by count: the newest TIMING_BATCHES uploads per (workflow, job) are kept,
// older ones are deleted on every upload; plans older than PLAN_MAX_AGE_MS are deleted likewise.
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import { ulid } from "../ulid";
import { requireProject, type Scope } from "./scope";

export const TIMING_BATCHES = 30;
/** Distinct (workflow, job) pairs one project may hold timings for. */
export const MAX_TIMING_PAIRS = 200;
export const PLAN_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const CHUNK = 100;

export type FileMedianInput = { file: string; durationMs: number };

/** Records one upload. Throws `Error("too many pairs")` past MAX_TIMING_PAIRS new pairs. */
export function recordTestTimings(
  db: Db,
  scope: Scope,
  input: { workflow: string; job: string; files: readonly FileMedianInput[]; now: number },
): Promise<{ batchId: string; retainedBatches: number }> {
  const sc = requireProject(scope);
  return db.run(async (h) => {
    const at = and(eq(s.testTimings.orgId, sc.orgId), eq(s.testTimings.projectId, sc.projectId));
    const pair = and(
      at,
      eq(s.testTimings.workflow, input.workflow),
      eq(s.testTimings.job, input.job),
    );
    const existing = await h.orm
      .select({ n: sql<number>`count(*)` })
      .from(s.testTimings)
      .where(pair);
    if (Number(existing[0]?.n ?? 0) === 0) {
      const pairs = await h.orm
        .selectDistinct({ w: s.testTimings.workflow, j: s.testTimings.job })
        .from(s.testTimings)
        .where(at);
      if (pairs.length >= MAX_TIMING_PAIRS) throw new Error("too many pairs");
    }
    const batchId = ulid(input.now);
    for (let i = 0; i < input.files.length; i += CHUNK) {
      await h.orm.insert(s.testTimings).values(
        input.files.slice(i, i + CHUNK).map((f) => ({
          id: ulid(input.now),
          orgId: sc.orgId,
          projectId: sc.projectId,
          workflow: input.workflow,
          job: input.job,
          file: f.file,
          batchId,
          durationMs: f.durationMs,
          createdAt: input.now,
        })),
      );
    }
    const batches = await h.orm
      .selectDistinct({ id: s.testTimings.batchId })
      .from(s.testTimings)
      .where(pair)
      .orderBy(desc(s.testTimings.batchId));
    const stale = batches.slice(TIMING_BATCHES).map((b) => b.id);
    for (let i = 0; i < stale.length; i += CHUNK) {
      await h.orm
        .delete(s.testTimings)
        .where(and(pair, inArray(s.testTimings.batchId, stale.slice(i, i + CHUNK))));
    }
    await h.orm
      .delete(s.testShardPlans)
      .where(
        and(
          eq(s.testShardPlans.orgId, sc.orgId),
          eq(s.testShardPlans.projectId, sc.projectId),
          lt(s.testShardPlans.createdAt, input.now - PLAN_MAX_AGE_MS),
        ),
      );
    return { batchId, retainedBatches: Math.min(batches.length, TIMING_BATCHES) };
  });
}

/** Each file's durations from the newest `runs` uploads of the job, newest first. */
export function listTestDurations(
  db: Db,
  scope: Scope,
  q: { workflow: string; job: string; runs: number },
): Promise<Map<string, number[]>> {
  const sc = requireProject(scope);
  return db.run(async (h) => {
    const pair = and(
      eq(s.testTimings.orgId, sc.orgId),
      eq(s.testTimings.projectId, sc.projectId),
      eq(s.testTimings.workflow, q.workflow),
      eq(s.testTimings.job, q.job),
    );
    const batches = await h.orm
      .selectDistinct({ id: s.testTimings.batchId })
      .from(s.testTimings)
      .where(pair)
      .orderBy(desc(s.testTimings.batchId))
      .limit(q.runs);
    const out = new Map<string, number[]>();
    if (batches.length === 0) return out;
    const rows = await h.orm
      .select({ file: s.testTimings.file, ms: s.testTimings.durationMs })
      .from(s.testTimings)
      .where(
        and(
          pair,
          inArray(
            s.testTimings.batchId,
            batches.map((b) => b.id),
          ),
        ),
      )
      .orderBy(desc(s.testTimings.batchId));
    for (const r of rows) {
      const xs = out.get(r.file);
      if (xs) xs.push(r.ms);
      else out.set(r.file, [r.ms]);
    }
    return out;
  });
}

export type ShardPlanRow = { filesHash: string; assignment: string };

export function getShardPlan(
  db: Db,
  scope: Scope,
  k: { workflow: string; job: string; sha: string; total: number },
): Promise<ShardPlanRow | undefined> {
  const sc = requireProject(scope);
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ filesHash: s.testShardPlans.filesHash, assignment: s.testShardPlans.assignment })
      .from(s.testShardPlans)
      .where(planKey(sc, k));
    return rows[0];
  });
}

export function putShardPlan(
  db: Db,
  scope: Scope,
  k: { workflow: string; job: string; sha: string; total: number },
  plan: ShardPlanRow & { now: number },
): Promise<void> {
  const sc = requireProject(scope);
  return db.run(async (h) => {
    await h.orm
      .insert(s.testShardPlans)
      .values({
        id: ulid(plan.now),
        orgId: sc.orgId,
        projectId: sc.projectId,
        ...k,
        filesHash: plan.filesHash,
        assignment: plan.assignment,
        createdAt: plan.now,
      })
      .onConflictDoUpdate({
        target: [
          s.testShardPlans.orgId,
          s.testShardPlans.projectId,
          s.testShardPlans.workflow,
          s.testShardPlans.job,
          s.testShardPlans.sha,
          s.testShardPlans.total,
        ],
        set: { filesHash: plan.filesHash, assignment: plan.assignment, createdAt: plan.now },
      });
  });
}

function planKey(
  sc: { orgId: string; projectId: string },
  k: { workflow: string; job: string; sha: string; total: number },
) {
  return and(
    eq(s.testShardPlans.orgId, sc.orgId),
    eq(s.testShardPlans.projectId, sc.projectId),
    eq(s.testShardPlans.workflow, k.workflow),
    eq(s.testShardPlans.job, k.job),
    eq(s.testShardPlans.sha, k.sha),
    eq(s.testShardPlans.total, k.total),
  );
}
