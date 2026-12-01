// Feedback (#732): notes from agents and people about Turntable itself. Written inside the
// caller's own org; read and triaged across orgs by the instance administrator only.
import { and, desc, eq, lt } from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import type { FeedbackKind, FeedbackStatus } from "../schema";
import { ulid } from "../ulid";
import type { Scope } from "./scope";

export type FeedbackRow = typeof s.feedback.$inferSelect;
export type FeedbackWithOrg = FeedbackRow & { orgSlug: string };

export function insertFeedback(
  db: Db,
  scope: Scope,
  input: {
    principalKind: string;
    principalId: string;
    kind: FeedbackKind;
    text: string;
    runId?: string | undefined;
    jobId?: string | undefined;
    now: number;
  },
): Promise<FeedbackRow> {
  return db.run(async (h) => {
    const rows = await h.orm
      .insert(s.feedback)
      .values({
        id: ulid(input.now),
        orgId: scope.orgId,
        projectId: scope.projectId ?? null,
        principalKind: input.principalKind,
        principalId: input.principalId,
        kind: input.kind,
        text: input.text,
        runId: input.runId ?? null,
        jobId: input.jobId ?? null,
        createdAt: input.now,
      })
      .returning();
    return rows[0]!;
  });
}

/** Newest first, across every org (the instance administrator's view). */
export function listFeedback(
  db: Db,
  q: { status?: FeedbackStatus; kind?: FeedbackKind; beforeId?: string; limit: number },
): Promise<FeedbackWithOrg[]> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ f: s.feedback, orgSlug: s.orgs.slug })
      .from(s.feedback)
      .innerJoin(s.orgs, eq(s.orgs.id, s.feedback.orgId))
      .where(
        and(
          q.status ? eq(s.feedback.status, q.status) : undefined,
          q.kind ? eq(s.feedback.kind, q.kind) : undefined,
          q.beforeId ? lt(s.feedback.id, q.beforeId) : undefined,
        ),
      )
      .orderBy(desc(s.feedback.id))
      .limit(q.limit);
    return rows.map((r) => ({ ...r.f, orgSlug: r.orgSlug }));
  });
}

/** Sets the status of one entry; undefined when there is no such id. */
export function triageFeedback(
  db: Db,
  id: string,
  patch: { status: FeedbackStatus; note: string | null; by: string; now: number },
): Promise<FeedbackWithOrg | undefined> {
  return db.run(async (h) => {
    const rows = await h.orm
      .update(s.feedback)
      .set({
        status: patch.status,
        triageNote: patch.note,
        triagedBy: patch.by,
        triagedAt: patch.now,
      })
      .where(eq(s.feedback.id, id))
      .returning();
    const row = rows[0];
    if (!row) return undefined;
    const [org] = await h.orm.select().from(s.orgs).where(eq(s.orgs.id, row.orgId));
    return { ...row, orgSlug: org?.slug ?? "" };
  });
}
