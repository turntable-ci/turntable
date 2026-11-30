// #880: a run of a `pushBranches` branch (event push, ref refs/heads/<name>) posts its check on
// the run's sha, like any other run.
import { expect, test } from "bun:test";
import {
  createAttempt,
  createJob,
  createRun,
  setProjectChecksMode,
  transitionJob,
  updateAttempt,
} from "../src/db";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import type { CheckRunBody, CheckRunsApi } from "../src/checks/client";
import { setupChecksWorld } from "./checks-helpers";

test("a push-branch run posts a check on its sha", async () => {
  const w = await setupChecksWorld();
  await setProjectChecksMode(w.db, w.scope, "live");
  const sha = "b".repeat(40);
  const run = await createRun(w.db, w.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    ref: "refs/heads/queue/7",
    sha,
    repo: "acme/web",
    headBranch: "queue/7",
  });
  const job = (await createJob(w.db, w.scope, { runId: run.id, jobKey: "build", name: "build" }))!;
  const att = (await createAttempt(w.db, w.scope, { jobId: job.id, provider: "fake" }))!;
  await transitionJob(w.db, w.scope, job.id, "running");
  await updateAttempt(w.db, w.scope, att.id, { state: "running" });
  const posted: CheckRunBody[] = [];
  const api: CheckRunsApi = {
    async create(_t, _repo, body) {
      posted.push({ ...body });
      return "1";
    },
    async update() {},
    async findByExternalId() {
      return undefined;
    },
  };
  const auth: TokenMinter = { mint: async () => ({ token: "t" }) };
  const r = new CheckReporter({ db: w.db, auth, api, sleep: async () => {} });
  const jobDone = (await transitionJob(w.db, w.scope, job.id, "success", { exitCode: 0 }))!;
  const done = (await updateAttempt(w.db, w.scope, att.id, { state: "success", exitCode: 0 }))!;
  r.finished(
    { attempt: done, job: jobDone, run, scope: w.scope },
    { state: "success", reason: "ok" },
  );
  await r.idle();
  expect(posted.length).toBeGreaterThan(0);
  expect(posted.every((b) => b.head_sha === sha)).toBe(true);
  expect(posted.at(-1)).toMatchObject({ status: "completed", conclusion: "success" });
});
