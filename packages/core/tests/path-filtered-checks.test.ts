// A bound workflow whose event matches but whose `paths` filter excludes the change gets
// `skipped` checks (#729), so a required check resolves. Opt-in per project.
import { beforeEach, describe, expect, test } from "bun:test";
import { type Db, setProjectChecksMode } from "../src/db";
import { putStoredSetting } from "../src/db/repos/settings";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import { CheckRunsError, type CheckRunBody, type CheckRunsApi } from "../src/checks/client";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { listRuns } from "../src/db";
import { SHA, makeGithub } from "./github-stub";
import { setupChecksWorld } from "./checks-helpers";

const WORKFLOW = `name: CI
on:
  pull_request:
    paths: ['src/**']
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
`;

function fakeApi() {
  const runs = new Map<string, CheckRunBody>();
  let next = 1;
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
    async hasCheckRun(_t, _repo, _sha, name) {
      return [...runs.values()].some((b) => b.name === name);
    },
    async listByExternalPrefix(_t, _repo, sha, prefix) {
      return [...runs.values()]
        .filter((b) => b.head_sha === sha && b.external_id?.startsWith(prefix))
        .map((b) => ({ name: b.name ?? "", externalId: b.external_id ?? "" }));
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
});

const optIn = (on: boolean) =>
  putStoredSetting(
    db,
    { kind: "project", id: world.scope.projectId, orgId: world.scope.orgId },
    "checks_skip_path_filtered",
    on,
    "t",
    1,
  );

const poll = async (
  reporter: CheckReporter,
  workflow: string,
  files: string[],
  repo = "acme/web",
  author = "octocat",
  prMode: "allowlist" | "approval" = "allowlist",
) => {
  const gh = makeGithub(repo);
  gh.state.files.set("*", workflow);
  gh.state.pulls = [{ number: 5, user: author, headSha: SHA("d"), baseRef: "main" }];
  gh.state.compare.set(`main...${SHA("d")}`, files);
  const cfg = pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo,
        org: "acme",
        project: "app",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode,
        prBaseline: false,
        authors: ["octocat"],
      },
    ],
  }).repos[0]!;
  return pollRepo(
    {
      db,
      github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
      provider: "docker",
      now: () => 1_800_000_000_000,
      onPathFiltered: (info) => reporter.postPathFiltered(info).then(() => {}),
    },
    cfg,
  );
};

describe("skipped checks for a path-filtered workflow (#729)", () => {
  test("a docs-only PR gets one skipped check per job, and no run is made", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW, ["docs/a.md"]);
    expect(await listRuns(db, world.scope)).toHaveLength(0);
    const posted = [...runs.values()];
    expect(posted.map((r) => r.name).toSorted()).toEqual(["turntable / build", "turntable / lint"]);
    for (const r of posted) {
      expect(r).toMatchObject({ status: "completed", conclusion: "skipped", head_sha: SHA("d") });
      expect(r.output?.summary).toContain("path filter");
      expect(r.output?.summary).toContain("src/**");
    }
  });

  test("a PR that touches a matching path is a normal run and posts no skipped check", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW, ["src/a.ts"]);
    expect(runs.size).toBe(0);
    expect(await listRuns(db, world.scope)).toHaveLength(1);
  });

  test("posting twice for the same sha does not duplicate the checks", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const info = {
      scope: world.scope,
      repo: "acme/web",
      sha: SHA("d"),
      checkScope: undefined,
      reason: "no changed file matches paths src/**",
      jobs: [{ name: "build", matrix: null }],
    };
    expect(await rep.postPathFiltered(info)).toBe(1);
    expect(await rep.postPathFiltered(info)).toBe(0);
    expect(runs.size).toBe(1);
  });

  test("shadow mode posts a neutral shadow check", async () => {
    await setProjectChecksMode(db, world.scope, "shadow");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW, ["docs/a.md"]);
    expect([...runs.values()].map((r) => [r.name, r.conclusion]).toSorted()).toEqual([
      ["shadow / build", "neutral"],
      ["shadow / lint", "neutral"],
    ]);
  });

  test("a project that has not opted in, or has checks off, posts nothing", async () => {
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await setProjectChecksMode(db, world.scope, "live");
    await poll(rep, WORKFLOW, ["docs/a.md"]); // not opted in
    expect(runs.size).toBe(0);
    await optIn(true);
    await setProjectChecksMode(db, world.scope, "off");
    const gh2 = fakeApi();
    const rep2 = new CheckReporter({ db, auth, api: gh2.api, sleep: async () => {} });
    await poll(rep2, WORKFLOW, ["docs/a.md"]);
    expect(gh2.runs.size).toBe(0);
  });

  test("a workflow whose event does not match posts nothing", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW.replace("pull_request:", "release:"), ["docs/a.md"]);
    await poll(rep, WORKFLOW.replace("pull_request:", "pull_request:\n    branches: [dev]"), [
      "docs/a.md",
    ]);
    expect(runs.size).toBe(0);
  });

  test("a repo not bound to the project posts nothing", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW, ["docs/a.md"], "acme/other");
    expect(runs.size).toBe(0);
  });

  test("a PR from a non-allowlisted author posts nothing, even when its filter excludes the change", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW, ["docs/a.md"], "acme/web", "mallory", "approval");
    expect(runs.size).toBe(0);
  });

  test("an existing check of the same name on the sha is never shadowed by a skipped one", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    runs.set("100", {
      name: "turntable / build",
      head_sha: SHA("d"),
      external_id: "attempt-real",
      status: "completed",
      conclusion: "failure",
    });
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    await poll(rep, WORKFLOW, ["docs/a.md"]);
    expect([...runs.values()].map((r) => [r.name, r.conclusion]).toSorted()).toEqual([
      ["turntable / build", "failure"],
      ["turntable / lint", "skipped"],
    ]);
  });

  const BOTH = `name: CI
on:
  push:
    paths: ['src/**']
  pull_request:
    paths: ['src/**']
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
`;
  const cfgOf = (over: Record<string, unknown>) =>
    pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          org: "acme",
          project: "app",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          prBaseline: false,
          authors: ["octocat"],
          ...over,
        },
      ],
    }).repos[0]!;
  const run = (
    gh: ReturnType<typeof makeGithub>,
    rep: CheckReporter,
    cfg: ReturnType<typeof cfgOf>,
  ) =>
    pollRepo(
      {
        db,
        github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
        provider: "docker",
        now: () => 1_800_000_000_000,
        onPathFiltered: (info) => rep.postPathFiltered(info).then(() => {}),
        onPathFilterRevoke: (info) => rep.revokePathFiltered(info).then(() => {}),
      },
      cfg,
    );
  // The newest check of each name is the one a ruleset reads.
  const newest = (runs: Map<string, CheckRunBody>) => {
    const by = new Map<string, CheckRunBody>();
    for (const b of runs.values()) by.set(b.name ?? "", b);
    return [...by.values()];
  };
  const docsPush = () => {
    const gh = makeGithub();
    gh.state.files.set("*", BOTH);
    gh.state.history = [{ sha: SHA("a"), parents: [SHA("e")] }];
    gh.state.events = [{ ref: "refs/heads/main", head: SHA("a"), before: SHA("e") }];
    gh.state.compare.set(`${SHA("e")}...${SHA("a")}`, ["docs/a.md"]);
    return gh;
  };

  test("a skip posted in an earlier poll is replaced when a fork PR on the sha is held later", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const cfg = cfgOf({ prMode: "approval" });
    await run(docsPush(), rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped"]);
    const gh = docsPush();
    gh.state.pulls = [
      { number: 9, user: "mallory", headSha: SHA("a"), baseRef: "release", headRepo: "evil/web" },
    ];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    const res = await run(gh, rep, cfg);
    expect(res.created.length).toBeGreaterThan(0); // held
    const now = newest(runs);
    expect(now).toHaveLength(1);
    expect(now[0]!.conclusion).toBeUndefined();
    expect(now[0]!.status).toBe("queued");
    // Another poll does not stack a second hold.
    const before = runs.size;
    await run(gh, rep, cfg);
    expect(runs.size).toBe(before);
  });

  test("a skip posted in an earlier poll is replaced when a PR on the sha is refused by the cap", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const cfg = cfgOf({ prMode: "allowlist", maxRunsPerHour: 1 });
    await run(docsPush(), rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped"]);
    const first = makeGithub();
    first.state.files.set("*", BOTH);
    first.state.head = { sha: SHA("f"), message: "feat: x", login: "octocat" };
    first.state.compare.set(`${SHA("f")}...${SHA("f")}`, []);
    await run(first, rep, cfg);
    const gh = docsPush();
    gh.state.pulls = [{ number: 9, user: "octocat", headSha: SHA("a"), baseRef: "release" }];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    const res = await run(gh, rep, cfg);
    expect(res.refused.some((r) => r.reason.includes("hourly run cap"))).toBe(true);
    const now = newest(runs).filter((r) => r.head_sha === SHA("a"));
    expect(now).toHaveLength(1);
    expect(now[0]!.status).toBe("queued");
  });

  // A later candidate that is the same PR, or does not use this workflow, needs no check: it
  // must not turn the PR's own correct skip into a check that never resolves.
  test("a docs-only draft PR marked ready keeps its skip (ready_for_review is not a trigger)", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const cfg = cfgOf({ prMode: "allowlist" });
    const gh = (draft: boolean, labels: string[] = []) => {
      const g = makeGithub();
      g.state.files.set("*", WORKFLOW);
      g.state.pulls = [
        { number: 5, user: "octocat", headSha: SHA("d"), baseRef: "main", draft, labels },
      ];
      g.state.compare.set(`main...${SHA("d")}`, ["docs/a.md"]);
      return g;
    };
    await run(gh(true), rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped", "skipped"]);
    await run(gh(false), rep, cfg);
    await run(gh(false), rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped", "skipped"]);
    await run(gh(false, ["documentation"]), rep, cfg);
    await run(gh(false, ["documentation"]), rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped", "skipped"]);
  });

  test("a revoke that fails is retried by a later poll", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    let down = false;
    const flaky: CheckRunsApi = {
      ...api,
      async create(t, r, body) {
        if (down && body.external_id?.startsWith("pathhold-")) throw new CheckRunsError(502, "x");
        return api.create(t, r, body);
      },
    };
    const rep = new CheckReporter({ db, auth, api: flaky, sleep: async () => {} });
    const cfg = cfgOf({ prMode: "approval" });
    await run(docsPush(), rep, cfg);
    const gh = docsPush();
    gh.state.pulls = [
      { number: 9, user: "mallory", headSha: SHA("a"), baseRef: "release", headRepo: "evil/web" },
    ];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    down = true;
    await run(gh, rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped"]);
    down = false;
    await run(gh, rep, cfg);
    expect(newest(runs).map((r) => r.status)).toEqual(["queued"]);
  });

  test("a poll that aborts after holding a fork PR still revokes the skip on a later poll", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const cfg = cfgOf({ prMode: "approval" });
    await run(docsPush(), rep, cfg);
    expect(newest(runs).map((r) => r.conclusion)).toEqual(["skipped"]);
    const gh = docsPush();
    gh.state.pulls = [
      { number: 9, user: "mallory", headSha: SHA("a"), baseRef: "release", headRepo: "evil/web" },
      { number: 10, user: "mallory", headSha: SHA("c"), baseRef: "release", headRepo: "evil/web" },
    ];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    const real = gh.fetch;
    const broken = {
      ...gh,
      fetch: ((input: string, init?: RequestInit) =>
        String(input).includes(`/compare/release...${SHA("c")}`)
          ? Promise.resolve(new Response("bad gateway", { status: 502 }))
          : real(input, init)) as typeof real,
    };
    await run(broken, rep, cfg).catch(() => {});
    gh.state.compare.set(`release...${SHA("c")}`, ["src/c.ts"]);
    await run(gh, rep, cfg);
    expect(newest(runs).map((r) => r.status)).toEqual(["queued"]);
  });

  test("a skip posted by a post that failed half way is still revoked", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    let down = true;
    const flaky: CheckRunsApi = {
      ...api,
      async create(t, r, body) {
        if (down && body.name === "turntable / lint") throw new CheckRunsError(502, "x");
        return api.create(t, r, body);
      },
    };
    const rep = new CheckReporter({ db, auth, api: flaky, sleep: async () => {} });
    const cfg = cfgOf({ prMode: "approval" });
    const two = (g: ReturnType<typeof makeGithub>) => {
      g.state.files.set(
        "*",
        `${BOTH}  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo l\n`,
      );
      return g;
    };
    await run(two(docsPush()), rep, cfg);
    down = false;
    expect(newest(runs).map((r) => r.name)).toEqual(["turntable / build"]);
    const gh = two(docsPush());
    gh.state.pulls = [
      { number: 9, user: "mallory", headSha: SHA("a"), baseRef: "release", headRepo: "evil/web" },
    ];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    await run(gh, rep, cfg);
    expect(newest(runs).map((r) => r.status)).toEqual(["queued"]);
  });

  test("a PR the repo does not track still blocks a skip on its head", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const gh = docsPush();
    gh.state.pulls = [
      { number: 9, user: "mallory", headSha: SHA("a"), baseRef: "release", headRepo: "evil/web" },
    ];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    await run(gh, rep, cfgOf({ prMode: "approval", prNumbers: [1] }));
    expect([...runs.values()].filter((r) => r.conclusion === "skipped")).toHaveLength(0);
  });

  test("a skip for a docs-only push never covers a fork PR on the same sha that is held", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const gh = makeGithub();
    gh.state.files.set("*", BOTH);
    gh.state.history = [{ sha: SHA("a"), parents: [SHA("e")] }];
    gh.state.events = [{ ref: "refs/heads/main", head: SHA("a"), before: SHA("e") }];
    gh.state.compare.set(`${SHA("e")}...${SHA("a")}`, ["docs/a.md"]);
    gh.state.pulls = [
      { number: 9, user: "mallory", headSha: SHA("a"), baseRef: "release", headRepo: "evil/web" },
    ];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    const res = await run(gh, rep, cfgOf({ prMode: "approval" }));
    expect(res.created.length).toBeGreaterThan(0); // the fork PR is held, not skipped
    expect([...runs.values()].filter((r) => r.conclusion === "skipped")).toHaveLength(0);
  });

  test("a skip for a capped PR's sha is not posted either", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const gh = makeGithub();
    gh.state.files.set("*", BOTH);
    gh.state.history = [{ sha: SHA("a"), parents: [SHA("e")] }];
    gh.state.events = [{ ref: "refs/heads/main", head: SHA("a"), before: SHA("e") }];
    gh.state.compare.set(`${SHA("e")}...${SHA("a")}`, ["docs/a.md"]);
    gh.state.pulls = [{ number: 9, user: "octocat", headSha: SHA("a"), baseRef: "release" }];
    gh.state.compare.set(`release...${SHA("a")}`, ["src/a.ts"]);
    // An earlier run uses the one hourly slot, so the PR is refused and gets no check this poll.
    const first = makeGithub();
    first.state.files.set("*", BOTH);
    first.state.head = { sha: SHA("f"), message: "feat: x", login: "octocat" };
    first.state.compare.set(`${SHA("f")}...${SHA("f")}`, []);
    const cfg = cfgOf({ prMode: "allowlist", maxRunsPerHour: 1 });
    await run(first, rep, cfg);
    expect(await listRuns(db, world.scope)).toHaveLength(1);
    const res = await run(gh, rep, cfg);
    expect(res.refused.some((r) => r.reason.includes("hourly run cap"))).toBe(true);
    expect([...runs.values()].filter((r) => r.conclusion === "skipped")).toHaveLength(0);
  });

  test("a push branch at or behind the default branch posts no skipped check", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    await optIn(true);
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    const gh = makeGithub();
    gh.state.files.set("*", BOTH);
    gh.state.branches.set("mq/1", SHA("c"));
    gh.state.compare.set(`main...${SHA("c")}`, []); // an ancestor of main
    await run(gh, rep, cfgOf({ prMode: "off", pushBranches: ["mq/**"] }));
    expect(
      [...runs.values()].filter((r) => r.conclusion === "skipped" && r.head_sha === SHA("c")),
    ).toHaveLength(0);
  });
});

describe("a failing check for a refused merge queue entry", () => {
  const info = () => ({
    scope: world.scope,
    repo: "acme/web",
    sha: SHA("c"),
    reason: "pr #7: head repo is a fork, and no recorded approval of its current head",
  });

  test("is posted once on the group sha with the reason and a fixed name", async () => {
    await setProjectChecksMode(db, world.scope, "live");
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    expect(await rep.postQueueRefused(info())).toBe("posted");
    expect(await rep.postQueueRefused(info())).toBe("exists");
    const [check] = [...runs.values()];
    expect(check).toMatchObject({
      name: "turntable / merge queue",
      head_sha: SHA("c"),
      status: "completed",
      conclusion: "failure",
    });
    expect(check?.output?.summary).toContain("no recorded approval");
  });

  test("is not posted with checks off", async () => {
    await setProjectChecksMode(db, world.scope, "off");
    const { api, runs } = fakeApi();
    const rep = new CheckReporter({ db, auth, api, sleep: async () => {} });
    expect(await rep.postQueueRefused(info())).toBe("unavailable");
    expect(runs.size).toBe(0);
  });
});
