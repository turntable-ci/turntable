// A job in a protected environment whose `if:` is already false is skipped, never held (#1062).
import { beforeEach, expect, test } from "bun:test";
import { workflowReadiness } from "../src/scheduler";
import {
  claimNextAttempt,
  createOrg,
  createPolledRun,
  createProject,
  type Db,
  finishAttempt,
  getRun,
  listAttempts,
  listJobs,
  openDatabase,
  setEnvPolicy,
  type Scope,
} from "../src/db";

let db: Db;
let scope: Scope;
const t = 1_700_000_000_000;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "acme", name: "Acme" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  scope = { orgId: org.id, projectId: project.id };
  await setEnvPolicy(db, org.id, {
    environment: "production",
    required: 1,
    allowAuthorApproval: false,
    by: "t",
    now: t,
  });
});

const planned = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  id: key,
  name: key,
  needs: [],
  needsIds: [],
  continueOnError: false,
  outputs: {},
  failFast: true,
  ...extra,
});

async function makeRun(jobs: Record<string, unknown>[], vars: Record<string, string> = {}) {
  const res = await createPolledRun(db, scope, {
    repo: "acme/app",
    provider: "test",
    now: t,
    run: {
      workflowPath: ".github/workflows/release.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      actor: "octo",
      trust: JSON.stringify({ class: "protected", workflowHash: "b".repeat(64) }),
      plan: JSON.stringify({ vars }),
    },
    jobs: jobs.map((p) => ({
      key: p.key as string,
      name: p.key as string,
      needs: p.needs as string[],
      planned: p,
    })),
  });
  return res!.run.id;
}

const states = async (runId: string) =>
  Object.fromEntries((await listJobs(db, scope, runId)).map((j) => [j.jobKey, j.state]));

test("a false if: skips an environment job without an approval, and the run succeeds", async () => {
  const runId = await makeRun(
    [
      planned("test"),
      planned("deploy", {
        environment: "production",
        ifExpr: "vars.TURNTABLE_CI != 'true'",
      }),
    ],
    { TURNTABLE_CI: "true" },
  );
  expect(await states(runId)).toEqual({ test: "queued", deploy: "skipped" });
  const job = (await listJobs(db, scope, runId)).find((j) => j.jobKey === "deploy")!;
  expect((await listAttempts(db, scope, job.id))[0]!.state).toBe("skipped");
  const c = (await claimNextAttempt(db, {
    owner: "w",
    leaseMs: 1000,
    now: t,
    globalCap: 9,
    perOrgCap: 9,
  }))!;
  await finishAttempt(db, scope, {
    attemptId: c.attempt.id,
    owner: "w",
    state: "success",
    exitCode: 0,
  });
  expect((await getRun(db, scope, runId))!.status).toBe("success");
});

test("a true if: still waits for the environment approval", async () => {
  const runId = await makeRun(
    [
      planned("deploy", {
        environment: "production",
        ifExpr: "vars.TURNTABLE_CI != 'true'",
      }),
    ],
    { TURNTABLE_CI: "false" },
  );
  expect(await states(runId)).toEqual({ deploy: "awaiting_approval" });
  expect((await getRun(db, scope, runId))!.status).not.toBe("success");
});

test("an if: on a needs result is decided once the need settles", async () => {
  const runId = await makeRun([
    planned("build"),
    planned("deploy", {
      environment: "production",
      needs: ["build"],
      needsIds: ["build"],
      ifExpr: "needs.build.result == 'failure'",
    }),
  ]);
  // The need has not settled: held as before.
  expect(await states(runId)).toEqual({ build: "queued", deploy: "awaiting_approval" });
  const c = (await claimNextAttempt(db, {
    owner: "w",
    leaseMs: 1000,
    now: t,
    globalCap: 9,
    perOrgCap: 9,
  }))!;
  await finishAttempt(db, scope, {
    attemptId: c.attempt.id,
    owner: "w",
    state: "success",
    exitCode: 0,
    readiness: workflowReadiness,
  });
  expect(await states(runId)).toEqual({ build: "success", deploy: "skipped" });
  expect((await getRun(db, scope, runId))!.status).toBe("success");
});
