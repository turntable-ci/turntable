// An org's own compute providers (#907): the org ops, who may call them, what an org can see,
// routing per project and org, the isolation and egress floors, and the tenant wall. No real
// provider is built: a fake stands in.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Provider } from "@turntable/provider-sdk";
import { DaytonaKeyRejectedError } from "@turntable/provider-daytona";
import { systemOrgId } from "../src/audit/failures";
import { createAttempt, createJob, type Db, listAudit } from "../src/db";
import {
  deleteSandboxProvider,
  getSandboxProvider,
  putStoredSetting,
  setSandboxProviderState,
  upsertSandboxProvider,
} from "../src/db/repos";
import { eq } from "drizzle-orm";
import * as s from "../src/db/schema";
import { type Credential, dispatch, type DispatchEnv, registry } from "../src/ops";
import { ProviderRegistry, rowProviderFactory } from "../src/scheduler/provider-registry";
import { SecretVault } from "../src/secrets/vault";
import { createSettingsRuntime } from "../src/settings/resolve";
import { settingsRegistry } from "../src/settings/definitions";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let b: Tenant;
let env: DispatchEnv;
let vault: SecretVault;
// Built at runtime: a secret-looking literal never goes in a file.
const CRED = `cred-${randomBytes(12).toString("hex")}`;

const fake = (isolation: string = "container", egress: string[] = ["none"]): Provider =>
  ({
    info: { name: "daytona", os: ["linux"], isolation, network: { egressPolicy: egress } },
    healthcheck: async () => {},
  }) as unknown as Provider;

const realBuild = rowProviderFactory.build;
afterEach(() => {
  rowProviderFactory.build = realBuild;
});

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  vault = new SecretVault({ db, masterKey: randomBytes(32) });
  env = { registry, db, vault };
  rowProviderFactory.build = () => fake();
});

const as = (t: Tenant, op: string, input: Record<string, unknown> = {}) =>
  dispatch(env, { kind: "principal", principal: t.admin }, op, input);
const put = (t: Tenant, name: string, extra: Record<string, unknown> = {}) =>
  as(t, "provider_put", { name, kind: "daytona", credential: CRED, ...extra });
const instanceRow = (name: string, availableTo: string, state: "active" | "draining" = "active") =>
  upsertSandboxProvider(db, {
    name,
    kind: "daytona",
    authMethod: null,
    config: {},
    credentialRef: null,
    classes: {},
    limits: {},
    availableTo,
    state,
    locked: false,
    createdBy: "t",
  });
const registryOf = () => {
  const reg = new ProviderRegistry({
    db,
    vault,
    systemOrgId: () => systemOrgId(db),
    settings: createSettingsRuntime(settingsRegistry),
  });
  reg.registerDefault(fake());
  return reg;
};
const setOrg = (t: Tenant, key: string, value: unknown) =>
  putStoredSetting(db, { kind: "org", id: t.orgId, orgId: t.orgId }, key, value, "t", Date.now());
const setProject = (t: Tenant, key: string, value: string) =>
  putStoredSetting(
    db,
    { kind: "project", id: t.projectId, orgId: t.orgId },
    key,
    value,
    "t",
    Date.now(),
  );
const scopeOf = (t: Tenant) => ({ orgId: t.orgId, projectId: t.projectId });

describe("provider_put, provider_test, provider_disable, provider_remove", () => {
  test("an org admin connects its own provider; the credential is sealed in the org's scope and never shown", async () => {
    const r = await put(a, "mine", { config: { target: "eu" } });
    expect(r).toMatchObject({
      ok: true,
      output: { created: true, provider: { name: "mine", scope: "org", auth_state: "set" } },
    });
    expect(JSON.stringify(r)).not.toContain(CRED);
    expect(await vault.hasProviderCredential(a.orgId, "mine")).toBe(true);
    expect(await vault.hasProviderCredential(b.orgId, "mine")).toBe(false);
    expect(await vault.readProviderCredential(a.orgId, "mine")).toBe(CRED);
    // The org's secrets page never lists it.
    expect((await vault.list(a.orgId)).map((s) => s.name)).toEqual([]);
    const audit = JSON.stringify(await listAudit(db, { orgId: a.orgId }));
    expect(audit).toContain("provider_put");
    expect(audit).not.toContain(CRED);
  });

  test("an agent token and a session with no step-up are refused", async () => {
    const t = await mintToken(db, a.scope, "operator");
    const viaToken = await dispatch(env, { kind: "bearer", token: t.secret }, "provider_put", {
      name: "mine",
      kind: "daytona",
      credential: CRED,
    });
    expect(viaToken.ok).toBe(false);
    const session: Credential = {
      kind: "principal",
      principal: { kind: "session", id: "s", orgId: a.orgId, role: "owner", sessionHash: "h" },
    };
    for (const [op, input] of [
      ["provider_put", { name: "mine", kind: "daytona", credential: CRED }],
      ["provider_test", { name: "mine" }],
      ["provider_disable", { name: "mine" }],
      ["provider_remove", { name: "mine" }],
    ] as const) {
      const r = await dispatch(env, session, op, input);
      expect(r.ok ? "" : r.error.code).toBe("forbidden");
    }
    expect(await getSandboxProvider(db, "mine", a.orgId)).toBeUndefined();
  });

  test("a docker provider, a baseUrl, a reserved or an instance name are refused", async () => {
    await instanceRow("shared", "all");
    for (const extra of [
      { kind: "docker" },
      { config: { baseUrl: "https://example.test" } },
      { name: "default" },
      { name: "daytona" },
      { name: "shared" },
    ]) {
      expect((await put(a, "x1", extra)).ok).toBe(false);
    }
    expect((await as(a, "provider_put", { name: "nokey", kind: "daytona" })).ok).toBe(false);
  });

  test("test reports ok or an error class only", async () => {
    await put(a, "mine");
    expect(await as(a, "provider_test", { name: "mine" })).toMatchObject({
      ok: true,
      output: { ok: true },
    });
    rowProviderFactory.build = () =>
      ({
        ...fake(),
        healthcheck: async () => {
          throw new DaytonaKeyRejectedError(401);
        },
      }) as unknown as Provider;
    const r = await as(a, "provider_test", { name: "mine" });
    expect(r).toMatchObject({ ok: true, output: { ok: false, error_class: "auth" } });
    expect(JSON.stringify(r)).not.toContain(CRED);
    // Another org's provider is not found.
    expect((await as(b, "provider_test", { name: "mine" })).ok).toBe(false);
  });

  test("remove needs a stop and no live sandbox, and takes the credential with it", async () => {
    await put(a, "mine");
    expect((await as(a, "provider_remove", { name: "mine" })).ok).toBe(false);
    expect(await as(a, "provider_disable", { name: "mine" })).toMatchObject({
      ok: true,
      output: { scope: "org", disabled: true },
    });
    expect((await getSandboxProvider(db, "mine", a.orgId))!.state).toBe("draining");
    const job = (await createJob(db, a.scope, { runId: a.runId, jobKey: "k", name: "k" }))!;
    const at = (await createAttempt(db, a.scope, {
      jobId: job.id,
      provider: `org.${a.orgId}.mine`,
    }))!;
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "running", sandboxId: "sb-1" })
      .where(eq(s.jobAttempts.id, at.id));
    expect((await as(a, "provider_remove", { name: "mine" })).ok).toBe(false);
  });

  test("remove deletes a stopped provider with nothing live", async () => {
    await put(a, "mine");
    await as(a, "provider_disable", { name: "mine" });
    expect(await as(a, "provider_remove", { name: "mine" })).toMatchObject({
      ok: true,
      output: { removed: true },
    });
    expect(await getSandboxProvider(db, "mine", a.orgId)).toBeUndefined();
    expect(await vault.hasProviderCredential(a.orgId, "mine")).toBe(false);
  });
});

describe("providers_list and the tenant wall", () => {
  test("an org sees the instance rows available to it and its own, never another org's", async () => {
    await instanceRow("open", "all");
    await instanceRow("closed", "none");
    await instanceRow("only-a", JSON.stringify([a.slug]));
    await put(a, "mine");
    await put(b, "theirs");
    const la = await as(a, "providers_list");
    expect(la.ok).toBe(true);
    const outA = (la as { output: { instance: { name: string }[]; own: { name: string }[] } })
      .output;
    expect(outA.instance.map((r) => r.name).sort()).toEqual(["only-a", "open"]);
    expect(outA.own.map((r) => r.name)).toEqual(["mine"]);
    const lb = (await as(b, "providers_list")) as unknown as typeof la & {
      output: { instance: { name: string }[]; own: { name: string }[] };
    };
    expect(lb.output.instance.map((r) => r.name)).toEqual(["open"]);
    expect(lb.output.own.map((r) => r.name)).toEqual(["theirs"]);
    expect(JSON.stringify(la)).not.toContain("theirs");
    expect(JSON.stringify(la)).not.toContain(CRED);
  });

  test("two orgs may each use one name; neither can change or remove the other's", async () => {
    await put(a, "same");
    await put(b, "same");
    expect(await as(a, "provider_disable", { name: "same" })).toMatchObject({ ok: true });
    expect((await getSandboxProvider(db, "same", a.orgId))!.state).toBe("draining");
    expect((await getSandboxProvider(db, "same", b.orgId))!.state).toBe("active");
  });

  test("opting out of an instance row, and back in", async () => {
    await instanceRow("open", "all");
    await instanceRow("closed", "none");
    expect(await as(a, "provider_disable", { name: "open" })).toMatchObject({
      ok: true,
      output: { scope: "instance", disabled: true },
    });
    const l = (await as(a, "providers_list")) as unknown as {
      output: { instance: { name: string; opted_out: boolean }[]; own: unknown[] };
    };
    expect(l.output.instance).toMatchObject([{ name: "open", opted_out: true }]);
    expect(l.output.own).toEqual([]);
    // The other org is untouched, and a row not offered to the org is not found.
    expect(await as(b, "providers_list")).toMatchObject({
      output: { instance: [{ name: "open", opted_out: false }] },
    });
    expect((await as(a, "provider_disable", { name: "closed" })).ok).toBe(false);
    await as(a, "provider_disable", { name: "open", disabled: false });
    expect(await getSandboxProvider(db, "open", a.orgId)).toBeUndefined();
  });
});

describe("review findings", () => {
  test("an opt-out of the inherited instance default stops routing to it", async () => {
    await instanceRow("default", "all");
    const reg = registryOf();
    await reg.sync();
    expect(await reg.route(scopeOf(a))).toEqual({ ok: true, name: "default" });
    await as(a, "provider_disable", { name: "default" });
    const r = await reg.route(scopeOf(a));
    expect(r.ok).toBe(false);
    expect(await reg.route(scopeOf(b))).toEqual({ ok: true, name: "default" });
  });

  test("an opt-out left by a removed instance row can be cleared", async () => {
    await instanceRow("open", "all");
    await as(a, "provider_disable", { name: "open" });
    await deleteSandboxProvider(db, "open");
    expect(await as(a, "provider_disable", { name: "open", disabled: false })).toMatchObject({
      ok: true,
    });
    expect(await getSandboxProvider(db, "open", a.orgId)).toBeUndefined();
  });

  test("the egress floor still holds under an isolation override", async () => {
    await instanceRow("default", "all");
    const reg = new ProviderRegistry({
      db,
      vault,
      systemOrgId: () => systemOrgId(db),
      settings: createSettingsRuntime(settingsRegistry),
    });
    reg.registerDefault(fake("container", ["none"]));
    reg.allowWeakerIsolation();
    const job = {
      job: { jobKey: "k", approvalKind: null },
      run: {
        trust: JSON.stringify({ class: "protected" }),
        plan: JSON.stringify({ egress: "allowlist" }),
      },
    } as never;
    const r = await reg.route(scopeOf(a), job);
    expect(r.ok ? "" : r.reason).toContain("egress");
  });
});

describe("routing", () => {
  beforeEach(async () => {
    await instanceRow("default", "all");
  });

  test("project choice, then org default, then the instance default", async () => {
    await instanceRow("open", "all");
    await put(a, "mine");
    await put(a, "other");
    const reg = registryOf();
    await reg.sync();
    expect(await reg.route(scopeOf(a))).toEqual({ ok: true, name: "default" });
    await setOrg(a, "org_provider", "open");
    expect(await reg.route(scopeOf(a))).toEqual({ ok: true, name: "open" });
    await setProject(a, "project_provider", "mine");
    expect(await reg.route(scopeOf(a))).toEqual({ ok: true, name: `org.${a.orgId}.mine` });
    await setProject(a, "project_provider", "");
    await setOrg(a, "org_provider", "other");
    expect(await reg.route(scopeOf(a))).toEqual({ ok: true, name: `org.${a.orgId}.other` });
    // Org B is unaffected.
    expect(await reg.route(scopeOf(b))).toEqual({ ok: true, name: "default" });
  });

  test("a job in org A never runs on org B's provider row", async () => {
    await put(b, "theirs");
    const reg = registryOf();
    await reg.sync();
    await setProject(a, "project_provider", "theirs");
    const r = await reg.route(scopeOf(a));
    expect(r.ok).toBe(false);
    await setOrg(a, "org_provider", "theirs");
    await setProject(a, "project_provider", "");
    expect((await reg.route(scopeOf(a))).ok).toBe(false);
    // B itself does reach it.
    await setProject(b, "project_provider", "theirs");
    expect(await reg.route(scopeOf(b))).toEqual({ ok: true, name: `org.${b.orgId}.theirs` });
  });

  test("an opted-out, unavailable, draining or missing choice fails closed with a reason", async () => {
    await instanceRow("open", "all");
    await instanceRow("closed", "none");
    await put(a, "mine");
    const reg = registryOf();
    await reg.sync();
    await as(a, "provider_disable", { name: "open" });
    for (const [name, word] of [
      ["open", "not available"],
      ["closed", "not available"],
      ["ghost", "not available"],
    ] as const) {
      await setProject(a, "project_provider", name);
      const r = await reg.route(scopeOf(a));
      expect(r.ok ? "" : r.reason).toContain(word);
    }
    await as(a, "provider_disable", { name: "mine" });
    await setProject(a, "project_provider", "mine");
    const r = await reg.route(scopeOf(a));
    expect(r.ok ? "" : r.reason).toContain("draining");
    await setSandboxProviderState(db, "mine", "active", Date.now(), a.orgId);
    expect((await reg.route(scopeOf(a))).ok).toBe(true);
  });

  test("a project owner may pick only providers the org can use", async () => {
    await instanceRow("open", "all");
    await instanceRow("closed", "none");
    await put(b, "theirs");
    for (const [value, ok] of [
      ["open", true],
      ["closed", false],
      ["theirs", false],
      ["", true],
    ] as const) {
      const r = await as(a, "set_setting", {
        key: "project_provider",
        value,
        project: a.projectSlug,
      });
      expect(r.ok).toBe(ok);
    }
    await put(a, "mine");
    expect((await as(a, "set_setting", { key: "org_provider", value: "mine" })).ok).toBe(true);
    expect((await as(a, "set_setting", { key: "org_provider", value: "theirs" })).ok).toBe(false);
  });

  test("the isolation floor is a hard filter, per trust class", async () => {
    await put(a, "mine");
    const mk = (isolation: string, hosted = false) => {
      const reg = new ProviderRegistry({
        db,
        vault,
        systemOrgId: () => systemOrgId(db),
        settings: createSettingsRuntime(settingsRegistry),
        hosted,
        build: () => fake(isolation),
      });
      reg.registerDefault(fake());
      return reg;
    };
    await setProject(a, "project_provider", "mine");
    const run = (cls: string) =>
      ({
        job: { jobKey: "k", approvalKind: null },
        run: { trust: JSON.stringify({ class: cls }), plan: null },
      }) as never;
    // Trusted: a container provider is enough.
    expect((await mk("container").route(scopeOf(a), run("protected"))).ok).toBe(true);
    // Untrusted: gVisor or stronger.
    const weak = await mk("container").route(scopeOf(a), run("untrusted_pr"));
    expect(weak.ok ? "" : weak.reason).toContain("isolation");
    expect((await mk("gvisor").route(scopeOf(a), run("untrusted_pr"))).ok).toBe(true);
    // Hosted: microVM for every run.
    const hostedWeak = await mk("gvisor", true).route(scopeOf(a), run("protected"));
    expect(hostedWeak.ok ? "" : hostedWeak.reason).toContain("microvm");
    expect((await mk("microvm", true).route(scopeOf(a), run("protected"))).ok).toBe(true);
  });

  test("the egress floor: a provider that cannot enforce the run's egress is never used", async () => {
    await put(a, "mine");
    await setProject(a, "project_provider", "mine");
    const mk = (egress: string[]) => {
      const reg = new ProviderRegistry({
        db,
        vault,
        systemOrgId: () => systemOrgId(db),
        settings: createSettingsRuntime(settingsRegistry),
        build: () => fake("container", egress),
      });
      reg.registerDefault(fake());
      return reg;
    };
    const run = (egress: string) =>
      ({
        job: { jobKey: "k", approvalKind: null },
        run: {
          trust: JSON.stringify({ class: "protected" }),
          plan: JSON.stringify({ egress }),
        },
      }) as never;
    const no = await mk(["none"]).route(scopeOf(a), run("allowlist"));
    expect(no.ok ? "" : no.reason).toContain("egress");
    // #704: a provider's own allowlist claim is not used; allowlist needs confinement to the proxy.
    const native = await mk(["none", "allowlist"]).route(scopeOf(a), run("allowlist"));
    expect(native.ok ? "" : native.reason).toContain("egress");
    expect(
      (await mk(["none", "deny-all-except-proxy"]).route(scopeOf(a), run("allowlist"))).ok,
    ).toBe(true);
    const none = await mk(["open"]).route(scopeOf(a), run("none"));
    expect(none.ok ? "" : none.reason).toContain("egress");
  });
});

describe("security delta review fixes", () => {
  test("max_live and config.maxLive above the server ceiling are refused when written", async () => {
    const over = await put(a, "big", { limits: { max_live: 501 } });
    expect(over.ok).toBe(false);
    const cfg = await put(a, "big", { config: { maxLive: 600 } });
    expect(cfg).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(over).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect((await put(a, "fine", { limits: { max_live: 500 }, config: { maxLive: 500 } })).ok).toBe(
      true,
    );
  });

  test("a provider that reports no info is refused for a job, not routed", async () => {
    await put(a, "mine");
    await setProject(a, "project_provider", "mine");
    const reg = new ProviderRegistry({
      db,
      vault,
      systemOrgId: () => systemOrgId(db),
      settings: createSettingsRuntime(settingsRegistry),
      build: () => ({ ...fake(), info: undefined }) as unknown as Provider,
    });
    reg.registerDefault(fake());
    await reg.sync();
    const job = {
      job: { jobKey: "k", approvalKind: null },
      run: {
        trust: JSON.stringify({ class: "untrusted_pr" }),
        plan: JSON.stringify({ egress: "allowlist" }),
      },
    } as never;
    const r = await reg.route(scopeOf(a), job);
    expect(r.ok).toBe(false);
  });

  test("provider_test builds the provider as hosted when the server runs with --hosted", async () => {
    await put(a, "mine");
    const seen: unknown[] = [];
    rowProviderFactory.build = ((...args: unknown[]) => {
      seen.push(args[5]);
      return fake();
    }) as never;
    await dispatch(
      { ...env, hosted: true },
      { kind: "principal", principal: a.admin },
      "provider_test",
      { name: "mine" },
    );
    expect(seen[0]).toMatchObject({ hosted: true });
  });
});

describe("placement routing (#744)", () => {
  const job = (cls: string, plan: string | null = null) =>
    ({
      job: { id: "j1", jobKey: "k", approvalKind: null },
      run: { id: "r1", trust: JSON.stringify({ class: cls }), plan },
    }) as never;
  const withBuild = (byKey: Record<string, Provider>) => {
    const reg = new ProviderRegistry({
      db,
      vault,
      systemOrgId: () => systemOrgId(db),
      settings: createSettingsRuntime(settingsRegistry),
      build: (row) => byKey[row.name] ?? fake(),
    });
    reg.registerDefault(fake("container", ["none"]));
    return reg;
  };
  const placements = async () =>
    (await listAudit(db, { orgId: a.orgId })).filter((e) => e.op === "placement.choose");

  beforeEach(async () => {
    await instanceRow("default", "all");
    await instanceRow("strong", "all");
  });

  test("off by default: the instance default is used and nothing is recorded", async () => {
    const reg = withBuild({ strong: fake("microvm", ["none"]) });
    expect(await reg.route(scopeOf(a), job("protected"))).toEqual({ ok: true, name: "default" });
    expect(await placements()).toHaveLength(0);
  });

  test("on: a provider below the isolation floor is never chosen, and the record says why", async () => {
    await setOrg(a, "placement_enabled", true);
    const reg = withBuild({ strong: fake("gvisor", ["none"]) });
    // Untrusted needs gVisor: `default` (container) is filtered, `strong` is chosen.
    expect(await reg.route(scopeOf(a), job("untrusted_pr"))).toEqual({ ok: true, name: "strong" });
    const rec = JSON.stringify(await placements());
    expect(rec).toContain("isolation");
    expect(rec).toContain("strong");
  });

  test("on: a tie keeps the instance default, not the alphabetically first row", async () => {
    await instanceRow("aaa", "all");
    await setOrg(a, "placement_enabled", true);
    const reg = withBuild({ aaa: fake("microvm", ["none"]), strong: fake("microvm", ["none"]) });
    expect(await reg.route(scopeOf(a), job("protected"))).toEqual({ ok: true, name: "default" });
    expect(JSON.stringify(await placements())).toContain("instance default was kept");
  });

  test("on: a provider that cannot enforce the egress policy is never chosen", async () => {
    await setOrg(a, "placement_enabled", true);
    const reg = withBuild({ strong: fake("gvisor", ["none"]) });
    const r = await reg.route(
      scopeOf(a),
      job("protected", JSON.stringify({ egress: "allowlist" })),
    );
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toContain("placement");
    expect(JSON.stringify(await placements())).toContain("egress");
  });

  test("on: with no provider fit the job fails closed, never on a weaker one", async () => {
    await setOrg(a, "placement_enabled", true);
    const reg = withBuild({ strong: fake("container", ["none"]) });
    const r = await reg.route(scopeOf(a), job("untrusted_pr"));
    expect(r.ok).toBe(false);
    // Even an audited isolation override does not lower the placement floor.
    reg.allowWeakerIsolation();
    expect((await reg.route(scopeOf(a), job("untrusted_pr"))).ok).toBe(false);
  });

  test("an explicit org choice is not placed", async () => {
    await setOrg(a, "placement_enabled", true);
    await setOrg(a, "org_provider", "strong");
    const reg = withBuild({ strong: fake("container", ["none"]) });
    expect(await reg.route(scopeOf(a), job("protected"))).toEqual({ ok: true, name: "strong" });
    expect(await placements()).toHaveLength(0);
  });
});
