// #730 review: the queue setting is read through the process's settings runtime, so a lock in
// turntable.toml binds the engine the way it binds the ops, and a run with no `concurrency:`
// does not resolve the setting at all.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createPolledRun,
  ensureLocalTenant,
  getRun,
  listRuns,
  openDatabase,
  putStoredSetting,
  setRunStatus,
  type Db,
  type Scope,
} from "../src/db";
import { effectiveConcurrencyQueueMax } from "../src/ops/setting-guard";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { newTagCaches } from "../src/poll/ingest";
import { setAmbientSettings } from "../src/settings/ambient";
import { settingsRegistry } from "../src/settings/definitions";
import { createSettingsRuntime } from "../src/settings/resolve";
import { EMPTY_TOML, type TomlLayer } from "../src/settings/toml";
import { makeGithub, SHA } from "./github-stub";

const WF = ".github/workflows/ci.yml";
const yaml = (concurrency: string) => `name: CI
on:
  push:
    branches: [main]
${concurrency}jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`;

let db: Db;
let scope: Required<Scope>;
let orgSlug: string;
let projectSlug: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
  const org = await db.orm.query.orgs.findFirst();
  const project = await db.orm.query.projects.findFirst();
  orgSlug = org!.slug;
  projectSlug = project!.slug;
});
afterEach(() => setAmbientSettings(undefined));

/** A file layer with one project value; `reads` counts lookups of project sections. */
function fileLayer(value: number): { toml: TomlLayer; reads: () => number } {
  let n = 0;
  const projects = new Map<string, Map<string, unknown>>();
  const get = projects.get.bind(projects);
  projects.get = (k) => (n++, get(k));
  projects.set(`${orgSlug}/${projectSlug}`, new Map([["concurrency_queue_max", value]]));
  n = 0;
  return { toml: { ...EMPTY_TOML, file: "turntable.toml", projects }, reads: () => n };
}

const store = (n: number) =>
  putStoredSetting(
    db,
    { kind: "project", id: scope.projectId, orgId: scope.orgId },
    "concurrency_queue_max",
    n,
    "test",
    Date.now(),
  );

describe("concurrency_queue_max reads the ambient runtime (#730)", () => {
  test("a file value of 0 beats a stored 100 where the poller calls it", async () => {
    await store(100);
    setAmbientSettings(createSettingsRuntime(settingsRegistry, {}, fileLayer(0).toml));
    expect(await effectiveConcurrencyQueueMax(undefined, db, scope.orgId, scope.projectId)).toBe(0);
  });

  test("a file value of 5 with nothing stored queues", async () => {
    setAmbientSettings(createSettingsRuntime(settingsRegistry, {}, fileLayer(5).toml));
    expect(await effectiveConcurrencyQueueMax(undefined, db, scope.orgId, scope.projectId)).toBe(5);
  });
});

describe("the poller resolves the setting only for a run with a concurrency group (#730)", () => {
  async function pollOnce(workflow: string): Promise<number> {
    const layer = fileLayer(3);
    setAmbientSettings(createSettingsRuntime(settingsRegistry, {}, layer.toml));
    const gh = makeGithub("acme/web", WF);
    gh.state.files.set("*", workflow);
    gh.state.history = [{ sha: SHA("a"), parents: [] }];
    const config = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [{ repo: "acme/web", workflow: WF, defaultBranch: "main", prMode: "off" }],
    });
    const github = new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" });
    const entry = config.repos[0] as (typeof config.repos)[number];
    await pollRepo(
      { db, github, provider: "docker", now: () => 1_800_000_000_000, tagCaches: newTagCaches() },
      { ...entry, primary: true },
    );
    expect((await listRuns(db, scope, { limit: 10 })).length).toBe(1);
    return layer.reads();
  }

  test("no group: the setting is not read", async () => {
    expect(await pollOnce(yaml(""))).toBe(0);
  });

  test("a group: the setting is read", async () => {
    expect(await pollOnce(yaml("concurrency:\n  group: deploy\n"))).toBeGreaterThan(0);
  });
});

// Keeps the imports honest for the queue behaviour the file value drives.
test("a file value of 2 caps the queue through createPolledRun", async () => {
  setAmbientSettings(createSettingsRuntime(settingsRegistry, {}, fileLayer(2).toml));
  const max = await effectiveConcurrencyQueueMax(undefined, db, scope.orgId, scope.projectId);
  const push = async (n: number) =>
    (await createPolledRun(db, scope, {
      repo: "acme/app",
      provider: "test",
      queueMax: max,
      run: {
        workflowPath: WF,
        event: "push",
        ref: "refs/heads/main",
        sha: String(n).padStart(40, "0"),
        concurrencyGroup: "g",
      },
      jobs: [{ key: "j", name: "j", needs: [] }],
    }))!.run.id;
  const r1 = await push(1);
  await setRunStatus(db, scope, r1, "running");
  const r2 = await push(2);
  await push(3);
  await push(4);
  expect((await getRun(db, scope, r2))?.status).toBe("cancelled");
});
