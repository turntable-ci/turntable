// #735: the optional PR summary comment: off by default, one comment per pull request edited in
// place, and no log text in it.
import { beforeEach, describe, expect, test } from "bun:test";
import { createAttempt, createJob, createRun, type Db } from "../src/db";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import type { CheckRunBody, CheckRunsApi } from "../src/checks/client";
import { PR_SUMMARY_MARKER, type PrCommentsApi, renderPrSummary } from "../src/checks/pr-summary";
import { putStoredSetting } from "../src/db/repos";
import { setupChecksWorld } from "./checks-helpers";

function fakeChecks(): CheckRunsApi {
  let n = 1;
  return {
    async create() {
      return String(n++);
    },
    async update(_t: string, _r: string, _i: string, _b: CheckRunBody) {},
    async findByExternalId() {
      return undefined;
    },
  };
}
function fakeComments() {
  const store = new Map<string, string>();
  let n = 100;
  const api: PrCommentsApi = {
    async find() {
      return [...store.entries()].find(([, b]) => b.startsWith(PR_SUMMARY_MARKER))?.[0];
    },
    async create(_t, _r, _p, body) {
      const id = String(n++);
      store.set(id, body);
      return id;
    },
    async update(_t, _r, id, body) {
      store.set(id, body);
    },
  };
  return { api, store };
}
const auth: TokenMinter = { mint: async () => ({ token: "t" }) };

let db: Db;
let world: Awaited<ReturnType<typeof setupChecksWorld>>;
beforeEach(async () => {
  world = await setupChecksWorld();
  db = world.db;
});

async function prRun(jobs: string[]) {
  const run = await createRun(db, world.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "pull_request",
    ref: "refs/pull/7/merge",
    sha: world.sha,
    repo: "acme/web",
    prNumber: 7,
  });
  const claims = [];
  for (const name of jobs) {
    const job = (await createJob(db, world.scope, { runId: run.id, jobKey: name, name }))!;
    const attempt = (await createAttempt(db, world.scope, { jobId: job.id, provider: "fake" }))!;
    claims.push({ attempt, job, run, scope: world.scope });
  }
  return claims;
}

describe("pr summary comment (#735)", () => {
  test("off by default: no comment is written", async () => {
    const c = fakeComments();
    const r = new CheckReporter({
      db,
      auth,
      api: fakeChecks(),
      comments: c.api,
      sleep: async () => {},
    });
    const [a] = await prRun(["build"]);
    r.started(a!);
    await r.idle();
    expect(c.store.size).toBe(0);
  });

  test("on: many jobs and events leave exactly one comment, edited in place", async () => {
    await putStoredSetting(
      db,
      { kind: "project", id: world.scope.projectId, orgId: world.scope.orgId },
      "pr_summary_comment",
      true,
      "t",
      1,
    );
    const c = fakeComments();
    const r = new CheckReporter({
      db,
      auth,
      api: fakeChecks(),
      comments: c.api,
      sleep: async () => {},
    });
    const claims = await prRun(["build", "test"]);
    for (const x of claims) r.started(x);
    for (const x of claims) r.finished(x, { state: "success", reason: "" });
    await r.idle();
    expect(c.store.size).toBe(1);
    const body = [...c.store.values()][0]!;
    expect(body).toContain("build");
    expect(body).toContain("test");
  });

  test("the body holds no log text and escapes names", () => {
    const body = renderPrSummary({
      jobs: [{ name: "a|b [x](http://evil) `tick`", state: "failure" }],
      runUrl: "https://tt.example/o/p/runs/r1",
    });
    expect(body).not.toContain("[x](http");
    expect(body).not.toContain("`");
    expect(body.startsWith(PR_SUMMARY_MARKER)).toBe(true);
    expect(body).toContain("https://tt.example/o/p/runs/r1");
  });
});
