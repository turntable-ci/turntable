// #735: the optional PR summary comment: off by default, one comment per pull request edited in
// place, and no log text in it.
import { beforeEach, describe, expect, test } from "bun:test";
import { createAttempt, createJob, createRun, type Db } from "../src/db";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import type { CheckRunBody, CheckRunsApi } from "../src/checks/client";
import {
  githubPrCommentsApi,
  PR_SUMMARY_MARKER,
  type PrCommentsApi,
  PrCommentsError,
  renderPrSummary,
} from "../src/checks/pr-summary";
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
function fakeComments(o: { findDelayMs?: number; shared?: Map<string, string> } = {}) {
  const store = o.shared ?? new Map<string, string>();
  const calls: string[] = [];
  let n = 100;
  const api: PrCommentsApi = {
    async find() {
      calls.push("find");
      const ids = [...store.entries()]
        .filter(([, b]) => b.startsWith(PR_SUMMARY_MARKER))
        .map(([id]) => id);
      if (o.findDelayMs) await Bun.sleep(o.findDelayMs);
      return ids;
    },
    async remove(_t, _r, id) {
      calls.push("remove");
      store.delete(id);
    },
    async create(_t, _r, _p, body) {
      calls.push("create");
      const id = String(o.shared ? store.size + 100 + n++ : n++);
      store.set(id, body);
      return id;
    },
    async update(_t, _r, id, body) {
      calls.push("update");
      if (!store.has(id)) throw new PrCommentsError(404, "update comment");
      store.set(id, body);
    },
  };
  return { api, store, calls };
}
const auth: TokenMinter = { mint: async () => ({ token: "t" }) };

let db: Db;
let world: Awaited<ReturnType<typeof setupChecksWorld>>;
beforeEach(async () => {
  world = await setupChecksWorld();
  db = world.db;
});

async function prRun(jobs: string[], o: { workflow?: string; sha?: string } = {}) {
  const run = await createRun(db, world.scope, {
    workflowPath: `.github/workflows/${o.workflow ?? "ci.yml"}`,
    event: "pull_request",
    ref: "refs/pull/7/merge",
    sha: o.sha ?? world.sha,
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
    expect(body).toContain("`a\\|b [x](http://evil)  tick`");
    expect(body.startsWith(PR_SUMMARY_MARKER)).toBe(true);
    expect(body).toContain("https://tt.example/o/p/runs/r1");
  });

  const on = () =>
    putStoredSetting(
      db,
      { kind: "project", id: world.scope.projectId, orgId: world.scope.orgId },
      "pr_summary_comment",
      true,
      "t",
      1,
    );
  const reporter = (c: ReturnType<typeof fakeComments>) =>
    new CheckReporter({ db, auth, api: fakeChecks(), comments: c.api, sleep: async () => {} });

  test("names are code spans: no mention, issue reference or autolink", () => {
    const body = renderPrSummary({
      jobs: [{ name: "@x/y #1 https://evil.example", state: "success" }],
    });
    expect(body).toContain("`@x/y #1 https://evil.example`");
  });

  test("two replicas racing leave one comment", async () => {
    await on();
    const shared = new Map<string, string>();
    const a = fakeComments({ shared, findDelayMs: 10 });
    const b = fakeComments({ shared, findDelayMs: 10 });
    const [c1, c2] = await prRun(["build", "test"]);
    const ra = reporter(a);
    const rb = reporter(b);
    ra.started(c1!);
    rb.started(c2!);
    await Promise.all([ra.idle(), rb.idle()]);
    expect(shared.size).toBe(1);
    // The losing replica's update was written, not dropped.
    const stored = [...shared.values()][0]!;
    expect(stored).toContain("`build`");
    expect(stored).toContain("`test`");
  });

  test("a run held for an unapproved author never reaches the comment", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const [ok] = await prRun(["build"], { sha: "a".repeat(40) });
    const held = await createRun(db, world.scope, {
      workflowPath: ".github/workflows/ci.yml",
      event: "pull_request",
      ref: "refs/pull/7/merge",
      sha: "b".repeat(40),
      repo: "acme/web",
      prNumber: 7,
    });
    await createJob(db, world.scope, {
      runId: held.id,
      jobKey: "x",
      name: "UNAPPROVED fork text",
      approvalKind: "untrusted_author",
    });
    r.finished(ok!, { state: "success", reason: "" });
    await r.idle();
    const body = [...c.store.values()][0]!;
    expect(body).toContain("`build`");
    expect(body).not.toContain("UNAPPROVED");
    expect(body).not.toContain("b".repeat(7));
  });

  test("two workflows share the table, labelled by workflow", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const [ci] = await prRun(["build"], { workflow: "ci.yml" });
    const [lint] = await prRun(["lint"], { workflow: "lint.yml" });
    r.started(ci!);
    await r.idle();
    r.started(lint!);
    await r.idle();
    const body = [...c.store.values()][0]!;
    expect(c.store.size).toBe(1);
    expect(body).toContain("`build`");
    expect(body).toContain("`lint`");
    expect(body).toContain("`lint.yml`");
    expect(body).toContain("for `");
  });

  test("an event of an older commit does not overwrite the newer table", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const [old] = await prRun(["old-job"], { sha: "a".repeat(40) });
    const [fresh] = await prRun(["new-job"], { sha: "b".repeat(40) });
    r.started(fresh!);
    await r.idle();
    r.finished(old!, { state: "success", reason: "" });
    await r.idle();
    const body = [...c.store.values()][0]!;
    expect(body).toContain("new-job");
    expect(body).not.toContain("old-job");
  });

  test("the comment id is remembered: later events list nothing", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const [a] = await prRun(["build"]);
    r.started(a!);
    await r.idle();
    const finds = c.calls.filter((x) => x === "find").length;
    r.finished(a!, { state: "success", reason: "" });
    await r.idle();
    expect(c.calls.filter((x) => x === "find").length).toBe(finds);
    expect(c.calls.at(-1)).toBe("update");
  });

  test("a deleted comment is replaced, not lost", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const [a] = await prRun(["build"]);
    r.started(a!);
    await r.idle();
    c.store.clear();
    r.finished(a!, { state: "success", reason: "" });
    await r.idle();
    expect(c.store.size).toBe(1);
  });

  test("an older commit's event coalesced with the newer run's last event still writes the newer state", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const [old] = await prRun(["old-job"], { sha: "a".repeat(40) });
    const [fresh] = await prRun(["new-job"], { sha: "b".repeat(40) });
    // The old run's event is queued first; the new run's events fold into that update.
    r.finished(old!, { state: "cancelled", reason: "" });
    r.started(fresh!);
    r.finished(fresh!, { state: "success", reason: "" });
    await r.idle();
    const body = [...c.store.values()][0]!;
    expect(body).toContain("new-job");
    expect(body).not.toContain("old-job");
  });

  test("a delete that finds the comment already gone does not lose the update", async () => {
    await on();
    const shared = new Map<string, string>();
    const a = fakeComments({ shared, findDelayMs: 10 });
    const origRemove = a.api.remove;
    a.api.remove = async (t, r, id) => {
      await origRemove(t, r, id);
      throw new PrCommentsError(404, "delete comment");
    };
    const b = fakeComments({ shared, findDelayMs: 10 });
    const [c1, c2] = await prRun(["build", "test"]);
    const ra = reporter(a);
    const rb = reporter(b);
    ra.started(c1!);
    rb.started(c2!);
    await Promise.all([ra.idle(), rb.idle()]);
    expect(shared.size).toBe(1);
  });

  test("queued updates for one pull request coalesce", async () => {
    await on();
    const c = fakeComments();
    const r = reporter(c);
    const claims = await prRun(["a", "b", "c", "d"]);
    for (const x of claims) r.started(x);
    await r.idle();
    expect(c.calls.filter((x) => x === "create" || x === "update").length).toBeLessThan(4);
    expect(c.store.size).toBe(1);
  });

  test("the setting says it ignores checks_mode", async () => {
    const { prSummaryCommentSetting } = await import("../src/settings/definitions");
    expect(prSummaryCommentSetting.description).toContain("checks_mode");
  });
});

describe("the GitHub comments client (#735)", () => {
  const mk = (pages: unknown[][]) => {
    const seen: string[] = [];
    const api = githubPrCommentsApi({
      baseUrl: "https://gh.test",
      fetch: (async (url: string, init: RequestInit) => {
        seen.push(`${init.method} ${url}`);
        if (init.method === "DELETE") return new Response(null, { status: 204 });
        const page = Number(new URL(url).searchParams.get("page") ?? 1);
        return Response.json(pages[page - 1] ?? []);
      }) as never,
    });
    return { api, seen };
  };
  const mine = (id: number, app: number, type = "Bot", body = PR_SUMMARY_MARKER) => ({
    id,
    body,
    user: { type },
    performed_via_github_app: { id: app },
  });

  test("find keeps only this App's marker comments, lowest id first, across pages", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => mine(1000 + i, 9, "Bot", "other"));
    page1[50] = mine(900, 9);
    const { api } = mk([
      page1,
      [mine(5, 9), mine(6, 8), mine(7, 9, "User"), mine(8, 9, "Bot", "x")],
    ]);
    expect(await api.find("t", "o/r", 1, "9")).toEqual(["5", "900"]);
  });

  test("without an app id any bot counts, a person never does", async () => {
    const { api } = mk([[mine(3, 1), mine(2, 1, "User")]]);
    expect(await api.find("t", "o/r", 1)).toEqual(["3"]);
  });

  test("remove deletes by id, and refuses a bad repo or id", async () => {
    const { api, seen } = mk([]);
    await api.remove("t", "o/r", "12");
    expect(seen).toEqual(["DELETE https://gh.test/repos/o/r/issues/comments/12"]);
    await expect(api.remove("t", "o/r", "../x")).rejects.toThrow();
    await expect(api.find("t", "o/../r x", 1)).rejects.toThrow();
    await expect(api.find("t", "o/r", 0)).rejects.toThrow();
  });

  test("an error carries the status and never the token", async () => {
    const api = githubPrCommentsApi({
      fetch: (async () => new Response("no", { status: 403 })) as never,
    });
    const e = await api.update("secret-token", "o/r", "1", "b").catch((x: Error) => x);
    expect((e as PrCommentsError).status).toBe(403);
    expect((e as PrCommentsError).retryable).toBe(false);
    expect((e as Error).message).not.toContain("secret-token");
  });
});
