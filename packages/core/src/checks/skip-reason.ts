import { OWN_IF_FALSE_SUFFIX, REPLACED_BY_PENDING_RUN, SUPERSEDED_BY_RUN } from "../db/repos";

/**
 * Why a job did not run (#669), normalised so a client never parses attempt error classes.
 * `if_false` and `path_filter` are the job's own choice and count as satisfied, as on GitHub; the
 * `needs_*` reasons mean a job it needs did not pass and must read as not green. `if_error` (the expression could not be evaluated) and `unknown` (no
 * recorded cause) are not a deliberate skip and are not satisfied.
 */
export const SKIP_REASONS = [
  "if_false",
  "if_error",
  "path_filter",
  "needs_failed",
  "needs_skipped",
  "needs_cancelled",
  "cancelled",
  "superseded",
  "unknown",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/**
 * Derived from the job's state and its newest attempt's error class, which the scheduler already
 * records: `dependency:<state>` for a skip caused by a need, `skipped: <reason>` for the job's own
 * skip, and the canceller's text for a cancel. A failed or infra_error need is `needs_failed`.
 * Null when the job was neither skipped nor cancelled.
 */
export function skipReasonOf(state: string, errorClass: string | null): SkipReason | null {
  if (state === "cancelled") {
    return errorClass !== null &&
      (errorClass.startsWith(SUPERSEDED_BY_RUN) || errorClass.startsWith(REPLACED_BY_PENDING_RUN))
      ? "superseded"
      : "cancelled";
  }
  if (state !== "skipped") return null;
  const ec = errorClass ?? "";
  if (ec.startsWith("dependency:")) {
    // A need did not succeed, but the job's own if: is false even when every need succeeds.
    if (ec.endsWith(OWN_IF_FALSE_SUFFIX)) return "if_false";
    const need = ec.slice("dependency:".length);
    if (need === "cancelled") return "needs_cancelled";
    if (need === "skipped") return "needs_skipped";
    return "needs_failed";
  }
  if (ec.startsWith("skipped: no shard paths changed")) return "path_filter";
  // Readiness records this text when the if: is true once every need succeeds (#669) and no need
  // failed or was cancelled, so a need skipped itself.
  if (ec === "skipped: if: success() is false") return "needs_skipped";
  if (ec.startsWith("skipped: cannot evaluate if:")) return "if_error";
  if (ec.startsWith("skipped: if:")) return "if_false";
  return "unknown";
}
