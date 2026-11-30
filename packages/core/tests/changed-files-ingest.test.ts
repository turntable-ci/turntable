// Shards limited by `paths` (operator config): which changed set each event uses, and that an
// unknown, truncated or unusable set runs every shard. The decision is stored in the run's plan
// at ingest, so a rerun never recomputes it.
import { beforeEach, expect, test } from "bun:test";
import { listRuns, openDatabase, ensureLocalTenant, type Db, type Scope } from "../src/db";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { SHA, makeGithub } from "./github-stub";

const WORKFLOW = `name: CI
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  merge_group:
jobs:
  tests:
    runs-on: ubuntu-latest
    steps:
      - name: Core tests
        run: echo core
      - name: UI tests
        run: echo ui
  gate:
    needs: [tests]
    runs-on: ubuntu-latest
    steps:
      - run: echo gate
`;

let db: Db;
let scope: Required<Scope>;
beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
});

const config = (over: Record<string, unknown> = {}) =>
  pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode: "allowlist",
        prBaseline: false,
        authors: ["octocat"],
        mergeQueue: true,
        ...over,
      },
    ],
  }).repos[0]!;

const poll = (gh: ReturnType<typeof makeGithub>, cfg = config()) =>
  pollRepo(
    {
      db,
      github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
      provider: "docker",
      now: () => 1_800_000_000_000,
    },
    cfg,
  );

const world = () => {
  const gh = makeGithub();
  gh.state.files.set("*", WORKFLOW);
  return gh;
};

const changedOf = async (event: string) => {
  const run = (await listRuns(db, scope)).find((r) => r.event === event)!;
  return (
    JSON.parse(run.plan!) as { changedFiles?: { status: string; files: string[]; total: number } }
  ).changedFiles;
};

const prWorld = (files: string[] | undefined) => {
  const gh = world();
  gh.state.pulls = [{ number: 5, user: "octocat", headSha: SHA("d"), baseRef: "main" }];
  if (files) gh.state.compare.set(`main...${SHA("d")}`, files);
  return gh;
};

test("a pull_request stores its changed files in the plan with no path filter or split", async () => {
  await poll(prWorld(["packages/ui/a.tsx", "README.md"]));
  expect(await changedOf("pull_request")).toEqual({
    status: "ok",
    files: ["packages/ui/a.tsx", "README.md"],
    total: 2,
  });
});

test("a missing base (compare 404) is unknown, never an empty list", async () => {
  await poll(prWorld(undefined));
  expect((await changedOf("pull_request"))?.status).toBe("unknown");
});

test("the first push to a branch has no before: unknown", async () => {
  await poll(world());
  expect(await changedOf("push")).toEqual({ status: "unknown", files: [], total: 0 });
});

test("a push compares before..after", async () => {
  const gh = world();
  await poll(gh);
  gh.state.head = { sha: SHA("c"), message: "feat: ui", login: "octocat" };
  gh.state.compare.set(`${SHA("a")}...${SHA("c")}`, ["x/y.ts"]);
  await poll(gh);
  const latest = (await listRuns(db, scope)).find((r) => r.sha === SHA("c"))!;
  expect((JSON.parse(latest.plan!) as { changedFiles: unknown }).changedFiles).toEqual({
    status: "ok",
    files: ["x/y.ts"],
    total: 1,
  });
});
