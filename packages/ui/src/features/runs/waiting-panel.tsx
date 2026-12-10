import { Link } from "@tanstack/react-router";
import { formatDuration } from "@/lib/format";
import type { JobAttempt } from "@/api/types";

const WHY: Record<string, string> = {
  needs: "waiting for the jobs it needs (or its concurrency group)",
  project_cap: "the project's concurrency cap is reached",
  org_cap: "the org's concurrency cap is reached",
  instance_cap: "the instance's concurrency cap is reached",
  yield: "other projects' work goes first (yield class)",
  drain: "the instance is draining",
  approval: "waiting for an approval",
  claimable: "next in line to start",
  provider_capacity: "the sandbox provider has no room yet; the attempt is running",
};

/** Says why a queued attempt waits, and where its queued time went once it has started. */
export function reasonText(reason: string): string {
  if (reason.startsWith("quota:")) return `the org's ${reason.slice(6)} quota is reached`;
  return WHY[reason] ?? reason;
}

export function WaitingPanel({ attempt }: { attempt: JobAttempt | null }) {
  if (!attempt) return null;
  const by = Object.entries(attempt.queuedMsByReason ?? {}).filter(([, ms]) => ms > 0);
  if (!attempt.waitingReason && by.length === 0) return null;
  return (
    <div className="mt-4 rounded-md border border-border px-3.5 py-2 text-[13px]" role="status">
      {attempt.waitingReason ? (
        <p className="text-foreground">
          {attempt.waitingReason === "provider_capacity" ? "Waiting" : "Queued"}:{" "}
          {reasonText(attempt.waitingReason)}
          <span className="ml-1 font-mono text-xs text-dim">({attempt.waitingReason})</span>
        </p>
      ) : null}
      {by.length > 0 ? (
        <p className="text-dim">
          {attempt.waitingReason ? "Queued so far: " : "Queued before it started: "}
          {by
            .toSorted((a, b) => b[1] - a[1])
            .map(([r, ms]) => `${r} ${formatDuration(ms)}`)
            .join(", ")}
        </p>
      ) : null}
    </div>
  );
}

const PHASE_LABELS = [
  ["checkout", "checkout"],
  ["resolve", "action resolution"],
  ["provider_create", "provider create"],
  ["upload", "upload"],
  ["setup", "setup"],
] as const;

/** Where the time before the first step went (#1032), so a slow phase is blamed on the right part. */
export function PhasesPanel({ attempt }: { attempt: JobAttempt | null }) {
  const p = attempt?.phases;
  if (!p) return null;
  const shown = PHASE_LABELS.flatMap(([k, label]) => {
    const ms = p[k];
    return ms === null || ms === undefined ? [] : [{ label, ms }];
  });
  if (shown.length === 0) return null;
  const slowest = Math.max(...shown.map((s) => s.ms));
  return (
    <div className="mt-4 rounded-md border border-border px-3.5 py-2 text-[13px]">
      <p className="text-dim">
        Start-up phases:{" "}
        {shown.map((s, i) => (
          <span key={s.label}>
            {i > 0 ? ", " : ""}
            <span className={s.ms === slowest && slowest >= 30_000 ? "text-foreground" : ""}>
              {s.label} {formatDuration(s.ms)}
            </span>
          </span>
        ))}
      </p>
    </div>
  );
}

/** Run ids are ULIDs. */
const RUN_ID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

/** Only these causes name a run; any other ULID in a reason (a token id, say) is not one. */
const NAMES_RUN =
  /^(superseded by a newer run|replaced by a newer pending run|replaced by a newer push to the pull request \(run) /;

/** Capitalises the reason, so "cancelled by token" does not read "Cancelled: cancelled by token". */
function reasonLabel(before: string): string {
  return /^cancelled\b/i.test(before)
    ? before.charAt(0).toUpperCase() + before.slice(1)
    : `Cancelled: ${before}`;
}

/** Says why a cancelled attempt was cancelled, and links the run that superseded it (#888). */
export function CancelPanel({
  attempt,
  orgSlug,
  projectSlug,
}: {
  attempt: JobAttempt | null;
  orgSlug: string;
  projectSlug: string;
}) {
  return (
    <CancelReason reason={attempt?.cancelReason} orgSlug={orgSlug} projectSlug={projectSlug} />
  );
}

/** The distinct cancel reasons of each job's latest attempt, when that attempt is cancelled. Earlier attempts a retry or rerun replaced say nothing about the run now. */
export function RunCancelReasons({
  attempts,
  orgSlug,
  projectSlug,
}: {
  attempts: JobAttempt[];
  orgSlug: string;
  projectSlug: string;
}) {
  const latest = new Map<string, JobAttempt>();
  for (const a of attempts) {
    const cur = latest.get(a.jobId);
    if (!cur || a.attempt > cur.attempt) latest.set(a.jobId, a);
  }
  const reasons = [
    ...new Set(
      [...latest.values()]
        .filter((a) => a.state === "cancelled")
        .map((a) => a.cancelReason)
        .filter((r): r is string => !!r),
    ),
  ];
  return (
    <>
      {reasons.map((r) => (
        <CancelReason key={r} reason={r} orgSlug={orgSlug} projectSlug={projectSlug} />
      ))}
    </>
  );
}

function CancelReason({
  reason,
  orgSlug,
  projectSlug,
}: {
  reason: string | null | undefined;
  orgSlug: string;
  projectSlug: string;
}) {
  if (!reason) return null;
  const id = NAMES_RUN.test(reason) ? RUN_ID.exec(reason)?.[0] : undefined;
  const [before = reason, after = ""] = id ? reason.split(id, 2) : [reason];
  return (
    <div className="mt-4 rounded-md border border-border px-3.5 py-2 text-[13px]" role="status">
      <p className="text-foreground">
        {reasonLabel(before)}
        {id ? (
          <Link
            to="/$org/$project/runs/$runId"
            params={{ org: orgSlug, project: projectSlug, runId: id }}
            className="font-mono text-xs underline"
          >
            {id}
          </Link>
        ) : null}
        {after}
      </p>
    </div>
  );
}
