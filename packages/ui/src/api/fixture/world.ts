import { fixtureDecision } from "./artifact-rule";
import type { ChangeEvent } from "../realtime";
import type {
  ApprovalChallenge,
  ApprovalStatement,
  ApprovalStatus,
  ApproversOverview,
  SandboxUsage,
  Artifact,
  ConsumeResult,
  OrgQuotas,
  QuotaLimits,
  QuotaMetric,
  LogNotice,
  KeyPolicy,
  PolicyStatement,
  EnrolStatement,
  EnvironmentApprovalResult,
  WebAuthnSignature,
  ApproveResult,
  GrepResult,
  IncidentStatus,
  IngestStatus,
  Job,
  JobAttempt,
  JobDigest,
  JobState,
  Org,
  Project,
  RerunResult,
  Run,
  TrustClass,
} from "../types";
import { generateLog, type GeneratedLog, type LogKind, type LogOutcome } from "./log-gen";
import { createRng, fakeUlid, type Rng } from "./prng";

type Plan = { durationMs: number; outcome: LogOutcome; kind: LogKind };

type JobTemplate = {
  key: string;
  name: string;
  needs: string[];
  kind: LogKind;
  matrix?: Record<string, string>;
  matrixGroup?: string;
  /** One shard of a job the operator splits across sandboxes. */
  shard?: { job: string; index: number; total: number; steps: string[] };
  /** Baseline duration in ms before jitter. */
  base: number;
  /** Release/environment gate: approved by a human with a security key. */
  approval?: boolean;
};

type WorkflowTemplate = {
  path: string;
  name: string;
  events: string[];
  jobs: (rng: Rng, huge: boolean) => JobTemplate[];
};

const matrixLegs = (): JobTemplate[] => {
  const legs: JobTemplate[] = [];
  for (const os of ["ubuntu-22.04", "ubuntu-24.04"]) {
    for (const node of ["20", "22"]) {
      legs.push({
        key: `test-${os}-${node}`,
        name: `test (${os}, ${node})`,
        needs: [],
        kind: "test",
        matrix: { os, node },
        matrixGroup: "test",
        base: 70_000,
      });
    }
  }
  return legs;
};

/** A job split into three shards, one suite each, as an operator's split rule makes them. */
const shardedTests = (): JobTemplate[] =>
  [
    ["Audit engine tests", 120_000],
    ["Rules tests", 60_000],
    ["Remaining package and script tests", 50_000],
  ].map(([step, base], index) => ({
    key: `cli-tests[${index}]`,
    name: "CLI tests",
    needs: [],
    kind: "test" as LogKind,
    shard: { job: "cli-tests", index, total: 3, steps: [step as string] },
    base: base as number,
  }));

const WORKFLOWS: WorkflowTemplate[] = [
  {
    path: ".github/workflows/ci.yml",
    name: "CI",
    events: ["push", "pull_request"],
    jobs: (_rng, huge) => [
      { key: "lint", name: "lint", needs: [], kind: "lint", base: 25_000 },
      { key: "typecheck", name: "typecheck", needs: [], kind: "typecheck", base: 40_000 },
      ...matrixLegs(),
      ...shardedTests(),
      {
        key: "build",
        name: "build",
        needs: [
          "lint",
          "typecheck",
          "cli-tests[0]",
          "cli-tests[1]",
          "cli-tests[2]",
          "test-ubuntu-22.04-20",
          "test-ubuntu-22.04-22",
          "test-ubuntu-24.04-20",
          "test-ubuntu-24.04-22",
        ],
        kind: "build",
        base: 55_000,
      },
      {
        key: "e2e",
        name: "e2e",
        needs: ["build"],
        kind: huge ? "huge" : "e2e",
        base: huge ? 150_000 : 90_000,
      },
    ],
  },
  {
    path: ".github/workflows/release.yml",
    name: "Release",
    events: ["push", "workflow_dispatch"],
    jobs: () => [
      { key: "build", name: "build", needs: [], kind: "build", base: 50_000 },
      { key: "sign", name: "sign", needs: ["build"], kind: "deploy", base: 20_000 },
      {
        key: "publish",
        name: "publish",
        needs: ["sign"],
        kind: "deploy",
        base: 20_000,
        approval: true,
      },
    ],
  },
  {
    path: ".github/workflows/docs.yml",
    name: "Docs",
    events: ["push"],
    jobs: () => [
      { key: "build-docs", name: "build docs", needs: [], kind: "build", base: 30_000 },
      {
        key: "deploy-docs",
        name: "deploy docs",
        needs: ["build-docs"],
        kind: "deploy",
        base: 15_000,
      },
    ],
  },
];

const ACTORS = ["maya", "jonas", "priya", "tomas", "ines", "kofi", "lena"];
const MESSAGES = [
  "fix(queue): retry infra errors once",
  "feat(api): add checks_for_sha",
  "refactor(db): scope repos by org",
  "chore(deps): bump drizzle-orm",
  "fix(log): split lines across chunks",
  "feat(ui): live log viewer",
  "docs(security): describe the secrets proxy",
  "perf(scheduler): batch dispatch",
  "test(auth): cover cross-org reads",
  "fix(webhook): verify signature before parse",
];
const BRANCHES = [
  "main",
  "main",
  "main",
  "feat/log-viewer",
  "fix/queue-retry",
  "chore/deps",
  "release/0.2",
];

export type World = ReturnType<typeof createWorld>;

export function createWorld(options: { now?: () => number; seed?: string } = {}) {
  const now = options.now ?? Date.now;
  const rng = createRng(options.seed ?? "turntable-fixture");

  const orgs: Org[] = [
    { id: "01FIXTURE0ORG0NORTHWIND0000", slug: "northwind", name: "Northwind" },
    { id: "01FIXTURE0ORG0LUMENLABS00000", slug: "lumen-labs", name: "Lumen Labs" },
  ];
  const projects: Project[] = [
    {
      id: "01FIXTURE0PRJ0NWAPI000000",
      orgId: orgs[0]!.id,
      slug: "api",
      name: "api",
      repo: "northwind/api",
    },
    {
      id: "01FIXTURE0PRJ0NWWEB000000",
      orgId: orgs[0]!.id,
      slug: "web",
      name: "web",
      repo: "northwind/web",
    },
    {
      id: "01FIXTURE0PRJ0NWINFRA0000",
      orgId: orgs[0]!.id,
      slug: "infra",
      name: "infra",
      repo: "northwind/infra",
    },
    {
      id: "01FIXTURE0PRJ0LUMCORE0000",
      orgId: orgs[1]!.id,
      slug: "core",
      name: "core",
      repo: "lumen-labs/core",
    },
  ];

  const runs = new Map<string, Run>();
  const jobs = new Map<string, Job>();
  const attempts = new Map<string, JobAttempt>();
  const plans = new Map<string, Plan>();
  const retryAt = new Map<string, number>();
  const events: ChangeEvent[] = [];
  let cursorN = 0;
  const listeners = new Set<(e: ChangeEvent) => void>();

  const cursor = () => String(cursorN).padStart(10, "0");
  const emit = (entity: "run" | "job" | "attempt", value: Run | Job | JobAttempt) => {
    cursorN += 1;
    const ev = {
      type: "change",
      cursor: cursor(),
      entity,
      op: "upsert",
      value: { ...value },
    } as ChangeEvent;
    events.push(ev);
    if (events.length > 5000) events.splice(0, 1000);
    for (const l of listeners) l(ev);
  };

  // Counter-based id time keeps ids stable across reloads, so deep links survive in the fixture.
  let idClock = 1_790_000_000_000;
  const id = (_t?: number) => fakeUlid(rng, (idClock += 1000));
  const sha = () => Array.from({ length: 40 }, () => rng.int(0, 15).toString(16)).join("");

  function planFor(t: JobTemplate, runIsFailing: boolean, key: string): Plan {
    const jitter = 0.7 + rng.next() * 0.7;
    let outcome: LogOutcome = "success";
    if (
      runIsFailing &&
      (t.kind === "test" || t.kind === "typecheck" || t.kind === "lint") &&
      rng.chance(0.4)
    )
      outcome = "failure";
    if (rng.chance(0.05)) outcome = "infra_error";
    const plan = { durationMs: Math.round(t.base * jitter), outcome, kind: t.kind };
    plans.set(key, plan);
    return plan;
  }

  function createRunRow(
    project: Project,
    wf: WorkflowTemplate,
    at: number,
    extra: Partial<Run> = {},
  ): { run: Run; templates: JobTemplate[] } {
    const huge = rng.chance(0.08);
    const templates = wf.jobs(rng, huge);
    const run: Run = {
      id: id(at),
      orgId: project.orgId,
      projectId: project.id,
      workflowPath: wf.path,
      workflowName: wf.name,
      event: rng.pick(wf.events),
      ref: `refs/heads/${rng.pick(BRANCHES)}`,
      sha: sha(),
      commitMessage: rng.pick(MESSAGES),
      actor: rng.pick(ACTORS),
      status: "queued",
      createdAt: at,
      startedAt: null,
      finishedAt: null,
      ...extra,
    };
    if (run.event === "pull_request") run.ref = `refs/pull/${rng.int(40, 220)}/merge`;
    if (wf.name === "Release") run.ref = `refs/tags/v0.${rng.int(1, 9)}.${rng.int(0, 9)}`;
    classify(run, false);
    return { run, templates };
  }

  function createJobRows(run: Run, templates: JobTemplate[]): Job[] {
    return templates.map((t) => ({
      id: id(run.createdAt),
      orgId: run.orgId,
      projectId: run.projectId,
      runId: run.id,
      jobKey: t.key,
      name: t.name,
      state: "queued" as JobState,
      needs: t.needs,
      matrix: t.matrix ?? null,
      matrixGroup: t.matrixGroup ?? null,
      shard: t.shard ?? null,
      skipReason: null,
      approval: null,
      exitCode: null,
      createdAt: run.createdAt,
      startedAt: null,
      finishedAt: null,
    }));
  }

  const templateOf = new Map<string, JobTemplate>();
  const failingRuns = new Map<string, boolean>();

  /** Seeds one fully finished historical run directly (no events). */
  function seedHistorical(
    project: Project,
    wf: WorkflowTemplate,
    at: number,
    failing: boolean,
  ): void {
    const { run, templates } = createRunRow(project, wf, at);
    const rows = createJobRows(run, templates);
    let t = at + rng.int(2000, 9000);
    run.startedAt = t;
    const finished = new Map<string, number>();
    let broken = false;
    for (const row of rows) {
      const tpl = templates.find((x) => x.key === row.jobKey)!;
      templateOf.set(row.id, tpl);
      const depEnd = Math.max(0, ...row.needs.map((n) => finished.get(n) ?? 0));
      if (broken && row.needs.length > 0) {
        row.state = "skipped";
        jobs.set(row.id, row);
        finished.set(row.jobKey, depEnd);
        continue;
      }
      const start = Math.max(t, depEnd) + rng.int(1500, 6000);
      const aKey = `${row.id}:1`;
      const plan = planFor(tpl, failing, aKey);
      if (tpl.approval) {
        row.state = "awaiting_approval";
        row.approval = "environment";
        jobs.set(row.id, row);
        finished.set(row.jobKey, start);
        continue;
      }
      const attempt = makeAttempt(row, 1, start);
      attempt.finishedAt = start + plan.durationMs;
      closeSandbox(attempt);
      attempt.state = plan.outcome;
      if (plan.outcome === "infra_error") {
        attempt.errorClass = rng.pick([
          "sandbox_create_failed",
          "heartbeat_lost",
          "provider_timeout",
        ]);
        attempts.set(attempt.id, attempt);
        const a2 = makeAttempt(row, 2, attempt.finishedAt + 4000);
        a2.finishedAt = a2.startedAt! + plan.durationMs;
        closeSandbox(a2);
        a2.state = "success";
        a2.exitCode = 0;
        attempts.set(a2.id, a2);
        plans.set(`${row.id}:2`, { ...plan, outcome: "success" });
        row.state = "success";
        row.exitCode = 0;
        row.finishedAt = a2.finishedAt;
      } else {
        attempt.exitCode = plan.outcome === "failure" ? 1 : 0;
        attempts.set(attempt.id, attempt);
        row.state = plan.outcome;
        row.exitCode = attempt.exitCode;
        row.finishedAt = attempt.finishedAt;
        if (plan.outcome === "failure") broken = true;
      }
      row.startedAt = start;
      finished.set(row.jobKey, row.finishedAt ?? start);
      jobs.set(row.id, row);
    }
    run.status = aggregate(rows);
    run.finishedAt = Math.max(...rows.map((r) => r.finishedAt ?? 0));
    if (run.status === "awaiting_approval") run.finishedAt = null;
    runs.set(run.id, run);
  }

  /** A finished attempt's sandbox is destroyed half a second after it ends. */
  function closeSandbox(a: JobAttempt): void {
    if (a.sandboxCreatedAt === null || a.finishedAt === null) return;
    a.sandboxDestroyedAt = a.finishedAt + 500;
    a.sandboxSeconds = (a.sandboxDestroyedAt - a.sandboxCreatedAt) / 1000;
  }

  function makeAttempt(job: Job, n: number, start: number): JobAttempt {
    return {
      id: id(start),
      orgId: job.orgId,
      projectId: job.projectId,
      jobId: job.id,
      attempt: n,
      state: "running",
      provider: rng.pick(["daytona", "docker"]),
      sandboxId: `sbx_${rng.int(100000, 999999).toString(36)}`,
      exitCode: null,
      errorClass: null,
      createdAt: start,
      startedAt: start,
      finishedAt: null,
      sandboxCreatedAt: start,
      sandboxDestroyedAt: null,
      sandboxSeconds: null,
    };
  }

  function aggregate(rows: Job[]): JobState {
    const states = rows.map((r) => r.state);
    if (states.some((s) => s === "running")) return "running";
    if (rows.some((r) => r.state === "infra_error" && retryAt.has(r.id))) return "running";
    if (states.some((s) => s === "awaiting_approval")) return "awaiting_approval";
    const started = rows.some((r) => r.startedAt != null);
    const pending = states.some((s) => s === "queued");
    if (pending) return started ? "running" : "queued";
    if (states.some((s) => s === "awaiting_approval")) return "awaiting_approval";
    if (states.some((s) => s === "failure")) return "failure";
    if (states.some((s) => s === "infra_error")) return "infra_error";
    if (states.some((s) => s === "cancelled")) return "cancelled";
    return "success";
  }

  function jobsOf(runId: string): Job[] {
    return [...jobs.values()].filter((j) => j.runId === runId);
  }
  function attemptsOf(jobId: string): JobAttempt[] {
    return [...attempts.values()]
      .filter((a) => a.jobId === jobId)
      .toSorted((a, b) => a.attempt - b.attempt);
  }

  /** Trust class and the workflow hash a decision binds to, as the scheduler's trust module sets them. */
  function classify(run: Run, untrustedAuthor: boolean): void {
    const trustClass: TrustClass = untrustedAuthor
      ? "untrusted_pr"
      : run.ref.startsWith("refs/tags/")
        ? "release"
        : run.event === "pull_request"
          ? "trusted_pr"
          : "protected";
    run.trustClass = trustClass;
    run.prNumber = run.ref.startsWith("refs/pull/") ? Number(run.ref.split("/")[2]) : null;
    run.headBranch = run.prNumber != null ? "contrib/fix-typo" : run.ref.replace("refs/heads/", "");
    run.trust = {
      reasons: untrustedAuthor
        ? ["author has no prior merged contribution", "workflow files changed in this PR"]
        : [],
      workflowHash: sha() + sha().slice(0, 24),
      decidedAt: null,
    };
    run.egress = trustClass === "release" ? "open" : "none";
  }

  function startRunning(
    project: Project,
    wf: WorkflowTemplate,
    failing: boolean,
    untrustedAuthor = false,
  ): string {
    const at = now() - rng.int(0, 5000);
    const { run, templates } = createRunRow(project, wf, at);
    const rows = createJobRows(run, templates);
    runs.set(run.id, run);
    for (const row of rows) {
      jobs.set(row.id, row);
      templateOf.set(
        row.id,
        templates.find((x) => x.key === row.jobKey)!,
      );
      row.state = "queued";
      if (untrustedAuthor && row.needs.length === 0) {
        // Untrusted-author gate: nothing runs until an operator approves.
        row.state = "awaiting_approval";
        row.approval = "untrusted_author";
      }
    }
    if (untrustedAuthor) {
      run.event = "pull_request";
      run.ref = `refs/pull/${rng.int(40, 220)}/merge`;
      run.actor = "first-time-contributor";
      run.status = "awaiting_approval";
    }
    classify(run, untrustedAuthor);
    failingRuns.set(run.id, failing);
    emit("run", run);
    for (const row of rows) emit("job", row);
    return run.id;
  }
  /** Advance the simulation to the current time. Emits events for every change. */
  function tick(): void {
    const t = now();
    for (const run of runs.values()) {
      if (run.status === "success" || run.status === "failure" || run.status === "cancelled")
        continue;
      if (run.status === "awaiting_approval" || run.status === "infra_error") continue;
      const rows = jobsOf(run.id);
      let changed = false;
      for (const row of rows) {
        const tpl = templateOf.get(row.id);
        if (!tpl) continue;
        if (row.state === "running") {
          const a = attemptsOf(row.id).at(-1)!;
          const plan = plans.get(`${row.id}:${a.attempt}`)!;
          if (a.startedAt != null && t >= a.startedAt + plan.durationMs) {
            a.finishedAt = a.startedAt + plan.durationMs;
            closeSandbox(a);
            a.state = plan.outcome;
            if (plan.outcome === "infra_error") {
              a.errorClass = rng.pick([
                "sandbox_create_failed",
                "heartbeat_lost",
                "provider_timeout",
              ]);
              row.state = "infra_error";
              row.exitCode = null;
              if (a.attempt < 2) retryAt.set(row.id, t + 4000);
              else row.finishedAt = t;
            } else {
              a.exitCode = plan.outcome === "failure" ? 1 : 0;
              row.state = plan.outcome;
              row.exitCode = a.exitCode;
              row.finishedAt = t;
            }
            emit("attempt", a);
            emit("job", row);
            changed = true;
          }
        } else if (
          row.state === "infra_error" &&
          retryAt.has(row.id) &&
          t >= retryAt.get(row.id)!
        ) {
          retryAt.delete(row.id);
          row.state = "queued";
          row.finishedAt = null;
          emit("job", row);
          changed = true;
        } else if (row.state === "queued") {
          const deps = row.needs.map((n) => rows.find((r) => r.jobKey === n));
          if (
            deps.some(
              (d) =>
                d &&
                (d.state === "failure" ||
                  d.state === "cancelled" ||
                  d.state === "skipped" ||
                  (d.state === "infra_error" && !retryAt.has(d.id))),
            )
          ) {
            row.state = "skipped";
            row.finishedAt = t;
            emit("job", row);
            changed = true;
          } else if (deps.every((d) => !d || d.state === "success")) {
            if (tpl.approval) {
              row.state = "awaiting_approval";
              row.approval = "environment";
              emit("job", row);
              changed = true;
              continue;
            }
            const n = attemptsOf(row.id).length + 1;
            const a = makeAttempt(row, n, t);
            attempts.set(a.id, a);
            const key = `${row.id}:${n}`;
            const plan = planFor(tpl, failingRuns.get(run.id) ?? false, key);
            if (n > 1) plans.set(key, { ...plan, outcome: "success" });
            row.state = "running";
            row.startedAt = row.startedAt ?? t;
            emit("attempt", a);
            emit("job", row);
            changed = true;
          }
        }
      }
      const next = aggregate(rows);
      if (changed || next !== run.status) {
        if (next !== run.status || changed) {
          run.status = next;
          if (run.startedAt == null && next !== "queued") run.startedAt = t;
          if (
            next === "success" ||
            next === "failure" ||
            next === "cancelled" ||
            next === "infra_error"
          )
            run.finishedAt = t;
          emit("run", run);
        }
      }
    }
  }

  function activeRunCount(projectId: string): number {
    return [...runs.values()].filter(
      (r) => r.projectId === projectId && (r.status === "running" || r.status === "queued"),
    ).length;
  }

  // ---- seed ----
  const base = now();
  for (const project of projects) {
    const wfs = project.slug === "infra" ? [WORKFLOWS[1]!, WORKFLOWS[2]!] : WORKFLOWS;
    for (let i = 0; i < 34; i++) {
      const wf =
        i % 6 === 5
          ? wfs[wfs.length - 1]!
          : i % 11 === 10
            ? wfs[Math.min(1, wfs.length - 1)]!
            : wfs[0]!;
      seedHistorical(project, wf, base - (i + 1) * rng.int(900_000, 2_400_000), rng.chance(0.22));
    }
  }
  // Live work: two running runs on the first project, one elsewhere.
  startRunning(projects[0]!, WORKFLOWS[0]!, false);
  startRunning(projects[0]!, WORKFLOWS[0]!, true);
  startRunning(projects[1]!, WORKFLOWS[0]!, false);
  startRunning(projects[1]!, WORKFLOWS[0]!, false, true);

  function maybeSpawn(): void {
    for (const p of projects) {
      if (activeRunCount(p.id) < 1 && rng.chance(0.18)) {
        const wfs =
          p.slug === "infra" ? [WORKFLOWS[2]!] : [WORKFLOWS[0]!, WORKFLOWS[0]!, WORKFLOWS[2]!];
        startRunning(p, rng.pick(wfs), rng.chance(0.3));
      }
    }
  }

  // ---- reads ----
  function planOfAttempt(a: JobAttempt): Plan {
    return (
      plans.get(`${a.jobId}:${a.attempt}`) ?? {
        durationMs: 60_000,
        outcome: "success",
        kind: "build",
      }
    );
  }

  /** The log for an attempt and how many bytes of it exist right now. */
  function logOf(attemptId: string): {
    log: GeneratedLog;
    available: number;
    done: boolean;
    steps: GeneratedLog["steps"];
    cuts: GeneratedLog["cuts"];
    notices: Omit<LogNotice, "attemptId">[];
  } | null {
    const a = attempts.get(attemptId);
    if (!a || a.startedAt == null) return null;
    const plan = planOfAttempt(a);
    const durationMs = plan.durationMs;
    const log = generateLog({
      kind: plan.kind,
      outcome: plan.outcome,
      seed: a.id,
      startedAt: a.startedAt,
      durationMs,
    });
    const finished = a.finishedAt != null;
    // A system notice, out of band from the log text: attempts whose log was cut also had a cache
    // archive with entries at denied paths dropped.
    const notices: Omit<LogNotice, "attemptId">[] =
      log.cuts.length > 0
        ? [
            {
              kind: "notice",
              atOffset: 0,
              source: "cache",
              text: "cache: 3 entries dropped (denied paths)",
            },
          ]
        : [];
    if (finished)
      return {
        log,
        available: log.bytes.length,
        done: true,
        steps: log.steps,
        cuts: log.cuts,
        notices,
      };
    const p = Math.min(1, Math.max(0, (now() - a.startedAt) / durationMs));
    const lines = Math.floor(log.lineCount * p);
    const available = lines === 0 ? 0 : (log.lineEnds[lines - 1] ?? 0);
    return {
      log,
      available,
      done: false,
      steps: log.steps.filter((st) => st.logOffset <= available),
      cuts: log.cuts.filter((c) => c.atOffset <= available),
      notices,
    };
  }

  // ---- writes ----
  function rerun(runId: string, jobKeys?: string[]): RerunResult {
    const run = runs.get(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    const all = jobsOf(runId);
    const targets = jobKeys
      ? all.filter((j) => jobKeys.includes(j.jobKey))
      : all.filter((j) => j.state === "failure" || j.state === "infra_error");
    if (targets.length === 0) throw new Error("no jobs to rerun");
    const reruns: RerunResult["reruns"] = [];
    const ids = new Set<string>(targets.map((j) => j.id));
    // Anything downstream that was cancelled or skipped runs again too.
    for (const j of all) if (j.state === "cancelled" || j.state === "skipped") ids.add(j.id);
    for (const jid of ids) {
      const j = jobs.get(jid)!;
      const previousState = j.state;
      j.state = "queued";
      j.exitCode = null;
      j.finishedAt = null;
      retryAt.delete(jid);
      emit("job", j);
      if (targets.includes(j))
        reruns.push({
          jobId: j.id,
          jobKey: j.jobKey,
          attempt: attemptsOf(j.id).length + 1,
          previousState,
          state: "queued",
        });
    }
    run.status = "running";
    run.finishedAt = null;
    failingRuns.set(runId, false);
    emit("run", run);
    return { runId, state: "running", reruns };
  }

  /** Approve a held run. Binds to the sha and workflow hash the approver saw, like `approve_run`. */
  function approve(runId: string, headSha: string, workflowHash: string): ApproveResult {
    const run = runs.get(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (run.status !== "awaiting_approval") throw new Error("run is not awaiting approval");
    if (run.sha !== headSha) throw new Error("head sha changed since approval was requested");
    if (run.trust?.workflowHash !== workflowHash)
      throw new Error("workflow changed since approval was requested");
    let released = 0;
    for (const j of jobsOf(runId)) {
      if (
        j.state === "awaiting_approval" &&
        (j.approval === "untrusted_author" || j.approval === "release_hold")
      ) {
        j.state = "queued";
        j.approval = null;
        released += 1;
        emit("job", j);
      }
    }
    run.status = "running";
    if (run.trust) run.trust = { ...run.trust, decidedAt: now() };
    emit("run", run);
    return {
      runId,
      state: "queued",
      releasedJobs: released,
      approvedBy: "you",
      headSha,
      workflowHash,
    };
  }

  const stripAnsi = (t: string): string => t.replace(/\u001b\[[0-9;]*m/g, "");
  const textOf = (attemptId: string): string[] => {
    const l = logOf(attemptId);
    if (!l) return [];
    return stripAnsi(new TextDecoder().decode(l.log.bytes.slice(0, l.available))).split("\n");
  };

  function failureDigest(
    runId?: string,
    jobId?: string,
  ): { failingJobs: number; digests: JobDigest[] } {
    const rows = jobsOf(runId ?? jobs.get(jobId ?? "")?.runId ?? "").filter(
      (j) => (j.state === "failure" || j.state === "infra_error") && (!jobId || j.id === jobId),
    );
    const digests = rows.map((j): JobDigest => {
      const att = attemptsOf(j.id).at(-1);
      const lines = att ? textOf(att.id) : [];
      const err = lines.findIndex((l) => /error|✗|fail/i.test(l));
      const from = err >= 0 ? Math.max(0, err - 1) : Math.max(0, lines.length - 8);
      const excerpt = lines.slice(from, from + 8).join("\n");
      const failedStep = (att ? logOf(att.id)?.steps : undefined)?.find(
        (st) => st.phase === "end" && st.result === "failure",
      );
      return {
        jobId: j.id,
        jobKey: j.jobKey,
        state: j.state,
        attempt: att?.attempt ?? null,
        step: failedStep
          ? {
              name: failedStep.name,
              stage: "main" as const,
              index: failedStep.index,
              result: failedStep.result ?? null,
            }
          : null,
        basis: j.state === "infra_error" ? null : err >= 0 ? "error_pattern" : "tail",
        annotations: [],
        excerpt,
        truncated: false,
        infraErrorReason: j.state === "infra_error" ? (att?.errorClass ?? "sandbox_lost") : null,
      };
    });
    return { failingJobs: digests.length, digests };
  }

  function grepLog(
    attemptId: string,
    pattern: string,
    opts: { regex?: boolean; ignoreCase?: boolean; context?: number; maxMatches?: number },
  ): GrepResult {
    const lines = textOf(attemptId);
    let re: RegExp;
    try {
      const src = opts.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(src, opts.ignoreCase ? "i" : "");
    } catch {
      throw new Error("invalid regular expression");
    }
    const max = opts.maxMatches ?? 200;
    const ctx = opts.context ?? 0;
    const hits: GrepResult["hits"] = [];
    let matches = 0;
    let offset = 0;
    const starts: number[] = [];
    for (const l of lines) {
      starts.push(offset);
      offset += new TextEncoder().encode(l).length + 1;
    }
    const emitted = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i]!)) continue;
      matches += 1;
      if (hits.filter((h) => !h.context).length >= max) continue;
      for (let k = Math.max(0, i - ctx); k <= Math.min(lines.length - 1, i + ctx); k++) {
        if (emitted.has(k)) {
          const prior = hits.find((h) => h.offset === starts[k]);
          if (prior && k === i) prior.context = false;
          continue;
        }
        emitted.add(k);
        hits.push({ offset: starts[k]!, text: lines[k]!, context: k !== i });
      }
    }
    hits.sort((a, b) => a.offset - b.offset);
    return { hits, matches, nextOffset: null, totalBytes: offset };
  }

  // ---- human approvals (the fixture's stand-in for the server) ----
  const APPROVERS = [
    { id: "ap_alice", person: "alice", forgeLogin: "alice-gh", kind: "webauthn" as const },
    { id: "ap_bob", person: "bob", forgeLogin: "bob-gh", kind: "webauthn" as const },
    { id: "ap_carol", person: "carol", forgeLogin: "carol-gh", kind: "ed25519" as const },
  ];
  const approvalsByRun = new Map<string, { person: string; at: number; expiresAt: number }[]>();
  const pendingEnrolments = [
    {
      id: "en_dave",
      person: "dave",
      forgeLogin: "dave-gh",
      approvers: new Set<string>(),
      expiresAt: now() + 5 * 86_400_000,
    },
  ];
  const REQUIRED = 2;

  const gatedEnvironment = (runId: string): string | null =>
    jobsOf(runId).some((j) => j.state === "awaiting_approval" && j.approval === "environment")
      ? "production"
      : null;

  function approvalStatus(runId: string): ApprovalStatus {
    const run = runs.get(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    const env = gatedEnvironment(runId);
    const recs = approvalsByRun.get(runId) ?? [];
    return {
      runId,
      headSha: run.sha,
      workflowHash: run.trust?.workflowHash ?? "ab".repeat(32),
      author: run.actor,
      environments: env
        ? [
            {
              environment: env,
              required: REQUIRED,
              allowAuthorApproval: false,
              waiting: true,
              release: false,
              approvals: recs.map((r) => ({
                person: r.person,
                method: "webauthn" as const,
                approvedAt: r.at,
                expiresAt: r.expiresAt,
              })),
            },
          ]
        : [],
    };
  }

  let keyPolicy: KeyPolicy = { mode: "any", presets: [], aaguids: [] };
  function keyPolicyChallenge(a: {
    mode: "any" | "hardware";
    presets: string[];
    aaguids: string[];
    approver: string;
  }): ApprovalChallenge<PolicyStatement> {
    // Like the server: a change that leaves nobody counted is refused, and none of the fixture
    // keys carry a hardware attestation.
    if (a.mode === "hardware")
      throw new Error(
        "this policy would leave 0 counted people, fewer than the 2 the current quorum needs: enrol keys that satisfy it first, while the current policy is in force",
      );
    const statement: PolicyStatement = {
      type: "longshore.approve_key_policy.v1",
      org: orgs[0]!.slug,
      old: { ...keyPolicy },
      new: { mode: a.mode, presets: a.presets, aaguids: a.aaguids },
      allowlist_hash: "5c".repeat(32),
      approver: a.approver,
      expires_at: now() + 86_400_000,
      nonce: nonce(),
    };
    return {
      statement,
      canonical: JSON.stringify(statement),
      statementHash: "7a".repeat(32),
      challenge: "cG9saWN5LWNoYWxsZW5nZS1mb3ItdGhlLWZpeHR1cmU",
      rpId: "localhost",
      passkeyId: null,
      challengeExpiresAt: now() + 600_000,
    };
  }
  function approveKeyPolicy(statement: PolicyStatement) {
    keyPolicy = { ...statement.new };
    return { approvals: 2, required: 2, applied: true };
  }

  // Artifacts: derived from the run so the fixture shows provenance, a lower-class artifact and
  // a digest the control plane computed.
  function getArtifacts(runId: string): Artifact[] {
    const run = runs.get(runId);
    if (!run || (run.status !== "success" && run.status !== "failure")) return [];
    const klass = run.trustClass ?? "protected";
    const hex = (seed: string) =>
      Array.from(
        { length: 64 },
        (_, i) => "0123456789abcdef"[(seed.charCodeAt(i % seed.length) + i * 7) % 16],
      ).join("");
    const at = run.finishedAt ?? run.createdAt;
    const base = { runSha: run.sha, attemptId: `att_${runId.slice(-6)}`, createdAt: at };
    const out: Artifact[] = [
      {
        ...base,
        name: "build.tar.gz",
        size: 18_400_000,
        sha256: hex(`${runId}build`),
        digestSource: "computed",
        trustClass: klass,
      },
      {
        ...base,
        name: "sbom.json",
        size: 52_113,
        sha256: hex(`${runId}sbom`),
        digestSource: "reported",
        trustClass: klass,
      },
    ];
    if (klass === "release" || klass === "protected")
      out.push({
        ...base,
        name: "pr-preview.zip",
        size: 3_100_000,
        sha256: hex(`${runId}pr`),
        digestSource: "reported",
        trustClass: "untrusted_pr",
      });
    return out;
  }
  function checkArtifactConsumption(a: {
    consumer: { runId: string } | { klass: string };
    sources: { runId: string; name: string }[];
    quarantine?: { runId: string; name: string }[];
  }): ConsumeResult[] {
    const consumer =
      "klass" in a.consumer
        ? a.consumer.klass
        : (runs.get(a.consumer.runId)?.trustClass ?? "untrusted_pr");
    const asked = new Set((a.quarantine ?? []).map((q) => `${q.runId}\n${q.name}`));
    return a.sources.map((s) => {
      const art = getArtifacts(s.runId).find((x) => x.name === s.name);
      if (!art)
        return {
          runId: s.runId,
          name: s.name,
          decision: "deny",
          reason: "no such recorded artifact",
          trustClass: null,
          sha256: null,
        };
      const d = fixtureDecision({
        consumer,
        producer: art.trustClass,
        explicit: asked.has(`${s.runId}\n${s.name}`),
      });
      return { runId: s.runId, name: s.name, ...d, trustClass: art.trustClass, sha256: art.sha256 };
    });
  }

  // Quotas: a few limits and usage that moves with the fixture's running attempts.
  const quotaLimits: QuotaLimits = {
    maxConcurrent: 4,
    maxRunsPerHour: 30,
    maxSandboxMinutesPerDay: 600,
    maxLogBytes: null,
    maxStoredBytes: 5_000_000_000,
  };
  function getQuotas(): OrgQuotas {
    const running = [...attempts.values()].filter((a) => a.state === "running").length;
    const used: Record<QuotaMetric, number> = {
      concurrent: running,
      runs_per_hour: 12,
      sandbox_minutes: 522,
      log_bytes: 48_000_000,
      stored_bytes: 1_200_000_000,
    };
    const limitOf: Record<QuotaMetric, number | null> = {
      concurrent: quotaLimits.maxConcurrent,
      runs_per_hour: quotaLimits.maxRunsPerHour,
      sandbox_minutes: quotaLimits.maxSandboxMinutesPerDay,
      log_bytes: quotaLimits.maxLogBytes,
      stored_bytes: quotaLimits.maxStoredBytes,
    };
    const what: Record<QuotaMetric, string> = {
      concurrent: "concurrent attempts",
      runs_per_hour: "runs started in the last hour",
      sandbox_minutes: "sandbox minutes in the last 24 hours",
      log_bytes: "stored log bytes",
      stored_bytes: "stored artifact bytes",
    };
    return {
      limits: { ...quotaLimits },
      usage: (Object.keys(used) as QuotaMetric[]).map((metric) => {
        const limit = limitOf[metric];
        const u = used[metric];
        return {
          metric,
          used: u,
          limit,
          percent: limit === null || limit === 0 ? null : Math.floor((u / limit) * 100),
          held:
            limit !== null && u >= limit
              ? `new work is held: ${what[metric]} reached its limit (${u} of ${limit})`
              : null,
        };
      }),
    };
  }

  /** Deterministic sandbox minutes per UTC day, with the last day an estimate. */
  function sandboxUsage(days: number): SandboxUsage {
    const day = 86_400_000;
    const today = Math.floor(now() / day) * day;
    const rows = Array.from({ length: days }, (_, i) => {
      const start = today - (days - 1 - i) * day;
      const minutes = 40 + ((i * 53) % 260);
      const attempts = 6 + ((i * 7) % 19);
      return {
        day: new Date(start).toISOString().slice(0, 10),
        seconds: minutes * 60,
        minutes,
        attempts,
        estimatedAttempts: i === days - 1 ? 1 : 0,
      };
    });
    // Two projects that add up to each day exactly: "api" takes the larger share.
    const share = (r: (typeof rows)[number], part: "api" | "web") => {
      const apiMin = Math.round(r.minutes * 0.65);
      const apiAttempts = Math.ceil(r.attempts * 0.65);
      const minutes = part === "api" ? apiMin : r.minutes - apiMin;
      return {
        day: r.day,
        seconds: minutes * 60,
        minutes,
        attempts: part === "api" ? apiAttempts : r.attempts - apiAttempts,
        estimatedAttempts: part === "api" ? r.estimatedAttempts : 0,
      };
    };
    const project = (slug: "api" | "web", name: string) => {
      const d = rows.map((r) => share(r, slug));
      const total = d.reduce((n, r) => n + r.minutes, 0);
      return {
        id: `01FIXTURE0PROJECT0${slug.toUpperCase()}000`,
        slug,
        name,
        days: d,
        totalMinutes: total,
        preemptions: 0,
        preemptedMinutes: 0,
        usefulMinutes: total,
      };
    };
    return {
      days: rows,
      totalMinutes: rows.reduce((n, r) => n + r.minutes, 0),
      projects: [project("api", "API"), project("web", "Web")],
      limitMinutesPerDay: 240,
    };
  }

  function approversOverview(): ApproversOverview {
    return {
      keyPolicy: {
        mode: keyPolicy.mode,
        presets: [...keyPolicy.presets],
        aaguids: [...keyPolicy.aaguids],
      },
      approvers: APPROVERS.map((a, i) => ({
        notCounting:
          keyPolicy.mode === "hardware" ? "the key has no verified hardware attestation" : null,
        attested: false,
        aaguid: null,
        id: a.id,
        person: a.person,
        forgeLogin: a.forgeLogin,
        kind: a.kind,
        passkeyId: a.kind === "webauthn" ? `cred_${a.person}_${"x".repeat(18)}` : null,
        createdAt: now() - (30 - i) * 86_400_000,
      })),
      pendingEnrolments: pendingEnrolments.map((e) => ({
        id: e.id,
        person: e.person,
        forgeLogin: e.forgeLogin,
        kind: "webauthn" as const,
        keyFingerprint: "9f".repeat(32),
        approvals: e.approvers.size,
        required: REQUIRED,
        expiresAt: e.expiresAt,
      })),
      policies: [
        {
          environment: "production",
          required: REQUIRED,
          allowAuthorApproval: false,
          source: "default" as const,
        },
        {
          environment: "release",
          required: REQUIRED,
          allowAuthorApproval: false,
          source: "default" as const,
        },
      ],
      warnings: [],
      defaultMode: "strict" as const,
      instanceLoosenings: [],
    };
  }

  const nonce = (): string => `n${id(now()).toLowerCase()}`.padEnd(24, "x").slice(0, 24);

  function approvalChallenge(
    runId: string,
    environment: string,
    approver: string,
  ): ApprovalChallenge {
    const run = runs.get(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (gatedEnvironment(runId) !== environment)
      throw new Error("no job of this run waits for approval in that environment");
    if (!APPROVERS.some((a) => a.id === approver)) throw new Error("no such approver");
    const p = projects.find((x) => x.id === run.projectId)!;
    const org = orgs.find((o) => o.id === p.orgId)!;
    const statement: ApprovalStatement = {
      type: "longshore.approve_environment.v1",
      org: org.slug,
      project: p.slug,
      run_id: runId,
      head_sha: run.sha ?? "",
      workflow_hash: run.trust?.workflowHash ?? "ab".repeat(32),
      environment,
      approver,
      expires_at: now() + 86_400_000,
      nonce: nonce(),
    };
    return {
      statement,
      canonical: JSON.stringify(statement),
      statementHash: "5e".repeat(32),
      challenge: "XmFueS1jaGFsbGVuZ2UtZm9yLXRoZS1maXh0dXJl",
      rpId: "localhost",
      passkeyId: `cred_x_${"x".repeat(18)}`,
      challengeExpiresAt: now() + 600_000,
    };
  }

  function approveEnvironment(
    statement: ApprovalStatement,
    _signature: WebAuthnSignature | { kind: "ed25519"; signature: string },
  ): EnvironmentApprovalResult {
    const run = runs.get(statement.run_id);
    if (!run) throw new Error("run not found");
    if (run.sha !== statement.head_sha) throw new Error("head_sha is not the sha of this run");
    if (gatedEnvironment(run.id) !== statement.environment)
      throw new Error("no job of this run waits for approval in that environment");
    const person = APPROVERS.find((a) => a.id === statement.approver)?.person;
    if (!person) throw new Error("signature not accepted");
    const recs = approvalsByRun.get(run.id) ?? [];
    if (!recs.some((r) => r.person === person))
      recs.push({ person, at: now(), expiresAt: statement.expires_at });
    approvalsByRun.set(run.id, recs);
    const people = new Set(recs.map((r) => r.person)).size;
    let released = 0;
    if (people >= REQUIRED) {
      for (const j of jobsOf(run.id)) {
        if (j.state === "awaiting_approval" && j.approval === "environment") {
          j.state = "queued";
          emit("job", j);
          released += 1;
        }
      }
      run.status = "running";
      emit("run", run);
    }
    return {
      runId: run.id,
      environment: statement.environment,
      approvals: people,
      required: REQUIRED,
      releasedJobs: released,
      state: run.status,
    };
  }

  function enrolmentChallenge(
    enrolmentId: string,
    approver: string,
  ): ApprovalChallenge<EnrolStatement> {
    const e = pendingEnrolments.find((x) => x.id === enrolmentId);
    if (!e) throw new Error("no pending enrolment with that id");
    const statement: EnrolStatement = {
      type: "longshore.approve_enrolment.v1",
      org: orgs[0]!.slug,
      enrolment_id: e.id,
      person: e.person,
      forge_login: e.forgeLogin,
      key_fingerprint: "9f".repeat(32),
      approver,
      expires_at: now() + 86_400_000,
      nonce: nonce(),
    };
    return {
      statement,
      canonical: JSON.stringify(statement),
      statementHash: "7a".repeat(32),
      challenge: "ZW5yb2wtY2hhbGxlbmdlLWZvci10aGUtZml4dHVyZQ",
      rpId: "localhost",
      passkeyId: null,
      challengeExpiresAt: now() + 600_000,
    };
  }

  function approveEnrolment(statement: EnrolStatement) {
    const e = pendingEnrolments.find((x) => x.id === statement.enrolment_id);
    if (!e) throw new Error("no pending enrolment with that id");
    const person = APPROVERS.find((a) => a.id === statement.approver)?.person;
    if (!person) throw new Error("signature not accepted");
    e.approvers.add(person);
    const activated = e.approvers.size >= REQUIRED;
    if (activated) pendingEnrolments.splice(pendingEnrolments.indexOf(e), 1);
    return { enrolmentId: e.id, approvals: e.approvers.size, required: REQUIRED, activated };
  }

  /** `?incident=1` in the dev server's URL shows the frozen banner. */
  function incidentStatus(): IncidentStatus {
    const frozen = typeof location !== "undefined" && location.search.includes("incident=1");
    return {
      frozen,
      level: frozen ? "org" : null,
      reason: frozen ? "Deploy key may have leaked in a build log" : null,
      frozenAt: frozen ? now() - 14 * 60_000 : null,
      frozenBy: frozen ? "member:maya" : null,
      rotationRequiredCount: frozen ? 2 : 0,
      rotationRequired: frozen
        ? [
            {
              name: "DEPLOY_KEY",
              reason: "leaked key",
              flaggedBy: "member:maya",
              flaggedAt: now() - 14 * 60_000,
            },
            {
              name: "NPM_TOKEN",
              reason: "leaked key",
              flaggedBy: "member:maya",
              flaggedAt: now() - 14 * 60_000,
            },
          ]
        : [],
    };
  }

  function ingestStatus(): IngestStatus {
    const t = now();
    return {
      running: true,
      rateLimit: {
        limit: 5000,
        remaining: 4312,
        resetAt: t + 41 * 60_000,
        resource: "core",
        observedAt: t - 20_000,
      },
      repos: projects.map((p, i) => ({
        repo: `${orgs.find((o) => o.id === p.orgId)?.slug ?? "org"}/${p.slug}`,
        project: p.slug,
        lastPollAt: t - (20 + i * 40) * 1000,
        lastOutcome: i === 1 ? "rate_limited" : i === 2 ? "error" : "ok",
        lastError: i === 2 ? "GitHub API returned 502 for /repos/…/actions/runs" : null,
        nextPollAt: t + (10 + i * 15) * 1000,
        consecutiveFailures: i === 2 ? 3 : 0,
        runsCreated: 120 - i * 17,
      })),
    };
  }

  function cancel(runId: string): void {
    const run = runs.get(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    const t = now();
    for (const j of jobsOf(runId)) {
      if (j.state === "queued" || j.state === "running" || j.state === "awaiting_approval") {
        const a = attemptsOf(j.id).at(-1);
        if (a && a.finishedAt == null && j.state === "running") {
          a.state = "cancelled";
          a.finishedAt = t;
          emit("attempt", a);
        }
        j.state = "cancelled";
        j.finishedAt = t;
        retryAt.delete(j.id);
        emit("job", j);
      }
    }
    run.status = "cancelled";
    run.finishedAt = t;
    emit("run", run);
  }

  return {
    orgs,
    projects,
    runs,
    jobs,
    attempts,
    events,
    jobsOf,
    attemptsOf,
    tick,
    maybeSpawn,
    logOf,
    rerun,
    approve,
    failureDigest,
    grepLog,
    ingestStatus,
    approvalStatus,
    approversOverview,
    sandboxUsage,
    getArtifacts,
    checkArtifactConsumption,
    getQuotas,
    keyPolicyChallenge,
    approveKeyPolicy,
    approvalChallenge,
    approveEnvironment,
    enrolmentChallenge,
    approveEnrolment,
    incidentStatus,
    cancel,
    cursor,
    now,
    onEvent(l: (e: ChangeEvent) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
