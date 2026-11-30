// The keep decision against the real store, and a run's kept checkouts freed when it ends (#855).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import {
  bindRepo,
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  type Job,
  openDatabase,
  type Scope,
} from "../src/db";
import { cancelRunJobs, getRun, onRunTerminal } from "../src/db/repos";
import { laterJobsPending, sharedCheckout } from "../src/scheduler/act-runner";
import { Scheduler } from "../src/scheduler";
import { DrainState } from "../src/scheduler/drain";

let world: FakeWorld;
let db: Db;
let scope: Required<Scope>;

beforeEach(async () => {
  world = new FakeWorld();
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "a", name: "a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  scope = { orgId: org.id, projectId: project.id };
  await bindRepo(db, scope, { forge: "github", owner: "acme", repo: "web" });
});
afterEach(() => world.dispose());

const newRun = () =>
  createRun(db, scope, { workflowPath: "w.yml", event: "push", ref: "main", sha: "a".repeat(40) });
const newJob = async (runId: string, key: string): Promise<Job> =>
  (await createJob(db, scope, { runId, jobKey: key, name: key }))!;

describe("the keep decision", () => {
  test("true while another job of the run is queued, false once none is left", async () => {
    const run = await newRun();
    const a = await newJob(run.id, "a");
    expect(await laterJobsPending(db, scope, run.id, a.id)).toBe(false);
    const b = await newJob(run.id, "b");
    expect(await laterJobsPending(db, scope, run.id, a.id)).toBe(true);
    expect(await laterJobsPending(db, scope, run.id, b.id)).toBe(true);
    // another run's jobs do not count
    const other = await newRun();
    await newJob(other.id, "x");
    const solo = await newRun();
    const s1 = await newJob(solo.id, "s");
    expect(await laterJobsPending(db, scope, solo.id, s1.id)).toBe(false);
  });

  test("a job waiting on an approval counts", async () => {
    const run = await newRun();
    const a = await newJob(run.id, "a");
    await createJob(db, scope, {
      runId: run.id,
      jobKey: "d",
      name: "d",
      approvalKind: "environment",
    });
    expect(await laterJobsPending(db, scope, run.id, a.id)).toBe(true);
  });
});

describe("a run that ends", () => {
  test("a failed run's kept checkout is gone right after", async () => {
    const run = await newRun();
    const job = await newJob(run.id, "only");
    await createAttempt(db, scope, { jobId: job.id, provider: "fake" });
    let disposed = 0;
    const co = sharedCheckout(async () => ({
      tarball: new Uint8Array(),
      readFile: () => undefined,
      dispose: () => void disposed++,
    }));
    const sched = new Scheduler({
      db,
      providers: () => world.provider(),
      runner: async (ctx) => {
        // the job's checkout, released with a later job still to start: kept
        const got = await co(ctx.run, { owner: "acme", repo: "web" }, { keep: async () => true });
        got.dispose?.();
        await Bun.sleep(5);
        expect(disposed).toBe(0);
        return { state: "failure" as const, exitCode: 1, reason: "test" };
      },
      leaseMs: 60_000,
      drain: new DrainState(),
      onRunFinished: (id) => co.forgetRun(id),
    });
    sched.start();
    const end = Date.now() + 5000;
    while (disposed === 0 && Date.now() < end) await Bun.sleep(20);
    await sched.stop();
    expect((await getRun(db, scope, run.id))?.status).toBe("failure");
    expect(disposed).toBe(1);
    co.close();
  });
});

describe("any terminal transition frees the kept checkout (#859)", () => {
  test("cancelling a run whose jobs are all queued drops it right after", async () => {
    const run = await newRun();
    await newJob(run.id, "a");
    await newJob(run.id, "b");
    let disposed = 0;
    const co = sharedCheckout(async () => ({
      tarball: new Uint8Array(),
      readFile: () => undefined,
      dispose: () => void disposed++,
    }));
    const off = onRunTerminal((id) => co.forgetRun(id));
    try {
      (await co(run, { owner: "acme", repo: "web" }, { keep: async () => true })).dispose?.();
      await Bun.sleep(5);
      expect(disposed).toBe(0);
      await cancelRunJobs(db, scope, run.id);
      await Bun.sleep(5);
      expect((await getRun(db, scope, run.id))?.status).toBe("cancelled");
      expect(disposed).toBe(1);
    } finally {
      off();
      co.close();
    }
  });
});
