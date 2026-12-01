import type { Job } from "@/api/types";

const LABELS: Record<NonNullable<Job["skipReason"]>, string> = {
  if_false: "its if: was false",
  if_error: "its if: could not be evaluated",
  path_filter: "no paths changed",
  needs_failed: "a needed job failed",
  needs_skipped: "a needed job was skipped",
  needs_cancelled: "a needed job was cancelled",
  cancelled: "cancelled",
  superseded: "superseded by a newer run",
  unknown: "reason not recorded",
};

/** The reason shown next to a skipped job (#669); null when the job has none. */
export function skipReasonLabel(job: Pick<Job, "state" | "skipReason">): string | null {
  if (!job.skipReason || job.state !== "skipped") return null;
  return LABELS[job.skipReason] ?? null;
}
