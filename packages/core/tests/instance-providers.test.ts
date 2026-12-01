// Compute providers managed at runtime (#906): the rows, their ops, the registry that routes new
// sandboxes and the reaper's per-row scope. No real provider is ever built: a fake stands in.
import { beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { FleetSandbox, Provider } from "@turntable/provider-sdk";
import { DaytonaKeyRejectedError } from "@turntable/provider-daytona";
import { InfraError, SpecError, TransientInfraError } from "@turntable/provider-sdk";
import { systemOrgId } from "../src/audit/failures";
import { createAttempt, createJob, type Db, listAudit } from "../src/db";
import {
  getSandboxProvider,
  listSandboxProviders,
  putStoredSetting,
  upsertSandboxProvider,
} from "../src/db/repos";
import * as s from "../src/db/schema";
import { eq } from "drizzle-orm";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { instanceProviderPutOp } from "../src/ops/definitions/instance-providers";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import {
  classifyProviderError,
  ProviderRegistry,
  upsertBootProvider,
  rowFleet,
  rowProviderFactory,
  testProvider,
} from "../src/scheduler/provider-registry";
import {
  createSandboxReaper,
  ATTEMPT_LABEL,
  INSTANCE_LABEL,
  PROVIDER_LABEL,
} from "../src/scheduler";
import { Scheduler } from "../src/scheduler";
import { SecretVault, VaultInputError } from "../src/secrets/vault";
import { createSettingsRuntime } from "../src/settings/resolve";
import { settingsRegistry } from "../src/settings/definitions";
import { AGENT_ROLES } from "../src/db/schema";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const rowConfigOf = (r: { config: string } | undefined): unknown => JSON.parse(r?.config ?? "{}");

let db: Db;
let a: Tenant;
let env: DispatchEnv;
let vault: SecretVault;
let secret: string;
// Built at runtime: a secret-looking literal never goes in a file.
const CRED = `cred-${randomBytes(12).toString("hex")}`;

const fake = (over: Partial<Provider> = {}): Provider =>
  ({
    info: { name: "daytona", isolation: "container", network: { egressPolicy: [] } },
    healthcheck: async () => {},
    ...over,
  }) as unknown as Provider;

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  vault = new SecretVault({ db, masterKey: randomBytes(32) });
  env = { registry, db, allowInstance: true, vault, instanceOrgCap: 4 };
  secret = (await createInstanceTokenFromCli(db, { name: "t" })).secret;
  rowProviderFactory.build = () => fake();
});

const asInstance = (name: string, input: Record<string, unknown> = {}) =>
  dispatch(env, { kind: "bearer", token: secret }, name, input);

const put = (name: string, extra: Record<string, unknown> = {}) =>
  asInstance("instance_provider_put", {
    name,
    kind: "daytona",
    credential: CRED,
    config: { target: "eu" },
    ...extra,
  });

describe("put and list", () => {
  test("adds a row, shows the credential as set and never returns, logs or stores its value", async () => {
    const r = await put("shadow");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as { provider: { auth_state: string; state: string }; created: boolean };
    expect(out).toMatchObject({ created: true, provider: { auth_state: "set", state: "active" } });
    const listed = await asInstance("instance_list_providers");
    expect(listed.ok).toBe(true);
    const everything = JSON.stringify([
      r,
      listed,
      await asInstance("instance_provider_test", { name: "shadow" }),
      await listAudit(db, { orgId: await systemOrgId(db) }),
      await listSandboxProviders(db),
      await db.run((h) => h.orm.select().from(s.vaultSecretVersions)),
    ]);
    expect(everything).not.toContain(CRED);
    expect(JSON.stringify(await listAudit(db, { orgId: await systemOrgId(db) }))).toContain(
      "instance_provider_put",
    );
    // Read back through the vault only by the registry's own accessor.
    expect(await vault.readProviderCredential(await systemOrgId(db), "shadow")).toBe(CRED);
  });

  test("refuses files, environment names, fleets, http URLs and an unknown kind in config", async () => {
    for (const config of [
      { apiKeyFile: "/etc/passwd" },
      { apiKeyEnv: "HOME" },
      { fleet: "turntable-x" },
      { baseUrl: "http://example.test" },
    ]) {
      const r = await put("bad", { config });
      expect(r.ok).toBe(false);
    }
    expect((await put("bad", { kind: "plugin-x" })).ok).toBe(false);
    expect((await asInstance("instance_provider_put", { name: "nokey", kind: "daytona" })).ok).toBe(
      false,
    );
    expect(await getSandboxProvider(db, "bad")).toBeUndefined();
  });

  test("the locked default row cannot be changed or removed", async () => {
    await upsertSandboxProvider(db, {
      name: "default",
      kind: "daytona",
      authMethod: null,
      config: {},
      credentialRef: null,
      classes: {},
      limits: {},
      availableTo: "all",
      state: "active",
      locked: true,
      createdBy: "boot",
    });
    expect((await put("default")).ok).toBe(false);
    await asInstance("instance_provider_drain", { name: "default" });
    const rm = await asInstance("instance_provider_remove", { name: "default" });
    expect(rm.ok).toBe(false);
    expect(await getSandboxProvider(db, "default")).toMatchObject({
      locked: true,
      availableTo: "all",
    });
  });
});

describe("who may call", () => {
  test("agent and org tokens, org members and no credential are refused every op", async () => {
    await put("shadow");
    const calls: [string, Record<string, unknown>][] = [
      ["instance_provider_put", { name: "x", kind: "docker" }],
      ["instance_provider_test", { name: "shadow" }],
      ["instance_provider_drain", { name: "shadow" }],
      ["instance_provider_remove", { name: "shadow" }],
    ];
    for (const role of AGENT_ROLES) {
      const tok = (await mintToken(db, { orgId: a.orgId }, role)).secret;
      for (const [op, input] of calls) {
        const r = await dispatch(env, { kind: "bearer", token: tok }, op, input);
        expect(r.ok).toBe(false);
      }
    }
    for (const [op, input] of calls) {
      expect((await dispatch(env, { kind: "principal", principal: a.admin }, op, input)).ok).toBe(
        false,
      );
    }
    expect((await getSandboxProvider(db, "shadow"))?.state).toBe("active");
    expect(await getSandboxProvider(db, "x")).toBeUndefined();
  });

  test("a web session without a passkey step-up is refused a write", async () => {
    const ctx = {
      db,
      vault,
      now: () => Date.now(),
      principal: {
        kind: "instance",
        id: "github:1",
        orgId: a.orgId,
        role: "instance_admin",
        web: {},
      },
    };
    await expect(
      instanceProviderPutOp.handler(
        ctx as never,
        {
          name: "viaweb",
          kind: "docker",
          config: {},
          limits: {},
        } as never,
      ),
    ).rejects.toThrow(/step_up_required/);
    const ok = await instanceProviderPutOp.handler(
      { ...ctx, stepUp: { action: "instance_provider_put", target: undefined } } as never,
      { name: "viaweb", kind: "docker", config: {}, limits: {} } as never,
    );
    expect((ok as { provider: { name: string } }).provider.name).toBe("viaweb");
  });
});

describe("credentials are provider-only", () => {
  test("job secret resolution and set_secret can never reach them", async () => {
    await put("shadow");
    const sys = await systemOrgId(db);
    await expect(vault.set(sys, "x", { name: "provider/shadow" }, "v")).rejects.toBeInstanceOf(
      VaultInputError,
    );
    const use = await vault.use({
      orgId: sys,
      projectId: a.projectId,
      runId: a.runId,
      jobId: a.jobId,
      attemptId: a.attemptId,
      name: "provider/shadow",
      destination: "app.daytona.io",
    } as never);
    // no_match comes from the prefix guard, before any run lookup (which would say unknown_run).
    expect(use).toEqual({ ok: false, reason: "no_match" });
    const lane = new SecretVault({ db, masterKey: randomBytes(32), lane: "release" });
    expect(
      await lane.usePublishCredential({
        orgId: sys,
        projectId: a.projectId,
        name: "provider/shadow",
        destination: "app.daytona.io",
        tag: "v1.0.0",
        requestId: "req-1",
      }),
    ).toEqual({ ok: false, reason: "no_match" });
    // The row's reference is a name, never a value, and it is not listed as an org secret.
    expect((await getSandboxProvider(db, "shadow"))?.credentialRef).toBe("provider/shadow");
    expect(await vault.list(a.orgId)).toEqual([]);
  });
});

describe("test", () => {
  test("ok, auth, network and timeout, as classes only", async () => {
    await put("shadow");
    const run = async () =>
      (await asInstance("instance_provider_test", { name: "shadow" })).ok
        ? ((await asInstance("instance_provider_test", { name: "shadow" })) as { output: unknown })
            .output
        : undefined;
    expect(await run()).toEqual({ name: "shadow", ok: true });
    rowProviderFactory.build = () =>
      fake({
        healthcheck: async () => {
          throw new SpecError(`API key ${CRED} is empty`);
        },
      });
    expect(await run()).toEqual({ name: "shadow", ok: false, error_class: "auth" });
    rowProviderFactory.build = () =>
      fake({
        healthcheck: async () => {
          throw new TransientInfraError(`reset ${CRED}`);
        },
      });
    expect(await run()).toEqual({ name: "shadow", ok: false, error_class: "network" });
    rowProviderFactory.build = () =>
      fake({
        healthcheck: async () => {
          throw new InfraError("x");
        },
      });
    expect(await run()).toEqual({ name: "shadow", ok: false, error_class: "network" });
    const slow = await testProvider(() => fake({ healthcheck: () => new Promise(() => {}) }), 20);
    expect(slow).toEqual({ ok: false, error_class: "network" });
  });
});

describe("a rejected key is auth in a minified build too", () => {
  test("the real DaytonaKeyRejectedError classifies as auth, even with a renamed constructor", async () => {
    expect(classifyProviderError(new DaytonaKeyRejectedError(401))).toBe("auth");
    // What `minify: true` does to a class: constructor.name changes, `name` stays.
    const e = new DaytonaKeyRejectedError(403);
    Object.defineProperty(e.constructor, "name", { value: "r" });
    expect(e.constructor.name).toBe("r");
    expect(classifyProviderError(e)).toBe("auth");
    await put("shadow");
    rowProviderFactory.build = () =>
      fake({
        healthcheck: async () => {
          throw new DaytonaKeyRejectedError(401);
        },
      });
    expect(await asInstance("instance_provider_test", { name: "shadow" })).toMatchObject({
      ok: true,
      output: { ok: false, error_class: "auth" },
    });
  });
});

describe("row names and the stored credential", () => {
  test("a provider kind's name and `default` are reserved as row names", async () => {
    for (const n of ["daytona", "docker", "default"]) {
      expect(await put(n)).toMatchObject({ ok: false });
    }
    expect(await listSandboxProviders(db)).toHaveLength(0);
  });

  test("moving baseUrl needs a new credential; the stored key is never sent to a new host", async () => {
    await put("shadow", { config: { baseUrl: "https://one.example.com" } });
    const moved = await asInstance("instance_provider_put", {
      name: "shadow",
      kind: "daytona",
      config: { baseUrl: "https://two.example.com" },
    });
    expect(moved).toMatchObject({ ok: false });
    expect(JSON.stringify(moved)).not.toContain(CRED);
    expect(rowConfigOf(await getSandboxProvider(db, "shadow"))).toEqual({
      baseUrl: "https://one.example.com",
    });
    expect(
      await asInstance("instance_provider_put", {
        name: "shadow",
        kind: "daytona",
        credential: `${CRED}-2`,
        config: { baseUrl: "https://two.example.com" },
      }),
    ).toMatchObject({ ok: true });
    // An edit that leaves baseUrl alone may keep the key.
    expect(
      await asInstance("instance_provider_put", {
        name: "shadow",
        kind: "daytona",
        config: { baseUrl: "https://two.example.com", target: "eu" },
      }),
    ).toMatchObject({ ok: true });
  });
});

describe("the boot provider row", () => {
  test("is the locked default, available to all; a drain survives the next boot", async () => {
    expect(await getSandboxProvider(db, "default")).toBeUndefined();
    await upsertBootProvider(db, "docker", { apiKeyFile: "/x", maxFileBytes: 5 });
    const row = (await getSandboxProvider(db, "default"))!;
    expect(row).toMatchObject({
      locked: true,
      availableTo: "all",
      state: "active",
      kind: "docker",
    });
    expect(rowConfigOf(row)).toEqual({ maxFileBytes: 5 });
    await asInstance("instance_provider_drain", { name: "default" });
    await upsertBootProvider(db, "docker", {});
    expect((await getSandboxProvider(db, "default"))!.state).toBe("draining");
  });
});

describe("drain and remove", () => {
  test("remove needs a drain and no live sandbox; a drain is reversible; the credential goes with the row", async () => {
    await put("shadow");
    expect((await asInstance("instance_provider_remove", { name: "shadow" })).ok).toBe(false);
    const d = await asInstance("instance_provider_drain", { name: "shadow" });
    expect(d).toMatchObject({ ok: true, output: { provider: { state: "draining" } } });
    // A running sandbox on the row holds the remove.
    const job = (await createJob(db, a.scope, { runId: a.runId, jobKey: "k", name: "k" }))!;
    const at = (await createAttempt(db, a.scope, { jobId: job.id, provider: "shadow" }))!;
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "running", sandboxId: "sb-1" })
      .where(eq(s.jobAttempts.id, at.id));
    const refused = await asInstance("instance_provider_remove", { name: "shadow" });
    expect(refused.ok).toBe(false);
    expect(await getSandboxProvider(db, "shadow")).toBeDefined();
    await db.orm
      .update(s.jobAttempts)
      .set({
        state: "success",
        sandboxDestroyedAt: Date.now(),
        exitCode: 0,
        finishedAt: Date.now(),
      })
      .where(eq(s.jobAttempts.id, at.id));
    const done = await asInstance("instance_provider_remove", { name: "shadow" });
    expect(done).toMatchObject({ ok: true, output: { removed: true } });
    expect(await getSandboxProvider(db, "shadow")).toBeUndefined();
    expect(await vault.hasProviderCredential(await systemOrgId(db), "shadow")).toBe(false);
    // Resume.
    await put("other");
    await asInstance("instance_provider_drain", { name: "other" });
    expect(
      await asInstance("instance_provider_drain", { name: "other", resume: true }),
    ).toMatchObject({
      ok: true,
      output: { provider: { state: "active" } },
    });
  });
});

describe("the registry routes new sandboxes", () => {
  const settings = createSettingsRuntime(settingsRegistry);
  const row = async (name: string) =>
    upsertSandboxProvider(db, {
      name,
      kind: "docker",
      authMethod: null,
      config: {},
      credentialRef: null,
      classes: {},
      limits: {},
      availableTo: name === "third" ? "all" : "none",
      state: "active",
      locked: false,
      createdBy: "t",
    });

  test("legacy kind names resolve to the default row; no restart picks up a new row; a drain fails closed", async () => {
    const def = fake();
    const second = fake();
    rowProviderFactory.build = () => second;
    await row("default");
    await row("second");
    const reg = new ProviderRegistry({ db, vault, systemOrgId: () => systemOrgId(db), settings });
    reg.registerDefault(def);
    expect(reg.get("daytona")).toBe(def);
    expect(reg.get("default")).toBe(def);
    expect(reg.get("second")).toBeUndefined();
    expect(reg.rowName("daytona")).toBe("default");
    expect(reg.rowName("second")).toBe("second");
    await reg.sync();
    expect(reg.get("second")).toBe(second);
    expect(await reg.route()).toEqual({ ok: true, name: "default" });
    await putStoredSetting(
      db,
      { kind: "instance", id: "", orgId: null },
      "default_provider",
      "second",
      "t",
      Date.now(),
    );
    expect(await reg.route()).toEqual({ ok: true, name: "second" });
    await asInstance("instance_provider_drain", { name: "second" });
    const r = await reg.route();
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain("draining");
    // A draining row still serves its running sandboxes.
    expect(reg.get("second")).toBe(second);
  });

  test("a drain or an edit of limits-free state keeps the live provider; a config change rebuilds it", async () => {
    let built = 0;
    rowProviderFactory.build = () => (built++, fake());
    await row("default");
    await row("second");
    const reg = new ProviderRegistry({ db, vault, systemOrgId: () => systemOrgId(db), settings });
    reg.registerDefault(fake());
    await reg.sync();
    const first = reg.get("second");
    expect(built).toBe(1);
    await asInstance("instance_provider_drain", { name: "second" });
    await asInstance("instance_provider_drain", { name: "second", resume: true });
    await reg.sync();
    expect(reg.get("second")).toBe(first);
    expect(built).toBe(1);
    await upsertSandboxProvider(db, {
      name: "second",
      kind: "docker",
      authMethod: null,
      config: { maxFileBytes: 9 },
      credentialRef: null,
      classes: {},
      limits: {},
      availableTo: "none",
      state: "active",
      locked: false,
      createdBy: "t",
    });
    await reg.sync();
    expect(built).toBe(2);
    expect(reg.get("second")).not.toBe(first);
  });

  test("a project's own provider wins over the instance default; empty falls back; a draining one fails closed", async () => {
    await row("default");
    await row("second");
    await row("third");
    rowProviderFactory.build = () => fake();
    const reg = new ProviderRegistry({ db, vault, systemOrgId: () => systemOrgId(db), settings });
    reg.registerDefault(fake());
    await reg.sync();
    const scope = { orgId: a.orgId, projectId: a.projectId };
    const target = { kind: "project", id: a.projectId, orgId: a.orgId } as const;
    expect(await reg.route(scope)).toEqual({ ok: true, name: "default" });
    await putStoredSetting(
      db,
      { kind: "instance", id: "", orgId: null },
      "default_provider",
      "second",
      "t",
      Date.now(),
    );
    expect(await reg.route(scope)).toEqual({ ok: true, name: "second" });
    await putStoredSetting(db, target, "project_provider", "third", "t", Date.now());
    expect(await reg.route(scope)).toEqual({ ok: true, name: "third" });
    // Another project still gets the instance default.
    expect(await reg.route({ orgId: a.orgId, projectId: "other" })).toEqual({
      ok: true,
      name: "second",
    });
    await asInstance("instance_provider_drain", { name: "third" });
    expect(JSON.stringify(await reg.route(scope))).toContain("draining");
    await putStoredSetting(db, target, "project_provider", "", "t", Date.now());
    expect(await reg.route(scope)).toEqual({ ok: true, name: "second" });
  });

  test("the scheduler creates each job's sandbox on its routed provider and fails closed on a refusal", async () => {
    await row("default");
    const seen: Record<string, string> = {};
    const sched = (
      route: (sc: {
        orgId: string;
        projectId: string;
      }) => Promise<{ ok: true; name: string } | { ok: false; reason: string }>,
    ) =>
      new Scheduler({
        db,
        providers: (n) => (n === "default" || n === "fake" ? fake() : undefined),
        route,
        kindOf: (n) => (n === "default" ? "daytona" : undefined),
        runner: async (ctx) => {
          seen[ctx.attempt.id] = ctx.attempt.provider;
          return { state: "success", reason: "ok" };
        },
        globalCap: 10,
        perOrgCap: 10,
      });
    const job = (await createJob(db, a.scope, { runId: a.runId, jobKey: "r1", name: "r1" }))!;
    const at1 = (await createAttempt(db, a.scope, { jobId: job.id, provider: "fake" }))!;
    let routedFor: { orgId: string; projectId: string } | undefined;
    const s1 = sched(async (sc) => {
      routedFor = sc;
      return { ok: true, name: "default" };
    });
    await s1.tick();
    await s1.idle();
    expect(seen[at1.id]).toBe("default");
    expect(routedFor).toMatchObject({ orgId: a.orgId, projectId: a.projectId });
    expect(
      (
        await db.run((h) => h.orm.select().from(s.jobAttempts).where(eq(s.jobAttempts.id, at1.id)))
      )[0]!.provider,
    ).toBe("default");
    // The row's kind is snapshotted on the attempt when it starts (priced by it later).
    expect(
      (
        await db.run((h) => h.orm.select().from(s.jobAttempts).where(eq(s.jobAttempts.id, at1.id)))
      )[0]!.providerKind,
    ).toBe("daytona");
    const job2 = (await createJob(db, a.scope, { runId: a.runId, jobKey: "r2", name: "r2" }))!;
    const at2 = (await createAttempt(db, a.scope, { jobId: job2.id, provider: "fake" }))!;
    const s2 = sched(async () => ({ ok: false, reason: "provider x is draining" }));
    await s2.tick();
    await s2.idle();
    expect(seen[at2.id]).toBeUndefined();
    const done = (
      await db.run((h) => h.orm.select().from(s.jobAttempts).where(eq(s.jobAttempts.id, at2.id)))
    )[0]!;
    expect(done.state).toBe("infra_error");
    expect(done.errorClass).toContain("draining");
  });
});

describe("the reaper scopes to each row", () => {
  test("two fake providers: each row's reaper deletes only sandboxes of its own row and fleet", async () => {
    const NOW = 1_800_000_000_000;
    const boxes: Record<string, Map<string, FleetSandbox>> = { one: new Map(), two: new Map() };
    const deleted: string[] = [];
    const mk = (row: string): Provider =>
      ({
        listFleet: async () => [...boxes[row]!.values()],
        reap: async (id: string) => {
          boxes[row]!.delete(id);
          deleted.push(`${row}:${id}`);
          return "deleted";
        },
      }) as unknown as Provider;
    const add = (row: string, id: string, onRow?: string) =>
      boxes[row]!.set(id, {
        id,
        name: id,
        labels: {
          [rowFleet(row)]: "1",
          [INSTANCE_LABEL]: "me",
          [ATTEMPT_LABEL]: "missing",
          ...(onRow ? { [PROVIDER_LABEL]: onRow } : {}),
        },
        createdAt: NOW - 5 * 3_600_000,
        state: "error",
        stateSince: NOW - 5 * 3_600_000,
      } as FleetSandbox);
    add("one", "a1", "one");
    add("two", "b1", "two");
    add("one", "stray", "two"); // labelled for another row: not row one's to touch
    const reaper = createSandboxReaper({
      db,
      providers: (n) => mk(n),
      providerNames: async () => ["one", "two"],
      mode: "on",
      instanceId: "me",
      now: () => NOW,
      intervalMs: 1,
    });
    await reaper.tick();
    expect(deleted.toSorted()).toEqual(["one:a1", "two:b1"]);
    expect(boxes.one!.has("stray")).toBe(true);
    expect(rowFleet("one")).not.toBe(rowFleet("two"));
  });
});
