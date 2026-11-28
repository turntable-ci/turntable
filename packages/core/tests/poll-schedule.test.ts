// `on: schedule` through the poller (#823): a due tick runs once on the default branch tip with
// event `schedule` and `github.event.schedule`, as a protected run; a restart after downtime runs
// one catch-up; the hourly cap and the per-project `schedules` setting apply.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Db,
  ensureLocalTenant,
  listRuns,
  openDatabase,
  putStoredSetting,
  type Scope,
} from "../src/db";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { parseTrust } from "../src/db/repos";
import { makeGithub } from "./github-stub";

const WORKFLOW = `name: Nightly
on:
  schedule:
    - cron: '30 2 * * *'
jobs:
  full:
    runs-on: ubuntu-latest
    steps:
      - run: echo full
`;
const at = (iso: string): number => Date.parse(iso);

let db: Db;
let scope: Required<Scope>;
let now = 0;

beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
});

const poll = (max = 1000, yaml = WORKFLOW) => {
  const gh = makeGithub("acme/web");
  gh.state.files.set("*", yaml);
  const cfg = pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode: "off",
        maxRunsPerHour: max,
      },
    ],
  });
  return pollRepo(
    {
      db,
      github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
      provider: "docker",
      now: () => now,
    },
    cfg.repos[0]!,
  );
};
const schedRuns = async () => (await listRuns(db, scope)).filter((r) => r.event === "schedule");

describe("scheduled runs", () => {
  test("a due tick runs once, protected, on the default branch tip", async () => {
    now = at("2026-03-10T02:31:00Z");
    const out = await poll();
    expect(out.created).toHaveLength(1);
    const [run] = await schedRuns();
    expect(run?.sha).toBe("a".repeat(40));
    expect(run?.ref).toBe("refs/heads/main");
    expect(parseTrust({ trust: run?.trust ?? null })?.class).toBe("protected");
    expect(JSON.parse(run?.plan ?? "{}").github.event.schedule).toBe("30 2 * * *");
    // The same tick never runs twice, and the next one is not due yet.
    now = at("2026-03-10T02:40:00Z");
    expect((await poll()).created).toHaveLength(0);
    now = at("2026-03-10T23:00:00Z");
    expect((await poll()).created).toHaveLength(0);
    expect(await schedRuns()).toHaveLength(1);
  });

  test("boot catch-up: days of missed ticks make one run, and a restart does not refire", async () => {
    now = at("2026-03-01T02:31:00Z");
    await poll();
    now = at("2026-03-08T12:00:00Z"); // down for a week
    expect((await poll()).created).toHaveLength(1);
    expect((await poll()).created).toHaveLength(0); // "restart": state is in the database
    const runs = await schedRuns();
    expect(runs).toHaveLength(2);
  });

  test("a workflow first seen long after its tick does not run", async () => {
    now = at("2026-03-10T09:00:00Z");
    expect((await poll()).created).toHaveLength(0);
  });

  test("scheduled runs count under maxRunsPerHour", async () => {
    // Two schedules of one workflow an hour apart: with a cap of 2 (the skipped push marker counts as the first) the second is refused.
    const two = WORKFLOW.replace(
      "- cron: '30 2 * * *'",
      "- cron: '30 2 * * *'\n    - cron: '10 3 * * *'",
    );
    now = at("2026-03-10T02:31:00Z");
    expect((await poll(2, two)).created).toHaveLength(1);
    now = at("2026-03-10T03:11:00Z");
    const out = await poll(2, two);
    expect(out.created).toHaveLength(0);
    expect(out.refused.some((r) => r.reason === "hourly run cap reached")).toBe(true);
  });

  test("the project setting `schedules: off` stops them", async () => {
    await putStoredSetting(
      db,
      { kind: "project", id: scope.projectId, orgId: scope.orgId },
      "schedules",
      "off",
      "test",
      Date.now(),
    );
    now = at("2026-03-10T02:31:00Z");
    expect((await poll()).created).toHaveLength(0);
  });
});
