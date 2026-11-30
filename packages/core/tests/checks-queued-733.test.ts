// #733: a job's check is posted as `queued` while it waits for a sandbox, moves to `in_progress`
// when it starts, never duplicates across restarts, and a superseded run's queued check completes
// as neutral only once a newer run holds a check of the same name.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createAttempt,
  createJob,
  createProject,
  createRun,
  type Db,
  setProjectChecksMode,
} from "../src/db";
import * as s from "../src/db/schema";
import {
  getAttemptCheckQueued,
  getAttemptCheckRun,
  getAttemptCheckRunId,
  listAttempts,
  setAttemptCheckRunId,
  SUPERSEDED_BY_RUN,
} from "../src/db/repos";
import { CheckReporter, SKIP_BATCH, type TokenMinter } from "../src/checks/reporter";
import type { CheckRunBody, CheckRunsApi } from "../src/checks/client";
import { setupChecksWorld } from "./checks-helpers";

function fakeApi() {
  const runs = new Map<string, CheckRunBody>();
  let next = 900;
  const api: CheckRunsApi = {
    async create(_t, _repo, body) {
      const id = String(next++);
      runs.set(id, { ...body });
      return id;
    },
    async update(_t, _repo, id, body) {
      runs.set(id, { ...runs.get(id), ...body });
    },
    async findByExternalId(_t, _repo, _sha, name, externalId) {
      for (const [id, b] of runs) if (b.external_id === externalId && b.name === name) return id;
      return undefined;
    },
  };
  return { api, runs };
}
const auth: TokenMinter = { mint: async () => ({ token: "t" }) };

let db: Db;
let world: Awaited<ReturnType<typeof setupChecksWorld>>;
beforeEach(async () => {
  world = await setupChecksWorld();
  db = world.db;
  await setProjectChecksMode(db, world.scope, "live");
});

const reporter = (api: CheckRunsApi) => new CheckReporter({ db, auth, api, sleep: async () => {} });

async function makeRun(sha: string = world.sha) {
  const run = await createRun(db, world.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    ref: "refs/heads/main",
    sha,
    repo: "acme/web",
  });
  const job = (await createJob(db, world.scope, {
    runId: run.id,
    jobKey: "build",
    name: "build",
  }))!;
  const attempt = (await createAttempt(db, world.scope, { jobId: job.id, provider: "fake" }))!;
  return { run, job, attempt, claim: { run, job, attempt, scope: world.scope } };
}

async function setState(id: string, state: string, errorClass?: string) {
  await db.run((h) =>
    h.orm
      .update(s.jobAttempts)
      .set({ state, ...(errorClass ? { errorClass } : {}) } as never)
      .where(eq(s.jobAttempts.id, id)),
  );
}
const latest = async (jobId: string) => (await listAttempts(db, world.scope, jobId)).at(-1)!;

describe("#733 queued checks", () => {
  test("a waiting job gets a queued check linking the run; a restart makes no duplicate", async () => {
    const { api, runs } = fakeApi();
    const { attempt } = await makeRun();
    const r1 = reporter(api);
    await r1.sweepQueued();
    await r1.idle();
    expect(runs.size).toBe(1);
    const [check] = [...runs.values()];
    expect(check?.status).toBe("queued");
    expect(check?.name).toBe("turntable / build");
    expect(check?.external_id).toBe(attempt.id);
    expect(check?.output?.title).toBe("Turntable: queued");
    // A restarted reporter and a second sweep: the attempt already has its check.
    const r2 = reporter(api);
    await r2.sweepQueued();
    await r2.idle();
    expect(runs.size).toBe(1);
    // Even when the stored id was lost (a worker died before storing it), the external id is reused.
    await db.run((h) =>
      h.orm
        .update(s.jobAttempts)
        .set({ checkRunId: null, checkQueuedAt: null })
        .where(eq(s.jobAttempts.id, attempt.id)),
    );
    await r2.sweepQueued();
    await r2.idle();
    expect(runs.size).toBe(1);
  });

  test("start moves it to in_progress on the same check, finish completes it", async () => {
    const { api, runs } = fakeApi();
    const { claim, job } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    expect(runs.get(id)?.status).toBe("queued");
    await setState(claim.attempt.id, "running");
    r.started(await latest(job.id).then((attempt) => ({ ...claim, attempt })));
    await r.idle();
    expect(runs.get(id)?.status).toBe("in_progress");
    expect(runs.size).toBe(1);
    await setState(claim.attempt.id, "success");
    const done = await latest(job.id).then((attempt) => ({ ...claim, attempt }));
    r.finished(done, { state: "success", exitCode: 0, reason: "ok" });
    await r.idle();
    expect(runs.get(id)?.status).toBe("completed");
    expect(runs.get(id)?.conclusion).toBe("success");
    // The settled attempt has no queued mark left for the closing sweep.
    await r.sweepQueued();
    await r.idle();
    expect(runs.size).toBe(1);
  });

  test("a job skipped before it started completes its queued check as skipped", async () => {
    const { api, runs } = fakeApi();
    const { claim } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    await setState(claim.attempt.id, "skipped");
    await r.sweepQueued();
    await r.idle();
    const [check] = [...runs.values()];
    expect(runs.size).toBe(1);
    expect(check?.status).toBe("completed");
    expect(check?.conclusion).toBe("skipped");
  });

  test("live, shadow, live flip: a newer run's queued check of another mode does not cover the old name", async () => {
    const { api, runs } = fakeApi();
    const a = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const idA = (await getAttemptCheckRunId(db, world.scope, a.attempt.id))!;
    await setProjectChecksMode(db, world.scope, "shadow");
    const b = await makeRun();
    await r.sweepQueued();
    await r.idle();
    await setProjectChecksMode(db, world.scope, "live");
    await setState(a.attempt.id, "cancelled", "superseded by a newer run");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(idA)?.name).toBe("turntable / build");
    expect(runs.get(idA)?.conclusion).not.toBe("neutral");
    await setState(b.attempt.id, "cancelled", "cancelled by user");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(idA)?.conclusion).not.toBe("neutral");
  });

  test("live, shadow, live flip: a shard that borrows a sibling's check keeps the sibling's mode", async () => {
    const { api } = fakeApi();
    const run = await createRun(db, world.scope, {
      workflowPath: ".github/workflows/ci.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: world.sha,
      repo: "acme/web",
    });
    const shard = async (i: number) => {
      const job = (await createJob(db, world.scope, {
        runId: run.id,
        jobKey: `tests[${i}]`,
        name: "tests",
        planned: {
          key: `tests[${i}]`,
          id: "tests",
          name: "tests",
          shard: { index: i, total: 2, partition: [] },
        },
      }))!;
      return (await createAttempt(db, world.scope, { jobId: job.id, provider: "fake" }))!;
    };
    const first = await shard(0);
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    expect((await getAttemptCheckQueued(db, world.scope, first.id))?.mode).toBe("live");
    // The mode flips to shadow, then a second shard starts waiting and borrows the live check.
    await setProjectChecksMode(db, world.scope, "shadow");
    const second = await shard(1);
    await r.sweepQueued();
    await r.idle();
    const borrowed = await getAttemptCheckRun(db, world.scope, second.id);
    const firstId = await getAttemptCheckRunId(db, world.scope, first.id);
    expect(borrowed?.id).toBeDefined();
    expect(borrowed?.id).toEqual(firstId as string);
    expect(borrowed?.mode).toBe("live");
    // Back to live: the borrowed check is still recorded as live, never as shadow.
    await setProjectChecksMode(db, world.scope, "live");
    expect((await getAttemptCheckRun(db, world.scope, second.id))?.mode).toBe("live");
  });

  test("live, shadow, live flip: a newer holder whose check started under shadow does not cover the old name", async () => {
    const { api, runs } = fakeApi();
    const a = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const idA = (await getAttemptCheckRunId(db, world.scope, a.attempt.id))!;
    await setProjectChecksMode(db, world.scope, "shadow");
    const b = await makeRun();
    await r.sweepQueued();
    await r.idle();
    // B's check moves on to running: its queued mark is cleared, its mode must stay recorded.
    await setState(b.attempt.id, "running");
    await r.idle();
    await setProjectChecksMode(db, world.scope, "live");
    await setState(a.attempt.id, "cancelled", "superseded by a newer run");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(idA)?.conclusion).not.toBe("neutral");
  });

  test("a superseded run's queued check stays queued until a newer run holds a check, then is neutral", async () => {
    const { api, runs } = fakeApi();
    const a = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const idA = (await getAttemptCheckRunId(db, world.scope, a.attempt.id))!;
    // A newer run of the same workflow and sha, whose job is already running with no check yet.
    const b = await makeRun();
    await setState(b.attempt.id, "running");
    await setState(a.attempt.id, "cancelled", "superseded by a newer run");
    await r.sweepQueued();
    await r.idle();
    // Fail closed: nothing newer holds the name, so the old check is not completed.
    expect(runs.get(idA)?.status).toBe("queued");
    await setAttemptCheckRunId(db, world.scope, b.attempt.id, "5555", "live");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(idA)?.status).toBe("completed");
    expect(runs.get(idA)?.conclusion).toBe("neutral");
    expect(runs.get(idA)?.output?.title).toBe("Turntable: superseded");
  });

  test("a superseded run posts no new queued check", async () => {
    const { api, runs } = fakeApi();
    await makeRun();
    await makeRun(); // newer run, same workflow and sha
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    expect(runs.size).toBe(1);
  });

  test("checks off posts nothing", async () => {
    const { api, runs } = fakeApi();
    await setProjectChecksMode(db, world.scope, "off");
    await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    expect(runs.size).toBe(0);
  });

  test("a run cancelled by a concurrency group from another sha completes its queued check as cancelled", async () => {
    const { api, runs } = fakeApi();
    const a = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const idA = (await getAttemptCheckRunId(db, world.scope, a.attempt.id))!;
    const b = await makeRun("b".repeat(40));
    await setState(
      a.attempt.id,
      "cancelled",
      `${SUPERSEDED_BY_RUN} ${b.run.id} (concurrency group "g")`,
    );
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(idA)?.status).toBe("completed");
    expect(runs.get(idA)?.conclusion).toBe("cancelled");
  });

  test("a same-sha supersede by a concurrency group stays neutral", async () => {
    const { api, runs } = fakeApi();
    const a = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const idA = (await getAttemptCheckRunId(db, world.scope, a.attempt.id))!;
    const b = await makeRun();
    await setAttemptCheckRunId(db, world.scope, b.attempt.id, "5555", "live");
    await setState(
      a.attempt.id,
      "cancelled",
      `${SUPERSEDED_BY_RUN} ${b.run.id} (concurrency group "g")`,
    );
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(idA)?.conclusion).toBe("neutral");
  });

  test("live to shadow flip while queued: a failed job never completes turntable / build as neutral", async () => {
    const { api, runs } = fakeApi();
    const { claim, job } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    await setProjectChecksMode(db, world.scope, "shadow");
    await setState(claim.attempt.id, "running");
    r.started({ ...claim, attempt: await latest(job.id) });
    await r.idle();
    await setState(claim.attempt.id, "failure");
    r.finished(
      { ...claim, attempt: await latest(job.id) },
      { state: "failure", exitCode: 1, reason: "x" },
    );
    await r.idle();
    expect(runs.get(id)?.name).toBe("turntable / build");
    expect(runs.get(id)?.conclusion).toBe("cancelled");
    const shadow = [...runs.values()].find((b) => b.name === "shadow / build");
    expect(shadow?.conclusion).toBe("neutral");
  });

  test("live to shadow flip, cancelled before start: the old check is cancelled, not neutral", async () => {
    const { api, runs } = fakeApi();
    const { claim } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    await setProjectChecksMode(db, world.scope, "shadow");
    await setState(claim.attempt.id, "cancelled", "cancelled by user");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(id)?.conclusion).toBe("cancelled");
  });

  test("shadow to live flip while queued: start creates turntable / build", async () => {
    const { api, runs } = fakeApi();
    await setProjectChecksMode(db, world.scope, "shadow");
    const { claim, job } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    await setProjectChecksMode(db, world.scope, "live");
    await setState(claim.attempt.id, "running");
    r.started({ ...claim, attempt: await latest(job.id) });
    await r.idle();
    await setState(claim.attempt.id, "success");
    r.finished(
      { ...claim, attempt: await latest(job.id) },
      { state: "success", exitCode: 0, reason: "ok" },
    );
    await r.idle();
    const live = [...runs.values()].find((b) => b.name === "turntable / build");
    expect(live?.conclusion).toBe("success");
  });

  test("checks off while it waits, then on, then skipped before start: the skipped check is posted", async () => {
    const { api, runs } = fakeApi();
    await setProjectChecksMode(db, world.scope, "off");
    const { claim } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    expect(runs.size).toBe(0);
    // Turned on later (not through the clearing event), then the job is skipped unstarted.
    await db.run((h) =>
      h.orm
        .update(s.projects)
        .set({ checksMode: "live" } as never)
        .where(eq(s.projects.id, world.scope.projectId!)),
    );
    await setState(claim.attempt.id, "skipped");
    await db.run((h) =>
      h.orm
        .update(s.jobs)
        .set({ state: "skipped" } as never)
        .where(eq(s.jobs.id, claim.job.id)),
    );
    await r.sweepSkipped();
    await r.idle();
    expect([...runs.values()].map((b) => b.name)).toEqual(["turntable / build"]);
  });

  test("shadow to live flip, cancelled before the sweep: the shadow check is closed, not left queued", async () => {
    const { api, runs } = fakeApi();
    await setProjectChecksMode(db, world.scope, "shadow");
    const { claim } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    await setState(claim.attempt.id, "cancelled", "cancelled by user");
    await setProjectChecksMode(db, world.scope, "live");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(id)?.status).toBe("completed");
    expect(runs.get(id)?.conclusion).toBe("cancelled");
  });

  test("a requeued attempt takes the check and its queued mark; the old attempt never closes it", async () => {
    const { api, runs } = fakeApi();
    const { claim, job } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    // What lease.ts does for a network requeue: the mark moves to the new attempt.
    await setState(claim.attempt.id, "infra_error", "network_degraded: x");
    const next = (await createAttempt(db, world.scope, { jobId: job.id, provider: "fake" }))!;
    await db.run(async (h) => {
      const [old] = await h.orm
        .select()
        .from(s.jobAttempts)
        .where(eq(s.jobAttempts.id, claim.attempt.id));
      await h.orm
        .update(s.jobAttempts)
        .set({
          checkRunId: id,
          checkQueuedAt: old!.checkQueuedAt,
          checkQueuedMode: old!.checkQueuedMode,
        })
        .where(eq(s.jobAttempts.id, next.id));
      await h.orm
        .update(s.jobAttempts)
        .set({ checkQueuedAt: null, checkQueuedMode: null })
        .where(eq(s.jobAttempts.id, claim.attempt.id));
    });
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(id)?.status).toBe("queued");
    await setState(next.id, "running");
    r.started({ ...claim, attempt: await latest(job.id) });
    await r.idle();
    expect(runs.get(id)?.status).toBe("in_progress");
  });

  test("a retry that inherited the check without the mark is not closed by the old attempt's mark", async () => {
    const { api, runs } = fakeApi();
    const { claim, job } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    await setState(claim.attempt.id, "infra_error", "network_degraded: x");
    const next = (await createAttempt(db, world.scope, { jobId: job.id, provider: "fake" }))!;
    await setAttemptCheckRunId(db, world.scope, next.id, id, "live");
    await r.sweepQueued();
    await r.idle();
    expect(runs.get(id)?.status).toBe("queued");
  });

  test("a reused check of a waiting attempt keeps the queued mark, so start moves it to running", async () => {
    const { api, runs } = fakeApi();
    const { claim, job } = await makeRun();
    const r = reporter(api);
    await r.sweepQueued();
    await r.idle();
    await db.run((h) =>
      h.orm
        .update(s.jobAttempts)
        .set({ checkRunId: null, checkQueuedAt: null, checkQueuedMode: null })
        .where(eq(s.jobAttempts.id, claim.attempt.id)),
    );
    await r.sweepQueued();
    await r.idle();
    const id = (await getAttemptCheckRunId(db, world.scope, claim.attempt.id))!;
    await setState(claim.attempt.id, "running");
    r.started({ ...claim, attempt: await latest(job.id) });
    await r.idle();
    expect(runs.get(id)?.status).toBe("in_progress");
  });

  test("queued attempts of a checks-off project are dismissed and never starve a live project", async () => {
    const { api, runs } = fakeApi();
    await makeRun(); // live project, oldest attempt
    const off = await createProject(db, { orgId: world.scope.orgId }, { slug: "off", name: "Off" });
    const offScope = { orgId: world.scope.orgId, projectId: off.id };
    for (let i = 0; i < SKIP_BATCH; i++) {
      const run = await createRun(db, offScope, {
        workflowPath: ".github/workflows/ci.yml",
        event: "push",
        ref: "refs/heads/main",
        sha: (i.toString(16) + "c".repeat(40)).slice(0, 40),
        repo: "acme/other",
      });
      const job = (await createJob(db, offScope, { runId: run.id, jobKey: "b", name: "b" }))!;
      await createAttempt(db, offScope, { jobId: job.id, provider: "fake" });
    }
    const r = reporter(api);
    for (let i = 0; i < 3; i++) {
      await r.sweepQueued();
      await r.idle();
    }
    expect([...runs.values()].map((b) => b.name)).toEqual(["turntable / build"]);
  });
});
