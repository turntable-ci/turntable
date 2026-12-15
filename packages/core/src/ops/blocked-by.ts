// Why a queued job or run is not progressing (#1087): the one call `get_run` answers, so a
// concurrency wait is not mistaken for a dependency fault.
import { z } from "zod";
import { olderUnfinished } from "../db/repos";
import type { Db } from "../db";
import type { Run } from "../db/repos";
import { APPROVAL_KINDS } from "../db/schema";

const KINDS = [
  "concurrency",
  "needs",
  "approval",
  "project_cap",
  "org_cap",
  "instance_cap",
  "quota",
  "yield",
  "drain",
] as const;
type Kind = (typeof KINDS)[number];

const fields = {
  kind: z
    .enum(KINDS)
    .describe(
      "What holds it: `concurrency` (an older run holds the concurrency group), `needs` (jobs it needs have not finished), `approval` (a human approval or environment hold), or a cap, quota, yield or drain reason from the scheduler.",
    ),
  reason: z.string().describe("The waiting_reason it maps to (`quota:<metric>` for a quota)."),
  group: z.string().nullable().describe("The concurrency group, for `concurrency`."),
  run_ids: z
    .array(z.string())
    .describe("For `concurrency`: the older unfinished runs of the group that hold it."),
  job_keys: z.array(z.string()).describe("For `needs`: the keys of the unfinished jobs."),
  approval_kind: z
    .enum(APPROVAL_KINDS)
    .nullable()
    .describe("For `approval`: why the job waits for a human."),
};

export const jobBlockedBySchema = z.object(fields).nullable();
export const runBlockedBySchema = z.array(
  z.object({
    ...fields,
    job_ids: z.array(z.string()).describe("The queued or held jobs this entry covers."),
  }),
);

export type JobBlockedBy = NonNullable<z.infer<typeof jobBlockedBySchema>>;

type JobLike = {
  id: string;
  jobKey: string;
  state: string;
  needs: string;
  approvalKind: string | null;
};

const CAP_KINDS: Record<string, Kind> = {
  project_cap: "project_cap",
  org_cap: "org_cap",
  instance_cap: "instance_cap",
  yield: "yield",
  drain: "drain",
};

/** The older unfinished runs of a queued run's group: its holders; empty when it is not held. */
export async function groupHolders(
  db: Db,
  run: Run,
): Promise<{ group: string; runIds: string[] } | undefined> {
  if (!run.concurrencyGroup || run.status !== "queued") return undefined;
  const older = await olderUnfinished(db, run);
  if (older.length === 0) return undefined;
  return { group: run.concurrencyGroup, runIds: older.map((r) => r.id).sort() };
}

/**
 * What holds each job of a run. Only a queued job or one held for approval is blocked; the
 * concurrency hold is read live, the same predicate the scheduler uses.
 */
export function jobsBlockedBy(
  jobs: JobLike[],
  latestReason: (jobId: string) => string | null,
  holders: { group: string; runIds: string[] } | undefined,
): Map<string, JobBlockedBy> {
  const out = new Map<string, JobBlockedBy>();
  const unfinished = new Set(
    jobs
      .filter(
        (j) => j.state === "queued" || j.state === "running" || j.state === "awaiting_approval",
      )
      .map((j) => j.jobKey),
  );
  const base = { group: null, run_ids: [], job_keys: [], approval_kind: null };
  for (const job of jobs) {
    if (job.state === "awaiting_approval") {
      out.set(job.id, {
        ...base,
        kind: "approval",
        reason: "approval",
        approval_kind: job.approvalKind as (typeof APPROVAL_KINDS)[number] | null,
      });
      continue;
    }
    if (job.state !== "queued") continue;
    if (holders) {
      out.set(job.id, {
        ...base,
        kind: "concurrency",
        reason: "concurrency",
        group: holders.group,
        run_ids: holders.runIds,
      });
      continue;
    }
    const waiting = (JSON.parse(job.needs) as string[]).filter((k) => unfinished.has(k));
    if (waiting.length > 0) {
      out.set(job.id, { ...base, kind: "needs", reason: "needs", job_keys: waiting });
      continue;
    }
    const reason = latestReason(job.id);
    if (!reason) continue;
    const kind = reason.startsWith("quota:") ? "quota" : CAP_KINDS[reason];
    if (kind) out.set(job.id, { ...base, kind, reason });
  }
  return out;
}

/** The run-level summary: the job entries folded by what holds them. */
export function summarizeBlockedBy(
  byJob: Map<string, JobBlockedBy>,
): z.infer<typeof runBlockedBySchema> {
  const groups = new Map<string, z.infer<typeof runBlockedBySchema>[number]>();
  for (const [jobId, b] of byJob) {
    const key = `${b.kind}|${b.reason}|${b.group ?? ""}|${b.approval_kind ?? ""}|${b.run_ids.join(",")}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { ...b, job_keys: [...b.job_keys], job_ids: [jobId] });
    else {
      g.job_ids.push(jobId);
      for (const k of b.job_keys) if (!g.job_keys.includes(k)) g.job_keys.push(k);
    }
  }
  return [...groups.values()];
}
