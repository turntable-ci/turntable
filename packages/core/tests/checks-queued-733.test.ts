// #733: a job's check is posted as `queued` while it waits for a sandbox, moves to `in_progress`
// when it starts, never duplicates across restarts, and a superseded run's queued check completes
// as neutral only once a newer run holds a check of the same name.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createAttempt, createJob, createRun, type Db, setProjectChecksMode } from "../src/db";
import * as s from "../src/db/schema";
import { getAttemptCheckRunId, listAttempts, setAttemptCheckRunId } from "../src/db/repos";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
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

async function makeRun() {
  const run = await createRun(db, world.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    ref: "refs/heads/main",
    sha: world.sha,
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
    await setAttemptCheckRunId(db, world.scope, b.attempt.id, "5555");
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
});
