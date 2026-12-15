// `release_approval_level` (#1070): the instance administrator can let a project's release runs go
// end to end with no human stop. Setting rules, tag ingest, run_dispatch, the signing environment
// hold, agent dispatch, untrusted holds (unchanged) and the doctor warning.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  bindRepo,
  createOrg,
  createProject,
  ensureLocalTenant,
  listAudit,
  listJobs,
  listRuns,
  openDatabase,
  type Db,
  type Scope,
} from "../src/db";
import { and, eq } from "drizzle-orm";
import * as s from "../src/db/schema";
import { listEvents } from "../src/db/repos/events";
import { setProjectSigning } from "../src/db/repos/artifacts";
import { setEnvPolicy } from "../src/db/repos/approvals";
import { upsertGate } from "../src/db/repos/gates";
import { createPolledRun } from "../src/db/repos/poll";
import { claimNextAttempt } from "../src/db";
import { putStoredSetting } from "../src/db/repos/settings";
import { systemOrgId } from "../src/audit/failures";
import { runDoctor } from "../src/doctor/checks";
import { realInputs } from "../src/doctor/real";
import { type DispatchEnv, dispatch, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { listReleaseAutoProjects } from "../src/ops/setting-guard";
import { newTagCaches } from "../src/poll/ingest";
import { autoReleaseFor, gitBlobSha } from "../src/poll/auto-release";
import { GithubClient, Poller, pollConfigSchema, pollRepo } from "../src/poll";
import { loadSettingsRuntime } from "../src/settings/boot";
import { releaseApprovalLevelSetting, settingsRegistry } from "../src/settings/definitions";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";
import { makeGithub, SHA } from "./github-stub";

const KEY = "release_approval_level";
const rt = () => loadSettingsRuntime({ registry: settingsRegistry, env: {} });

describe("the setting", () => {
  let db: Db;
  let a: Tenant;
  let instance: string;
  beforeEach(async () => {
    ({ db, a } = await seedWorld());
    instance = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
  });
  const asInstance = (input: Record<string, unknown>, viaMcp = false) =>
    dispatch(
      {
        registry,
        db,
        settings: rt(),
        allowInstance: true,
        ...(viaMcp ? { viaMcp } : {}),
      } as DispatchEnv,
      { kind: "bearer", token: instance },
      "instance_set_setting",
      { key: KEY, target_org: "org-a", target_project: a.projectSlug, ...input },
    );
  const asOwner = (value: string) =>
    dispatch(
      { registry, db, settings: rt() },
      { kind: "principal", principal: { kind: "member", id: "o", orgId: a.orgId, role: "owner" } },
      "set_setting",
      { key: KEY, project: a.projectSlug, value },
    );
  const effective = async () =>
    (await Promise.resolve(import("../src/ops/setting-guard"))).effectiveReleaseApprovalLevel(
      rt(),
      db,
      a.scope.orgId,
      a.scope.projectId,
    );

  test("the definition: human by default, instance admin only, never MCP, no env var", () => {
    expect(releaseApprovalLevelSetting).toMatchObject({
      scope: "project",
      default: "human",
      role: "owner",
      instanceAdminOnly: true,
      strictness: ["auto", "human"],
      mcpEditable: false,
      toml: "release_approval_level",
    });
    expect(releaseApprovalLevelSetting.env ?? []).toEqual([]);
    expect(releaseApprovalLevelSetting.trust).toBeUndefined();
    expect(releaseApprovalLevelSetting.warning).toBeTruthy();
    expect(releaseApprovalLevelSetting.loosens!("human", "auto").length).toBe(1);
    expect(releaseApprovalLevelSetting.loosens!("auto", "human")).toEqual([]);
  });

  test("the instance administrator loosens it with a reason, audited in the system and org chains", async () => {
    const noReason = await asInstance({ value: "auto" });
    expect(noReason.ok).toBe(false);
    expect(noReason.ok ? "" : noReason.error.message).toContain("reason");
    expect(await effective()).toBe("human");

    const r = await asInstance({ value: "auto", reason: "release today" });
    expect(r.ok).toBe(true);
    expect(await effective()).toBe("auto");
    const org = await listAudit(db, { orgId: a.scope.orgId });
    const changed = org.find((x) => x.op === "setting_changed")!;
    expect(JSON.parse(changed.input)).toMatchObject({ key: KEY, from: "human", to: "auto" });
    const by = org.find((x) => x.op === `${KEY}.loosened_by_instance`)!;
    expect(JSON.parse(by.input)).toMatchObject({
      from: "human",
      to: "auto",
      reason: "release today",
    });
    const system = await listAudit(db, { orgId: (await systemOrgId(db))! });
    expect(JSON.parse(system.find((x) => x.op === "setting_changed")!.input)).toMatchObject({
      key: KEY,
      from: "human",
      to: "auto",
    });
  });

  test("an org owner may tighten it but never loosen it; a token and MCP cannot loosen it", async () => {
    expect((await asOwner("auto")).ok).toBe(false);
    expect(await effective()).toBe("human");
    expect((await asInstance({ value: "auto", reason: "r" })).ok).toBe(true);
    expect((await asOwner("human")).ok).toBe(true);
    expect(await effective()).toBe("human");
    // Back to human: a token and an MCP call may not loosen it.
    const { secret } = await mintToken(db, a.scope, "release_operator", { kind: "person" });
    const tok = await dispatch(
      { registry, db, settings: rt() },
      { kind: "bearer", token: secret },
      "set_setting",
      { key: KEY, project: a.projectSlug, value: "auto" },
    );
    expect(tok.ok).toBe(false);
    const mcp = await dispatch(
      { registry, db, settings: rt(), viaMcp: true } as DispatchEnv,
      { kind: "bearer", token: secret },
      "set_setting",
      { key: KEY, project: a.projectSlug, value: "auto" },
    );
    expect(mcp.ok).toBe(false);
    expect(await effective()).toBe("human");
  });

  test("doctor release_auto_approve_main names the project, and is silent otherwise", async () => {
    const check = async () => {
      const { inputs } = realInputs({
        env: {},
        dataDir: "/nonexistent",
        hosted: false,
        releaseAutoProjects: () => listReleaseAutoProjects(rt(), db),
      });
      const r = await runDoctor({ ...inputs, db: undefined, openError: "missing" });
      return r.checks.find((c) => c.id === "release_auto_approve_main");
    };
    expect(await check()).toBeUndefined();
    await putStoredSetting(
      db,
      { kind: "project", id: a.scope.projectId, orgId: a.scope.orgId },
      KEY,
      "auto",
      "t",
      1,
    );
    const w = (await check())!;
    expect(w.status).toBe("warn");
    expect(w.summary).toContain(`org-a/${a.projectSlug}`);
  });
});

// ---- ingest, dispatch and the environment hold --------------------------------------------------

const WORKFLOW = `name: Release
on:
  push:
    tags: ['v*']
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  ship:
    runs-on: ubuntu-latest
    environment: release
    steps:
      - run: echo ship
`;

let db: Db;
let scope: Required<Scope>;
let now = 1_800_000_000_000;

const setLevel = (v: string) =>
  putStoredSetting(
    db,
    { kind: "project", id: scope.projectId, orgId: scope.orgId },
    KEY,
    v,
    "t",
    1,
  );
const states = async (runId: string) =>
  Object.fromEntries((await listJobs(db, scope, runId)).map((j) => [j.jobKey, j.state]));
const approvalRows = () =>
  db.run(async (h) => ({
    records: (await h.orm.select().from(s.approvalRecords)).length,
  }));

describe("tag ingest", () => {
  beforeEach(async () => {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
    now = 1_800_000_000_000;
  });

  function world(protect: boolean) {
    const gh = makeGithub();
    gh.state.files.set("*", WORKFLOW);
    gh.state.history = [{ sha: SHA("a"), parents: [] }];
    gh.state.tags.set("v1.0.0", { sha: SHA("a") });
    if (protect)
      gh.state.rulesets = [
        {
          id: 1,
          include: ["refs/tags/v*"],
          bypass: [{ actor_type: "RepositoryRole", actor_id: 5 }],
        },
      ];
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          tagRefs: ["refs/tags/v*"],
          maxRunsPerHour: 1000,
          maxWaitingRuns: 500,
        },
      ],
    }).repos[0]!;
    return {
      gh,
      cfg,
      github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
      tagCaches: newTagCaches(),
    };
  }
  const poll = async (w: ReturnType<typeof world>) => {
    const deps = {
      db,
      github: w.github,
      provider: "docker",
      now: () => now,
      tagCaches: w.tagCaches,
    };
    // a baseline poll with no tags first (#1047): a tag first seen later is a new release tag.
    // With `protect`, the poll also sees the ruleset, so the tag is an established protected one.
    const held = new Map(w.gh.state.tags);
    w.gh.state.tags.clear();
    await pollRepo(deps, w.cfg);
    now += 1_000;
    for (const [k, v] of held) w.gh.state.tags.set(k, v);
    await pollRepo(deps, w.cfg);
  };
  const trustOf = async (id: string): Promise<string> =>
    (await db.orm.select({ t: s.runs.trust }).from(s.runs).where(eq(s.runs.id, id)))[0]!.t ?? "{}";
  const tagRun = async () =>
    (await listRuns(db, scope, { limit: 100 })).find((r) => r.ref === "refs/tags/v1.0.0")!;

  test("human: an unprotected tag run is created awaiting_approval, with no auto audit", async () => {
    const w = world(false);
    await poll(w);
    const run = await tagRun();
    expect(run.status).toBe("awaiting_approval");
    expect((await listAudit(db, scope)).map((x) => x.op)).not.toContain("release.auto_released");
    const tagRow = (await listAudit(db, scope)).find((x) => x.op === "poll_tag_run")!;
    expect(tagRow.outcome).toBe("held");
    expect(JSON.parse(tagRow.input).held).toBe(true);
    expect(JSON.parse(await trustOf(run.id)).reasons.join("\n")).toContain(
      "held for approval by a release operator",
    );
  });

  test("auto: an unprotected tag run is created queued, with the audit row and event", async () => {
    await setLevel("auto");
    const w = world(false);
    await poll(w);
    const run = await tagRun();
    expect(run.status).toBe("queued");
    const tagRow = (await listAudit(db, scope)).find((x) => x.op === "poll_tag_run")!;
    expect(tagRow.outcome).toBe("release");
    expect(JSON.parse(tagRow.input).held).toBe(false);
    const reasons = JSON.parse(await trustOf(run.id)).reasons.join("\n");
    expect(reasons).toContain("not held, the project's release_approval_level is auto");
    expect(reasons).not.toContain("held for approval by a release operator");
    expect(Object.values(await states(run.id))).not.toContain("awaiting_approval");
    const row = (await listAudit(db, scope)).find((x) => x.op === "release.auto_released")!;
    expect(JSON.parse(row.input)).toMatchObject({
      run: run.id,
      sha: SHA("a"),
      ref: "refs/tags/v1.0.0",
      workflow: ".github/workflows/ci.yml",
      workflow_blob_sha: gitBlobSha(WORKFLOW),
    });
    const ev = (
      await listEvents(db, scope, { after: 0, limit: 10, types: ["release.auto_released"] })
    )[0]!;
    expect(ev.runId).toBe(run.id);
  });

  test("human: the signing environment job is held for an environment approval", async () => {
    const w = world(true);
    await poll(w);
    const run = await tagRun();
    expect(run.status).not.toBe("awaiting_approval");
    expect((await states(run.id)).ship).toBe("awaiting_approval");
    expect((await states(run.id)).build).toBe("queued");
  });

  test("auto: the signing environment job is not held, audited, and no approval is created", async () => {
    await setLevel("auto");
    const before = await approvalRows();
    const w = world(true);
    await poll(w);
    const run = await tagRun();
    expect(await states(run.id)).toEqual({ build: "queued", ship: "queued" });
    const row = (await listAudit(db, scope)).find((x) => x.op === "environment.auto_released")!;
    expect(JSON.parse(row.input)).toMatchObject({
      run: run.id,
      job: "ship",
      environment: "release",
      workflow_blob_sha: gitBlobSha(WORKFLOW),
    });
    expect(
      (await listEvents(db, scope, { after: 0, limit: 10, types: ["environment.auto_released"] }))
        .length,
    ).toBe(1);
    expect(await approvalRows()).toEqual(before);
    // the tag was already unheld: no release.auto_released row for a hold that never existed
    expect((await listAudit(db, scope)).map((x) => x.op)).not.toContain("release.auto_released");
  });
});

describe("untrusted holds are unchanged", () => {
  beforeEach(async () => {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
  });

  test("autoReleaseFor never applies to an untrusted or trusted PR run", async () => {
    await setLevel("auto");
    for (const klass of ["untrusted_pr", "trusted_pr", "protected"] as const)
      expect(await autoReleaseFor(db, scope, klass, true, WORKFLOW)).toBeUndefined();
    expect((await autoReleaseFor(db, scope, "release", true, WORKFLOW))?.runWaived).toBe(true);
  });

  test("a retargeted signing environment is never waived", async () => {
    await setLevel("auto");
    await setProjectSigning(db, scope, { environment: "production" });
    expect(await autoReleaseFor(db, scope, "release", true, WORKFLOW)).toBeUndefined();
  });

  test("a held run keeps every job awaiting_approval even when auto is on", async () => {
    await setLevel("auto");
    const res = await createPolledRun(db, scope, {
      repo: "acme/web",
      provider: "docker",
      hold: true,
      autoRelease: { signingEnvironment: "release", runWaived: false, workflowBlobSha: "x" },
      jobs: [
        {
          key: "ship",
          name: "ship",
          needs: [],
          planned: { key: "ship", name: "ship", needs: [], environment: "release" },
        },
      ],
      run: {
        workflowPath: "w.yml",
        event: "pull_request",
        ref: "refs/pull/1/merge",
        sha: SHA("a"),
      },
    });
    expect(res!.run.status).toBe("awaiting_approval");
    expect((await states(res!.run.id)).ship).toBe("awaiting_approval");
  });
});

describe("every protected environment of a release run (#1076)", () => {
  beforeEach(async () => {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
    await setEnvPolicy(db, scope.orgId, {
      environment: "installers",
      required: 1,
      allowAuthorApproval: false,
      by: "t",
      now: 1,
    });
  });

  const ENVS = ["release", "production", "installers"] as const;
  const plan = (envs: readonly string[]) =>
    envs.map((environment) => ({
      key: environment,
      name: environment,
      needs: [],
      planned: { key: environment, name: environment, needs: [], environment },
    }));
  const create = (envs: readonly string[], o: { event: string; ref: string; auto: boolean }) =>
    createPolledRun(db, scope, {
      repo: "acme/web",
      provider: "docker",
      ...(o.auto
        ? { autoRelease: { signingEnvironment: "release", runWaived: false, workflowBlobSha: "x" } }
        : {}),
      jobs: plan(envs),
      run: { workflowPath: "w.yml", event: o.event, ref: o.ref, sha: SHA("a") },
    });
  const release = { event: "push", ref: "refs/tags/v1.0.0" };

  test("auto: no job in any protected environment is held, one audit row and event each", async () => {
    await setLevel("auto");
    const klass = await autoReleaseFor(db, scope, "release", false, WORKFLOW);
    expect(klass).toBeDefined();
    const res = await createPolledRun(db, scope, {
      repo: "acme/web",
      provider: "docker",
      autoRelease: klass!,
      jobs: plan(ENVS),
      run: { workflowPath: "w.yml", ...release, sha: SHA("a") },
    });
    expect(await states(res!.run.id)).toEqual({
      release: "queued",
      production: "queued",
      installers: "queued",
    });
    const rows = (await listAudit(db, scope)).filter((x) => x.op === "environment.auto_released");
    expect(rows.map((r) => JSON.parse(r.input).environment).toSorted()).toEqual([
      "installers",
      "production",
      "release",
    ]);
    for (const r of rows) expect(JSON.parse(r.input).job).toBe(JSON.parse(r.input).environment);
    const events = await listEvents(db, scope, {
      after: 0,
      limit: 10,
      types: ["environment.auto_released"],
    });
    expect(events.length).toBe(3);
  });

  test("human: the same jobs are all held", async () => {
    await setLevel("human");
    expect(await autoReleaseFor(db, scope, "release", false, WORKFLOW)).toBeUndefined();
    const res = await create(ENVS, { ...release, auto: false });
    expect(await states(res!.run.id)).toEqual({
      release: "awaiting_approval",
      production: "awaiting_approval",
      installers: "awaiting_approval",
    });
    expect((await listAudit(db, scope)).map((x) => x.op)).not.toContain(
      "environment.auto_released",
    );
  });

  test("auto: a non-release run (push to main) with a production job is still held", async () => {
    await setLevel("auto");
    expect(await autoReleaseFor(db, scope, "protected", false, WORKFLOW)).toBeUndefined();
    const res = await create(["production"], {
      event: "push",
      ref: "refs/heads/main",
      auto: false,
    });
    expect((await states(res!.run.id)).production).toBe("awaiting_approval");
    expect((await listAudit(db, scope)).map((x) => x.op)).not.toContain(
      "environment.auto_released",
    );
  });

  test("auto: a named approval gate in a release run is unchanged", async () => {
    await setLevel("auto");
    await upsertGate(db, scope, {
      name: "docs-gate",
      onUnapproved: "wait",
      minRole: "owner",
      by: "t",
    });
    const res = await create(["docs-gate", "production"], { ...release, auto: true });
    expect(await states(res!.run.id)).toEqual({
      "docs-gate": "awaiting_approval",
      production: "queued",
    });
    const rows = (await listAudit(db, scope)).filter((x) => x.op === "environment.auto_released");
    expect(rows.map((r) => JSON.parse(r.input).environment)).toEqual(["production"]);
  });
});

describe("run_dispatch", () => {
  beforeEach(() => {
    db = openDatabase(":memory:");
  });

  async function world() {
    const o = await createOrg(db, { slug: "acme", name: "acme" });
    const p = await createProject(db, { orgId: o.id }, { slug: "app", name: "App" });
    scope = { orgId: o.id, projectId: p.id } as Required<Scope>;
    const gh = makeGithub("acme/web", ".github/workflows/release.yml");
    gh.state.files.set("*", WORKFLOW);
    gh.state.history = [{ sha: SHA("a"), parents: [] }];
    gh.state.branches.set("feature", SHA("d"));
    gh.state.tags.set("v1.0.0", { sha: SHA("b") });
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          org: "acme",
          project: "app",
          workflow: ".github/workflows/release.yml",
          defaultBranch: "main",
          tagRefs: ["refs/tags/v*"],
        },
      ],
    });
    await bindRepo(db, scope, { forge: "github", owner: "acme", repo: "web" });
    const poller = new Poller({ db, config: cfg, fetch: gh.fetch, now: () => now });
    const env = {
      registry,
      db,
      now: () => now,
      runDispatcher: (
        sc: Required<Scope>,
        r: string | undefined,
        q: Parameters<typeof poller.dispatch>[2],
      ) => poller.dispatch(sc, r, q),
    } as DispatchEnv;
    const go = async (kind: "agent" | "person", ref: string) => {
      const t = (await mintToken(db, scope, "release_operator", { kind })).secret;
      return dispatch(env, { kind: "bearer", token: t }, "run_dispatch", {
        project: "app",
        workflow: ".github/workflows/release.yml",
        ref,
        inputs: {},
      });
    };
    const policy = (v: string) =>
      putStoredSetting(
        db,
        { kind: "project", id: scope.projectId, orgId: scope.orgId },
        "run_dispatch_agents",
        v,
        "t",
        1,
      );
    return { go, policy };
  }
  const outOf = (r: Awaited<ReturnType<typeof dispatch>>) => {
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.output as { run_id: string; state: string; trust_class: string };
  };

  test("human: a person's release dispatch is held; an agent is refused", async () => {
    const w = await world();
    const person = outOf(await w.go("person", "v1.0.0"));
    expect(person).toMatchObject({ trust_class: "release", state: "awaiting_approval" });
    const agent = await w.go("agent", "v1.0.0");
    expect(agent.ok).toBe(false);
    expect(agent.ok ? "" : agent.error.message).toContain("run_dispatch_agents");
  });

  test("auto: a release dispatch is created queued with the audit row and event", async () => {
    const w = await world();
    await setLevel("auto");
    const out = outOf(await w.go("person", "v1.0.0"));
    expect(out).toMatchObject({ trust_class: "release", state: "queued" });
    const row = (await listAudit(db, scope)).find((x) => x.op === "release.auto_released")!;
    expect(JSON.parse(row.input)).toMatchObject({
      run: out.run_id,
      ref: "refs/tags/v1.0.0",
      workflow: ".github/workflows/release.yml",
      workflow_blob_sha: gitBlobSha(WORKFLOW),
    });
    expect(
      (await listEvents(db, scope, { after: 0, limit: 10, types: ["release.auto_released"] }))
        .length,
    ).toBe(1);
  });

  test("auto: an agent may dispatch a release run, unless run_dispatch_agents is none; a branch stays refused", async () => {
    const w = await world();
    await setLevel("auto");
    expect(outOf(await w.go("agent", "v1.0.0"))).toMatchObject({
      trust_class: "release",
      state: "queued",
    });
    // a protected (default branch) run is still refused to an agent under unprivileged
    const main = await w.go("agent", "main");
    expect(main.ok).toBe(false);
    await w.policy("none");
    const none = await w.go("agent", "v1.0.0");
    expect(none.ok).toBe(false);
    expect(none.ok ? "" : none.error.message).toContain("may not dispatch runs");
  });
});

describe("an auto-released run supersedes an older environment-held run of its ref (#1088)", () => {
  const REF = "refs/tags/v1.0.0";
  const AUTO = { signingEnvironment: "release", runWaived: true, workflowBlobSha: "x" };
  beforeEach(async () => {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
    await setEnvPolicy(db, scope.orgId, {
      environment: "installers",
      required: 1,
      allowAuthorApproval: false,
      by: "t",
      now: 1,
    });
    await upsertGate(db, scope, {
      name: "migration",
      onUnapproved: "wait",
      minRole: "admin",
      by: "t",
    });
  });

  const job = (key: string, environment?: string, needs: string[] = []) => ({
    key,
    name: key,
    needs,
    planned: { key, name: key, needs, ...(environment ? { environment } : {}) },
  });
  const make = (
    sha: string,
    o: {
      jobs?: ReturnType<typeof job>[];
      ref?: string;
      workflow?: string;
      auto?: boolean;
      hold?: boolean;
    } = {},
  ) =>
    createPolledRun(db, scope, {
      repo: "acme/web",
      provider: "docker",
      jobs: o.jobs ?? [job("ship", "installers")],
      ...(o.auto ? { autoRelease: AUTO } : {}),
      ...(o.hold ? { hold: true } : {}),
      run: {
        workflowPath: o.workflow ?? "w.yml",
        event: "push",
        ref: o.ref ?? REF,
        sha,
        concurrencyGroup: "release",
      },
    }).then((r) => r!);
  const claim = () =>
    claimNextAttempt(db, {
      owner: "w1",
      now: Date.now(),
      leaseMs: 60_000,
      globalCap: 9,
      perOrgCap: 9,
    });
  const status = async (id: string) =>
    (await listRuns(db, scope, { limit: 100 })).find((r) => r.id === id)!;

  test("supersedes an environment-held run: cancelled, one audit row, claimable at once", async () => {
    const old = await make(SHA("a"));
    expect(["queued", "awaiting_approval"]).toContain((await status(old.run.id)).status);
    const neu = await make(SHA("b"), {
      auto: true,
      jobs: [job("build"), job("ship", "installers")],
    });
    expect(neu.superseded.runIds).toEqual([old.run.id]);
    expect((await status(old.run.id)).status).toBe("cancelled");
    const attempts = await db.orm.select().from(s.jobAttempts);
    expect(attempts.filter((a) => a.state === "cancelled").map((a) => a.errorClass)).toEqual([
      `superseded: auto-released release run ${neu.run.id} for the same ref`,
    ]);
    const rows = (await listAudit(db, scope)).filter((x) => x.op === "release.superseded_held");
    expect(rows.length).toBe(1);
    expect(JSON.parse(rows[0]!.input)).toMatchObject({
      old_run: old.run.id,
      new_run: neu.run.id,
      ref: REF,
      workflow: "w.yml",
    });
    const claimed = await claim();
    expect(claimed?.job.runId).toBe(neu.run.id);
  });

  const cases: [string, Parameters<typeof make>[1]][] = [
    ["a gate hold", { jobs: [job("g", "migration")] }],
    ["an untrusted hold", { hold: true }],
    ["a different ref", { ref: "refs/tags/v2.0.0" }],
    ["a different workflow", { workflow: "other.yml" }],
  ];
  for (const [name, opts] of cases) {
    test(`not superseded: ${name}`, async () => {
      const old = await make(SHA("a"), opts);
      const neu = await make(SHA("b"), { auto: true });
      expect(neu.superseded.runIds).toEqual([]);
      expect((await status(old.run.id)).status).not.toBe("cancelled");
      expect((await listAudit(db, scope)).map((x) => x.op)).not.toContain(
        "release.superseded_held",
      );
    });
  }

  test("not superseded: a job running or leased", async () => {
    const old = await make(SHA("a"), { jobs: [job("build"), job("ship", "installers")] });
    const c = await claim();
    expect(c?.job.runId).toBe(old.run.id);
    const neu = await make(SHA("b"), { auto: true });
    expect(neu.superseded.runIds).toEqual([]);
    expect((await status(old.run.id)).status).not.toBe("cancelled");
  });

  test("not superseded: a new run at level human, and a mere queued older run keeps pending rules", async () => {
    const old = await make(SHA("a"));
    const human = await make(SHA("b"));
    expect(human.superseded.runIds).toEqual([]);
    expect(["queued", "awaiting_approval"]).toContain((await status(old.run.id)).status);
    const q = await make(SHA("c"), { auto: true, jobs: [job("build")], ref: "refs/tags/v3.0.0" });
    const q2 = await make(SHA("d"), { auto: true, jobs: [job("build")], ref: "refs/tags/v3.0.0" });
    expect(q2.superseded.runIds).toEqual([]);
    expect((await status(q.run.id)).status).toBe("queued");
  });

  test("A held on an environment, B a newer queued auto run: C cancels both and is claimable", async () => {
    const a = await make(SHA("a"));
    // B predates the rule: no supersede ran when it was created.
    const b = await make(SHA("b"), { jobs: [job("build")] });
    expect((await status(b.run.id)).status).toBe("queued");
    const c = await make(SHA("c"), { auto: true, jobs: [job("build"), job("ship", "installers")] });
    expect(c.superseded.runIds.sort()).toEqual([a.run.id, b.run.id].sort());
    expect((await status(a.run.id)).status).toBe("cancelled");
    expect((await status(b.run.id)).status).toBe("cancelled");
    expect((await claim())?.job.runId).toBe(c.run.id);
  });

  test("a held run with a queued dependent (needs on the env job) is superseded", async () => {
    const dep = job("after", undefined, ["ship"]);
    const old = await make(SHA("a"), { jobs: [job("ship", "installers"), dep] });
    const neu = await make(SHA("b"), { auto: true, jobs: [job("build")] });
    expect(neu.superseded.runIds).toEqual([old.run.id]);
    expect((await status(old.run.id)).status).toBe("cancelled");
  });

  test("a queued run of another ref in the group is not cancelled", async () => {
    const other = await make(SHA("x"), { ref: "refs/tags/v9.0.0", jobs: [job("build")] });
    const old = await make(SHA("a"));
    const neu = await make(SHA("b"), { auto: true, jobs: [job("build")] });
    expect(neu.superseded.runIds).toEqual([old.run.id]);
    expect((await status(other.run.id)).status).toBe("queued");
  });

  test("a queued run of another workflow on the same ref is not cancelled", async () => {
    const other = await make(SHA("x"), { workflow: "other.yml", jobs: [job("build")] });
    const old = await make(SHA("a"));
    const neu = await make(SHA("b"), { auto: true, jobs: [job("build")] });
    expect(neu.superseded.runIds).toEqual([old.run.id]);
    expect((await status(other.run.id)).status).toBe("queued");
  });

  test("a held run whose status aggregates to running (a finished job beside the hold) is superseded", async () => {
    const old = await make(SHA("a"), {
      jobs: [job("build"), job("ship", "installers"), job("after", undefined, ["ship"])],
    });
    await db.orm
      .update(s.jobs)
      .set({ state: "success" })
      .where(and(eq(s.jobs.runId, old.run.id), eq(s.jobs.jobKey, "build")));
    await db.orm.update(s.runs).set({ status: "running" }).where(eq(s.runs.id, old.run.id));
    const neu = await make(SHA("b"), { auto: true, jobs: [job("build")] });
    expect(neu.superseded.runIds).toEqual([old.run.id]);
    expect((await status(old.run.id)).status).toBe("cancelled");
  });
});
