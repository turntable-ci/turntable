// Builds the spans of one finished attempt, and of its job and run when those are finished too.
// Every attribute comes from a fixed list of fields: identifiers, states, numbers and flags. Free
// text never goes in: no log line, no step name or command, no env value, no commit message, no
// secret. Step and workflow names stay out (a name can carry a pasted value); a step is named by its
// position and stage.
import type { AttemptStep, Job, JobAttempt, JobResultShadowRow, Project, Run } from "../db/repos";
import { type AttrValue, type Span, spanIdOf, traceIdOf } from "./otlp";

export interface AttemptTraceInput {
  project: Pick<Project, "slug"> | undefined;
  run: Run;
  job: Job;
  attempt: JobAttempt;
  steps: readonly AttemptStep[];
  shadow: JobResultShadowRow | undefined;
}

const TERMINAL = new Set(["success", "failure", "cancelled", "infra_error", "skipped"]);
const statusOf = (state: string): Span["status"] =>
  state === "success" || state === "skipped"
    ? "ok"
    : state === "failure" || state === "infra_error"
      ? "error"
      : "unset";

/** Drops undefined and empty values so a missing fact is absent, not blank. */
function attrs(o: Record<string, AttrValue | null | undefined>): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") out[k] = v;
  return out;
}

/** Which well-known step a `uses:` step is, from its rendered name; the name itself is not exported. */
export function stepPhase(name: string): "checkout" | "cache_restore" | "cache_save" | undefined {
  if (/^(Run )?actions\/checkout@/.test(name)) return "checkout";
  if (/^Post Run actions\/cache(\/save)?@/.test(name)) return "cache_save";
  if (/^(Run )?actions\/cache\/save@/.test(name)) return "cache_save";
  if (/^(Run )?actions\/cache(\/restore)?@/.test(name)) return "cache_restore";
  return undefined;
}

export function buildAttemptSpans(i: AttemptTraceInput): Span[] {
  const { run, job, attempt: a } = i;
  const traceId = traceIdOf(run.id);
  const runSpan = spanIdOf(`run:${run.id}`);
  const jobSpan = spanIdOf(`job:${job.id}`);
  const attemptSpan = spanIdOf(`attempt:${a.id}`);
  const common = {
    "tt.project": i.project?.slug,
    "tt.workflow_path": run.workflowPath,
    "tt.job": job.jobKey,
    "tt.run_id": run.id,
  };
  const spans: Span[] = [];
  const span = (
    name: string,
    spanId: string,
    parentSpanId: string | undefined,
    start: number,
    end: number,
    status: Span["status"],
    attributes: Record<string, AttrValue>,
  ): void => {
    spans.push({
      traceId,
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name,
      startMs: start,
      endMs: end,
      status,
      attributes,
    });
  };

  const end = a.finishedAt ?? Date.now();
  const reasonHit = i.shadow ? i.shadow.wouldHit === 1 : undefined;
  span(
    "attempt",
    attemptSpan,
    jobSpan,
    a.createdAt,
    end,
    statusOf(a.state),
    attrs({
      ...common,
      "tt.attempt": a.attempt,
      "tt.attempt_id": a.id,
      "tt.conclusion": a.state,
      "tt.provider": a.provider,
      "tt.provider_kind": a.providerKind,
      "tt.size_class": a.sandboxClass,
      "tt.trust_class": a.trustClass,
      "tt.infra_kind": a.infraKind,
      "tt.cache.result.mode": i.shadow ? "shadow" : undefined,
      "tt.cache.result.hit": reasonHit,
      "tt.cache.result.reason": i.shadow?.reason,
      "tt.cache.result.eligible": i.shadow ? i.shadow.eligible === 1 : undefined,
    }),
  );

  // Phases, as far as the attempt's own timestamps say.
  const phase = (name: string, from: number | null, to: number | null): void => {
    if (from === null || to === null || to < from) return;
    span(`phase.${name}`, spanIdOf(`phase:${a.id}:${name}`), attemptSpan, from, to, "unset", {
      "tt.phase": name,
      ...attrs({ "tt.job": job.jobKey, "tt.run_id": run.id }),
    });
  };
  phase("queue_wait", a.createdAt, a.startedAt);
  phase("sandbox_create", a.startedAt, a.sandboxCreatedAt);
  phase("sandbox_boot", a.sandboxCreatedAt, a.sandboxReadyAt);
  phase("execute", a.sandboxReadyAt, a.finishedAt);

  for (const st of i.steps) {
    if (st.startedAt === null) continue;
    const stEnd = st.finishedAt ?? end;
    const id = `${a.id}:${st.stage}:${st.stepKey}`;
    const kind = stepPhase(st.name);
    const stepStatus = st.result === "success" ? "ok" : st.result === "failure" ? "error" : "unset";
    span(
      "step",
      spanIdOf(`step:${id}`),
      attemptSpan,
      st.startedAt,
      stEnd,
      stepStatus,
      attrs({
        "tt.job": job.jobKey,
        "tt.run_id": run.id,
        "tt.step.index": st.stepIndex,
        "tt.step.stage": st.stage,
        "tt.step.result": st.result,
        "tt.step.retries": st.retries,
        "tt.phase": kind,
      }),
    );
    if (kind) phase(kind, st.startedAt, stEnd);
  }

  if (TERMINAL.has(job.state)) {
    span(
      "job",
      jobSpan,
      runSpan,
      job.startedAt ?? job.createdAt,
      job.finishedAt ?? end,
      statusOf(job.state),
      attrs({ ...common, "tt.conclusion": job.state, "tt.attempts": a.attempt }),
    );
  }
  if (TERMINAL.has(run.status)) {
    span(
      "run",
      runSpan,
      undefined,
      run.startedAt ?? run.createdAt,
      run.finishedAt ?? end,
      statusOf(run.status),
      attrs({
        "tt.project": i.project?.slug,
        "tt.workflow_path": run.workflowPath,
        "tt.run_id": run.id,
        "tt.event": run.event,
        "tt.conclusion": run.status,
      }),
    );
  }
  return spans;
}
