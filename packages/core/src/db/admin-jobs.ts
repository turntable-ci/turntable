// Background jobs of the instance administrator (#1018): `instance_db_stats` and
// `instance_db_vacuum` take longer than a proxy waits for a reply, so the op starts the work and
// returns a job id at once, and a status op reads the outcome. Jobs live in this process only: a
// restart forgets them (a vacuum that was running is rolled back by SQLite, nothing is half done).
import { randomBytes } from "node:crypto";

export type AdminJobState = "running" | "done" | "failed";

export type AdminJob = {
  id: string;
  kind: string;
  state: AdminJobState;
  startedAt: number;
  finishedAt: number | null;
  /** What the job is doing now, for a status call. */
  phase: string;
  result: Record<string, unknown> | null;
  error: string | null;
};

const KEEP_FINISHED = 20;
const jobs = new Map<string, AdminJob>();

/** Starts `run` in the background. It never rejects: a failure is recorded on the job. */
export function startAdminJob(
  kind: string,
  run: (setPhase: (phase: string) => void) => Promise<Record<string, unknown>>,
  now: () => number = Date.now,
): AdminJob {
  const job: AdminJob = {
    id: `job_${randomBytes(9).toString("hex")}`,
    kind,
    state: "running",
    startedAt: now(),
    finishedAt: null,
    phase: "starting",
    result: null,
    error: null,
  };
  jobs.set(job.id, job);
  void (async () => {
    try {
      job.result = await run((p) => {
        job.phase = p;
      });
      job.state = "done";
      job.phase = "done";
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      job.state = "failed";
      job.phase = "failed";
    } finally {
      job.finishedAt = now();
      prune();
    }
  })();
  return job;
}

export function getAdminJob(id: string): AdminJob | undefined {
  return jobs.get(id);
}

/** The running job of a kind, if any (one vacuum at a time). */
export function runningAdminJob(kind: string): AdminJob | undefined {
  for (const j of jobs.values()) if (j.kind === kind && j.state === "running") return j;
  return undefined;
}

function prune(): void {
  const finished = [...jobs.values()].filter((j) => j.state !== "running");
  for (const j of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) {
    jobs.delete(j.id);
  }
}

/** TEST ONLY: forget every job. */
export function resetAdminJobs(): void {
  jobs.clear();
}
