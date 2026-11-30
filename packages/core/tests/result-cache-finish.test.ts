// A re-attached attempt finishes the shadow row the first controller wrote (#878): the row gets the
// real conclusion instead of staying pending forever.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import type { Provider } from "@turntable/provider-sdk";
import {
  bindRepo,
  claimNextAttempt,
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  openDatabase,
  recordExec,
  type Scope,
} from "../src/db";
import * as s from "../src/db/schema";
import { putShadow } from "../src/db/repos";
import { createActRunner, reconcileExpired, Scheduler } from "../src/scheduler";
import { DrainState } from "../src/scheduler/drain";

const FIXTURE = join(import.meta.dir, "../../act-runner/tests/fixtures/success.jsonl");
const WORKFLOW =
  "name: t\non: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
const source = {
  checkout: async () => ({
    tarball: new Uint8Array(),
    readFile: (p: string) => (p === "w.yml" ? WORKFLOW : undefined),
  }),
};

let world: FakeWorld;
let provider: Provider;
let db: Db;
let scope: Required<Scope>;

beforeEach(async () => {
  world = new FakeWorld();
  provider = world.provider();
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "a", name: "a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  scope = { orgId: org.id, projectId: project.id };
  await bindRepo(db, scope, { forge: "github", owner: "acme", repo: "web" });
});
afterEach(() => world.dispose());

async function startExec(pause = "1.2") {
  const sb = await provider.create({
    name: "job",
    labels: {},
    ttlSeconds: 600,
    network: { egress: "none" },
  });
  const { execId } = await provider.exec.start(sb.id, {
    argv: ["sh", "-c", `head -n 6 '${FIXTURE}'; sleep ${pause}; tail -n +7 '${FIXTURE}'`],
    timeoutSeconds: 30,
  });
  return { sandboxId: sb.id, execId };
}

/** A running attempt whose first controller died after starting act: what a reconcile finds. */
async function orphaned(pause?: string) {
  const run = await createRun(db, scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  const job = (await createJob(db, scope, { runId: run.id, jobKey: "hello", name: "hello" }))!;
  const attempt = (await createAttempt(db, scope, { jobId: job.id, provider: "fake" }))!;
  await claimNextAttempt(db, { owner: "dead", leaseMs: 1, now: 1, globalCap: 99, perOrgCap: 99 });
  const where = await startExec(pause);
  expect(await recordExec(db, scope, attempt.id, "dead", where)).toBe(true);
  return { run, job, attempt, ...where };
}

const controller = (owner: string, src: typeof source = source) =>
  new Scheduler({
    db,
    owner,
    providers: () => provider,
    runner: createActRunner({ db, source: src, pollMs: 20 }),
    leaseMs: 60_000,
    drain: new DrainState(),
  });

const reconcile = (sched: Scheduler) =>
  reconcileExpired(db, () => provider, {
    owner: sched.owner,
    leaseMs: 60_000,
    adopt: (c, r) => void sched.adopt(c, r),
  });

const pendingRow = async (o: Awaited<ReturnType<typeof orphaned>>) => {
  await putShadow(db, scope, {
    runId: o.run.id,
    jobId: o.job.id,
    key: "k".repeat(64),
    klass: "protected",
    eligible: true,
    reason: null,
    wouldHit: true,
    uplift: false,
    imageIdentity: "digest",
    now: Date.now() - 5000,
  });
};

test("an adopted attempt that is lost before it runs still records its conclusion", async () => {
  const o = await orphaned("0.05");
  await pendingRow(o);
  // An adoption record that needs an OIDC issuer this runner does not have: lost(...) exits early.
  await db.orm
    .update(s.jobAttempts)
    .set({ plan: "{}", adoptSpec: JSON.stringify({ v: 1, oidc: true }), trustClass: "protected" })
    .where(eq(s.jobAttempts.id, o.attempt.id));
  const sched = controller("adopted");
  expect((await reconcile(sched)).adopted).toHaveLength(1);
  await sched.idle();
  const [row] = await db.orm.select().from(s.jobResultShadow);
  expect(row).toMatchObject({ conclusion: "infra_error" });
});

test("a resumed attempt whose runner throws records infra_error on the shadow row", async () => {
  const o = await orphaned("0.05");
  await pendingRow(o);
  const sched = controller("throwing", {
    checkout: async () => {
      throw new Error("source down");
    },
  });
  expect((await reconcile(sched)).adopted).toHaveLength(1);
  await sched.idle();
  const [row] = await db.orm.select().from(s.jobResultShadow);
  expect(row).toMatchObject({ conclusion: "infra_error" });
});

test("a re-attached attempt records its conclusion on the shadow row", async () => {
  const o = await orphaned("0.05");
  await putShadow(db, scope, {
    runId: o.run.id,
    jobId: o.job.id,
    key: "k".repeat(64),
    klass: "protected",
    eligible: true,
    reason: null,
    wouldHit: true,
    uplift: false,
    imageIdentity: "digest",
    now: Date.now() - 5000,
  });
  const [before] = await db.orm.select().from(s.jobResultShadow);
  expect(before!.conclusion).toBeNull();
  const sched = controller("reattach");
  expect((await reconcile(sched)).adopted).toHaveLength(1);
  await sched.idle();
  const [after] = await db.orm.select().from(s.jobResultShadow);
  expect(after).toMatchObject({ conclusion: "success" });
  expect(after!.finishedAt).not.toBeNull();
  expect(after!.durationMs).toBeGreaterThanOrEqual(5000);
});
