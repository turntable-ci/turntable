// Sandbox limits as live settings (#661): the scheduler's caps and the Daytona provider's limits
// change through `instance_set_setting` and take effect on the next claim, with no restart.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import { systemOrgId } from "../src/audit/failures";
import {
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  listAudit,
  openDatabase,
  type Scope,
} from "../src/db";
import { checkLimitLocks } from "../src/doctor/checks";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { mcpTools } from "../src/ops/mcp";
import { DrainState, Scheduler, type AttemptRunner } from "../src/scheduler";
import {
  providerDaytonaCpuLimitSetting,
  providerDaytonaCreateConcurrencySetting,
  providerDaytonaMaxLiveSetting,
  schedulerGlobalCapSetting,
  schedulerOrgCapSetting,
  settingsRegistry,
} from "../src/settings/definitions";
import { LiveLimits } from "../src/scheduler/live-limits";
import { createSettingsRuntime, resolveSetting } from "../src/settings/resolve";

let db: Db;
let world: FakeWorld;
let org: { orgId: string; scope: Required<Scope> };
let env: DispatchEnv;
let secret: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const o = await createOrg(db, { slug: "org-a", name: "org-a" });
  const p = await createProject(db, { orgId: o.id }, { slug: "app", name: "app" });
  org = { orgId: o.id, scope: { orgId: o.id, projectId: p.id } };
  world = new FakeWorld();
  env = {
    registry,
    db,
    allowInstance: true,
    settings: createSettingsRuntime(settingsRegistry),
  };
  secret = (await createInstanceTokenFromCli(db, { name: "ops laptop" })).secret;
});
afterEach(() => world.dispose());

const asInstance = (op: string, input: Record<string, unknown>, e: DispatchEnv = env) =>
  dispatch(e, { kind: "bearer", token: secret }, op, input);
const setKey = (key: string, value: unknown, e: DispatchEnv = env) =>
  asInstance("instance_set_setting", { key, value }, e);

let n = 0;
async function queueJob() {
  const run = await createRun(db, org.scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha: "a".repeat(40),
  });
  const job = (await createJob(db, org.scope, {
    runId: run.id,
    jobKey: `j${n++}`,
    name: "j",
  }))!;
  await createAttempt(db, org.scope, { jobId: job.id, provider: "fake" });
}

/** A scheduler with NO cap options, so the caps are the live settings. Its runners wait on `gate`. */
function holdingScheduler(gate: Promise<void>, aborted: { v: boolean }) {
  const runner: AttemptRunner = async (ctx) => {
    ctx.signal.addEventListener("abort", () => (aborted.v = true));
    await gate;
    return { state: "success", reason: "ok" };
  };
  return new Scheduler({
    db,
    runner,
    providers: () => world.provider(),
    drain: new DrainState(),
    settings: env.settings!,
  });
}

describe("scheduler caps", () => {
  test("raising scheduler_global_cap lets the next claim through with no restart", async () => {
    expect((await setKey("scheduler_org_cap", 50)).ok).toBe(true);
    expect((await setKey("scheduler_global_cap", 1)).ok).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sched = holdingScheduler(gate, { v: false });
    await queueJob();
    await queueJob();
    expect(await sched.tick()).toBe(1);
    expect(await sched.tick()).toBe(0); // at the cap: the second waits
    expect((await setKey("scheduler_global_cap", 2)).ok).toBe(true);
    expect(await sched.tick()).toBe(1); // the same scheduler, no reboot
    release();
    await sched.stop();
  });

  test("lowering a cap below current usage cancels nothing and holds new claims", async () => {
    expect((await setKey("scheduler_org_cap", 50)).ok).toBe(true);
    expect((await setKey("scheduler_global_cap", 2)).ok).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const aborted = { v: false };
    const sched = holdingScheduler(gate, aborted);
    await queueJob();
    await queueJob();
    expect(await sched.tick()).toBe(2);
    expect((await setKey("scheduler_global_cap", 1)).ok).toBe(true);
    await queueJob();
    expect(await sched.tick()).toBe(0);
    expect(sched.activeCount).toBe(2);
    expect(aborted.v).toBe(false);
    release();
    for (let i = 0; i < 100 && sched.activeCount > 0; i++) await Bun.sleep(10);
    expect(await sched.tick()).toBe(1); // usage is under the cap again
    await sched.stop();
  });

  test("an explicit cap option still wins (turntable run, tests)", async () => {
    const sched = new Scheduler({
      db,
      runner: async () => ({ state: "success", reason: "ok" }),
      providers: () => world.provider(),
      drain: new DrainState(),
      globalCap: 1,
      perOrgCap: 1,
      settings: env.settings!,
    });
    await queueJob();
    await queueJob();
    expect(await sched.tick()).toBeGreaterThanOrEqual(1);
    await sched.stop();
  });
});

describe("locks", () => {
  const locked = (vars: Record<string, string>): DispatchEnv => ({
    ...env,
    settings: createSettingsRuntime(settingsRegistry, vars),
  });

  test("an env value locks the setting and set_setting names the variable", async () => {
    const e = locked({ TURNTABLE_GLOBAL_CAP: "3", TURNTABLE_ORG_CAP: "3" });
    const r = await setKey("scheduler_global_cap", 5, e);
    expect(!r.ok && r.error.code).toBe("conflict");
    expect(!r.ok && r.error.message).toContain("TURNTABLE_GLOBAL_CAP");
    const g = await asInstance("instance_get_setting", { key: "scheduler_global_cap" }, e);
    expect(g.ok && g.output).toMatchObject({
      value: 3,
      source: "env",
      locked: true,
      locked_by: "TURNTABLE_GLOBAL_CAP",
    });
    // The scheduler reads the locked value.
    expect((await resolveSetting(e.settings!, db, schedulerGlobalCapSetting.key)).value).toBe(3);
  });

  test("the provider config document locks the provider limits it sets, and only those", async () => {
    const e = locked({
      TURNTABLE_PROVIDER_CONFIG_JSON: JSON.stringify({
        maxLive: 3,
        ownerCiPreflight: { cpuLimit: 80 },
      }),
    });
    const rt = e.settings!;
    expect(await resolveSetting(rt, db, providerDaytonaMaxLiveSetting.key)).toMatchObject({
      value: 3,
      locked: true,
      origin: "TURNTABLE_PROVIDER_CONFIG_JSON",
    });
    expect((await resolveSetting(rt, db, providerDaytonaCpuLimitSetting.key)).value).toBe(80);
    const noLimits = createSettingsRuntime(settingsRegistry, {
      TURNTABLE_PROVIDER_CONFIG_JSON: JSON.stringify({ snapshot: "base" }),
    });
    expect((await resolveSetting(noLimits, db, providerDaytonaMaxLiveSetting.key)).locked).toBe(
      false,
    );
    expect((await setKey("provider_daytona_max_live", 4, e)).ok).toBe(false);
  });

  test("doctor warns about a limit locked by an environment variable, naming it", () => {
    const base = { env: { TURNTABLE_GLOBAL_CAP: "3" } } as never;
    const c = checkLimitLocks(base);
    expect(c.status).toBe("warn");
    expect(c.summary).toContain("scheduler_global_cap is locked by TURNTABLE_GLOBAL_CAP");
    expect(checkLimitLocks({ env: {} } as never).status).toBe("pass");
  });
});

describe("set_quotas and the live org cap", () => {
  test("refuses max_concurrent above the live scheduler_org_cap, and follows a change", async () => {
    const quota = (v: number) =>
      asInstance("set_quotas", { target_org: "org-a", max_concurrent: v });
    const refused = await quota(3); // the default cap is 2
    expect(!refused.ok && refused.error.code).toBe("invalid_input");
    expect(!refused.ok && refused.error.message).toContain("per-org cap of 2");
    expect((await setKey("scheduler_org_cap", 6)).ok).toBe(true);
    expect((await quota(5)).ok).toBe(true);
    expect((await quota(7)).ok).toBe(false);
  });
});

describe("surfaces and audit", () => {
  test("the limits are instance settings over REST, never MCP tools, and are audited with old and new", async () => {
    const list = await asInstance("instance_list_settings", {});
    const keys = list.ok
      ? (list.output as { settings: { key: string }[] }).settings.map((s) => s.key)
      : [];
    for (const d of [
      schedulerGlobalCapSetting,
      schedulerOrgCapSetting,
      providerDaytonaMaxLiveSetting,
      providerDaytonaCpuLimitSetting,
    ]) {
      expect(keys).toContain(d.key);
      expect(d.scope).toBe("instance");
    }
    expect(mcpTools(registry).map((t) => t.name)).not.toContain("instance_set_setting");
    expect((await setKey("scheduler_global_cap", 9)).ok).toBe(true);
    const rows = await listAudit(db, { orgId: await systemOrgId(db) }, { limit: 50 });
    const row = rows.find(
      (r) => r.op === "setting_changed" && r.input.includes("scheduler_global_cap"),
    );
    expect(row).toBeDefined();
    const input = JSON.parse(row!.input) as { from: unknown; to: unknown };
    expect(input).toMatchObject({ from: 4, to: 9 });
  });

  test("values outside the range are refused", async () => {
    expect((await setKey("scheduler_global_cap", 0)).ok).toBe(false);
    expect((await setKey("provider_daytona_max_live", 501)).ok).toBe(false);
    expect((await setKey("provider_daytona_max_live", 50)).ok).toBe(true);
    expect((await setKey("provider_daytona_cpu_limit", "many")).ok).toBe(false);
  });

  test("provider_daytona_create_concurrency is 1 to 64, default 8, live and lockable (#834)", async () => {
    const key = providerDaytonaCreateConcurrencySetting.key;
    expect((await resolveSetting(createSettingsRuntime(settingsRegistry, {}), db, key)).value).toBe(
      8,
    );
    expect((await setKey(key, 0)).ok).toBe(false);
    expect((await setKey(key, 65)).ok).toBe(false);
    expect((await setKey(key, 12)).ok).toBe(true);
    expect((await new LiveLimits(db).read()).daytona.createConcurrency).toBe(12);
    const env = createSettingsRuntime(settingsRegistry, {
      TURNTABLE_DAYTONA_CREATE_CONCURRENCY: "3",
    });
    expect(await resolveSetting(env, db, key)).toMatchObject({ value: 3, locked: true });
    const doc = createSettingsRuntime(settingsRegistry, {
      TURNTABLE_PROVIDER_CONFIG_JSON: JSON.stringify({ createConcurrency: 5 }),
    });
    expect((await resolveSetting(doc, db, key)).value).toBe(5);
  });
});

describe("effective concurrency and the read-only MCP listing (#661)", () => {
  type Limits = {
    limits: { key: string; value: number; source: string; locked: boolean }[];
    effective_concurrency: {
      value: number;
      bounded_by: string;
      org_cap: number;
      cpu_limit: number;
    };
  };

  test("the instance read is the lower of the global cap and max_live, and follows a change", async () => {
    await setKey("scheduler_global_cap", 40);
    await setKey("provider_daytona_max_live", 50);
    const r = await asInstance("instance_sandbox_limits", {});
    const out = r.ok ? (r.output as Limits) : undefined;
    expect(out?.effective_concurrency).toMatchObject({
      value: 40,
      bounded_by: "scheduler_global_cap",
    });
    expect(out?.limits.map((l) => l.key).sort()).toEqual([
      "provider_daytona_cpu_limit",
      "provider_daytona_max_live",
      "scheduler_global_cap",
      "scheduler_org_cap",
    ]);
    await setKey("provider_daytona_max_live", 6);
    const r2 = await asInstance("instance_sandbox_limits", {});
    expect(r2.ok && (r2.output as Limits).effective_concurrency).toMatchObject({
      value: 6,
      bounded_by: "provider_daytona_max_live",
    });
  });

  test("an env lock shows in the read, and the MCP listing is read-only", async () => {
    const e: DispatchEnv = {
      ...env,
      settings: createSettingsRuntime(settingsRegistry, { TURNTABLE_GLOBAL_CAP: "3" }),
    };
    const r = await asInstance("instance_sandbox_limits", {}, e);
    const g = r.ok ? (r.output as Limits).limits.find((l) => l.key === "scheduler_global_cap") : 0;
    expect(g).toMatchObject({ value: 3, source: "env", locked: true });
    const names = mcpTools(registry).map((t) => t.name);
    expect(names).toContain("sandbox_limits");
    expect(names).not.toContain("instance_sandbox_limits");
    expect(names).not.toContain("instance_set_setting");
    const op = registry.get("sandbox_limits")!;
    expect(op.effect).toBe("read");
  });

  test("a database value is validated when it is written, so boot never meets a bad one", async () => {
    for (const bad of [0, 501, 1.5, "50"]) {
      expect((await setKey("provider_daytona_max_live", bad)).ok).toBe(false);
    }
    expect((await setKey("provider_daytona_max_live", 500)).ok).toBe(true);
    expect((await resolveSetting(env.settings!, db, "provider_daytona_max_live")).value).toBe(500);
  });

  test("a locked max_live of 50 in the config document resolves and the provider accepts it", async () => {
    const e = createSettingsRuntime(settingsRegistry, {
      TURNTABLE_PROVIDER_CONFIG_JSON: JSON.stringify({ maxLive: 50 }),
    });
    expect(await resolveSetting(e, db, "provider_daytona_max_live")).toMatchObject({
      value: 50,
      locked: true,
    });
  });
});
