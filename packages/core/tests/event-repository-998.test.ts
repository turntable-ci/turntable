// `github.event.repository` on every ingested and dispatched run (#998): the default-branch guard
// `github.ref == format('refs/heads/{0}', github.event.repository.default_branch)` must agree with
// GitHub. The values come from the binding and the ingest settings, never from a request.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  bindRepo,
  createOrg,
  createProject,
  ensureLocalTenant,
  getRun,
  listJobs,
  listRuns,
  openDatabase,
  type Db,
  type Scope,
} from "../src/db";
import { GithubClient, Poller, pollConfigSchema, pollRepo } from "../src/poll";
import { buildActEvent } from "../src/run/act-event";
import { repositoryObject, storedRepository } from "../src/run/repository-facts";
import { workflowReadiness } from "../src/scheduler/workflow-readiness";
import { dispatch, registry } from "../src/ops";
import { mintToken } from "./ops-helpers";
import { makeGithub } from "./github-stub";

const GUARD = "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
const NIGHTLY = `name: Nightly
on:
  schedule:
    - cron: '30 2 * * *'
  workflow_dispatch:
jobs:
  guarded:
    if: \${{ ${GUARD} }}
    runs-on: ubuntu-latest
    steps:
      - run: echo nightly
`;
const SHA = (c: string): string => c.repeat(40);

let db: Db;
beforeEach(() => {
  db = openDatabase(":memory:");
});

describe("repositoryObject", () => {
  test("carries the facts from the binding, and leaves unknown ones out", () => {
    expect(
      repositoryObject({
        repo: "acme/web",
        defaultBranch: "main",
        forgeRepoId: "42",
        repoPublic: true,
      }),
    ).toEqual({
      full_name: "acme/web",
      name: "web",
      owner: { login: "acme" },
      default_branch: "main",
      private: false,
      html_url: "https://github.com/acme/web",
      id: 42,
    });
    const bare = repositoryObject({ repo: "acme/web", defaultBranch: "main" });
    expect(bare.private).toBe(true);
    expect("id" in bare).toBe(false);
  });

  test("a stored repository is copied from an allowlist", () => {
    const got = storedRepository({ full_name: "a/b", default_branch: "main", token: "x", id: 1 });
    expect(got).toEqual({ full_name: "a/b", default_branch: "main", id: 1 });
  });
});

describe("schedule run", () => {
  const poll = async (cfgExtra: Record<string, unknown> = {}) => {
    const gh = makeGithub("acme/web");
    gh.state.files.set("*", NIGHTLY);
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          prMode: "off",
          ...cfgExtra,
        },
      ],
    });
    const run = async (now: number) =>
      pollRepo(
        {
          db,
          github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
          provider: "docker",
          now: () => now,
        },
        { ...cfg.repos[0]!, forgeRepoId: "77", repoPublic: false },
      );
    return run;
  };

  test("the default-branch guard is true, and the event has the repository", async () => {
    const scope = await ensureLocalTenant(db);
    const run = await poll();
    await run(Date.parse("2026-03-10T02:29:00Z"));
    await run(Date.parse("2026-03-10T02:31:00Z"));
    const [r] = (await listRuns(db, scope)).filter((x) => x.event === "schedule");
    expect(r?.ref).toBe("refs/heads/main");
    const ev = buildActEvent(r!) as { repository: Record<string, unknown> };
    expect(ev.repository).toEqual({
      full_name: "acme/web",
      name: "web",
      owner: { login: "acme" },
      default_branch: "main",
      private: true,
      html_url: "https://github.com/acme/web",
      id: 77,
    });
    const jobs = await listJobs(db, scope, r!.id);
    expect(workflowReadiness(jobs[0]!, [], r!).decision).toBe("ready");
  });
});

describe("workflow_dispatch run", () => {
  async function world() {
    const o = await createOrg(db, { slug: "acme", name: "acme" });
    const p = await createProject(db, { orgId: o.id }, { slug: "app", name: "App" });
    const scope: Required<Scope> = { orgId: o.id, projectId: p.id };
    const gh = makeGithub("acme/web", ".github/workflows/release.yml");
    gh.state.files.set("*", NIGHTLY);
    gh.state.branches.set("feature", SHA("d"));
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          org: "acme",
          project: "app",
          workflow: ".github/workflows/release.yml",
          defaultBranch: "main",
        },
      ],
    });
    await bindRepo(db, scope, { forge: "github", owner: "acme", repo: "web" });
    const poller = new Poller({ db, config: cfg, fetch: gh.fetch, now: () => 1_800_000_000_000 });
    const env = {
      registry,
      db,
      now: () => 1_800_000_000_000,
      runDispatcher: (
        s: Required<Scope>,
        r: string | undefined,
        q: Parameters<typeof poller.dispatch>[2],
      ) => poller.dispatch(s, r, q),
    };
    const tok = (await mintToken(db, scope, "release_operator", { kind: "person" })).secret;
    const go = async (ref: string) => {
      const res = await dispatch(env, { kind: "bearer", token: tok }, "run_dispatch", {
        project: "app",
        workflow: ".github/workflows/release.yml",
        ref,
      });
      if (!res.ok) throw new Error(res.error.message);
      const id = (res.output as { run_id: string }).run_id;
      const run = (await getRun(db, scope, id))!;
      const jobs = await listJobs(db, scope, id);
      return { run, verdict: workflowReadiness(jobs[0]!, [], run).decision };
    };
    return { go };
  }

  test("the guard is true on the default branch and false on another branch", async () => {
    const w = await world();
    const main = await w.go("main");
    expect(main.verdict).toBe("ready");
    const ev = buildActEvent(main.run) as { repository: { default_branch: string; name: string } };
    expect(ev.repository).toMatchObject({ default_branch: "main", name: "web" });
    const other = await w.go("feature");
    expect(other.run.ref).toBe("refs/heads/feature");
    expect(other.verdict).toBe("skip");
    // The default branch is the project's own, not the dispatched ref's.
    expect(
      (buildActEvent(other.run) as { repository: { default_branch: string } }).repository
        .default_branch,
    ).toBe("main");
  });
});
