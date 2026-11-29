// `instance_list_providers` (#866): the configured providers as plain facts, instance admin only,
// and never a credential.
import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Db } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { AGENT_ROLES } from "../src/db/schema";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { createProvider } from "../src/scheduler/providers";
import {
  ProviderHealthLog,
  providerFacts,
  type ProviderFacts,
} from "../src/scheduler/provider-inventory";
import { parseSandboxSizes } from "../src/scheduler/sandbox-size";
import { createSettingsRuntime } from "../src/settings/resolve";
import { settingsRegistry } from "../src/settings/definitions";
import { mintToken, seedWorld } from "./ops-helpers";

// Built at runtime: a fake key that must never show up anywhere in a response.
const FAKE_KEY = ["dtn", "fake", "key", "0123456789abcdef"].join("_");

let db: Db;
let secret: string;

function facts(over: Partial<Parameters<typeof providerFacts>[0]> = {}): ProviderFacts[] {
  const config = { snapshot: "base-snap", apiKeyEnv: "TT_TEST_KEY" };
  return [
    providerFacts({
      provider: createProvider("daytona", config),
      config,
      configSource: "env",
      sizes: parseSandboxSizes(
        JSON.stringify({
          classes: { large: { cpus: 4, providers: { daytona: { snapshot: "snap-large" } } } },
        }),
        "test",
      ),
      env: { TT_TEST_KEY: FAKE_KEY },
      health: { state: "error", at: 1_700_000_000_000, error_class: "InfraError" },
      live: 3,
      ...over,
    }),
  ];
}

function envWith(inventory: () => Promise<ProviderFacts[]>): DispatchEnv {
  return {
    registry,
    db,
    allowInstance: true,
    settings: createSettingsRuntime(settingsRegistry),
    providerInventory: inventory,
  };
}

const asAdmin = (e: DispatchEnv) =>
  dispatch(e, { kind: "bearer", token: secret }, "instance_list_providers", {});

beforeEach(async () => {
  ({ db } = await seedWorld());
  secret = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
});

describe("instance_list_providers", () => {
  test("a daytona config: kind, isolation, classes, source, lock, limits, credentials, live count, health", async () => {
    const r = await asAdmin(envWith(async () => facts()));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = (r.output as { providers: Record<string, unknown>[] }).providers;
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({
      kind: "daytona",
      name: "daytona",
      config_source: "env",
      locked: true,
      credentials_required: true,
      credentials: "set",
      live_sandboxes: 3,
      health: { state: "error", error_class: "InfraError" },
    });
    expect(typeof p[0]!.isolation).toBe("string");
    expect(p[0]!.classes).toEqual([{ class: "large", snapshot: "snap-large", image: null }]);
    const limits = p[0]!.limits as { name: string; setting_key: string; locked: boolean }[];
    expect(limits.map((l) => [l.name, l.setting_key, l.locked])).toEqual([
      ["max_live", "provider_daytona_max_live", false],
      ["cpu_limit", "provider_daytona_cpu_limit", false],
    ]);
  });

  test("a missing key reads missing; no size map gives one default class", async () => {
    const r = await asAdmin(envWith(async () => facts({ env: {}, sizes: undefined })));
    if (!r.ok) throw new Error("refused");
    const p = (r.output as { providers: Record<string, unknown>[] }).providers[0]!;
    expect(p.credentials).toBe("missing");
    expect(p.classes).toEqual([{ class: "default", snapshot: "base-snap", image: null }]);
  });

  test("a key file: set when non-empty, missing when absent or empty", () => {
    const file = join(tmpdir(), `tt-key-${Date.now()}`);
    writeFileSync(file, FAKE_KEY);
    const mk = (apiKeyFile: string) =>
      facts({ config: { apiKeyFile }, provider: createProvider("daytona", { apiKeyFile }) })[0]!;
    expect(mk(file).credentials).toBe("set");
    writeFileSync(file, "");
    expect(mk(file).credentials).toBe("missing");
    expect(mk(`${file}-nope`).credentials).toBe("missing");
  });

  test("a docker config: no credential needed, no limits, file source is not locked", async () => {
    const config = {};
    const f = providerFacts({
      provider: createProvider("docker", config),
      config,
      configSource: "file",
      sizes: undefined,
      env: {},
      health: { state: "unknown" },
      live: null,
    });
    const r = await asAdmin(envWith(async () => [f]));
    if (!r.ok) throw new Error("refused");
    const p = (r.output as { providers: Record<string, unknown>[] }).providers[0]!;
    expect(p).toMatchObject({
      kind: "docker",
      locked: false,
      config_source: "file",
      credentials_required: false,
      live_sandboxes: null,
      limits: [],
      health: { state: "unknown" },
    });
  });

  test("no provider in this process: an empty list", async () => {
    const r = await asAdmin({ ...envWith(async () => []), providerInventory: undefined });
    expect(r.ok && (r.output as { providers: unknown[] }).providers).toEqual([]);
  });

  test("no credential material in the response body", async () => {
    const r = await asAdmin(envWith(async () => facts()));
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY.slice(0, 8));
  });

  test("an org token of every role is refused", async () => {
    const { db: d2, a } = await seedWorld();
    for (const role of AGENT_ROLES) {
      const t = await mintToken(d2, a, role);
      const r = await dispatch(
        { ...envWith(async () => facts()), db: d2 },
        { kind: "bearer", token: t.secret },
        "instance_list_providers",
        {},
      );
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("forbidden");
    }
  });

  test("it is not an MCP tool", () => {
    expect(registry.ops.find((o) => o.name === "instance_list_providers")?.mcp).toBe(false);
  });

  test("health log keeps the error class, never the message", () => {
    const h = new ProviderHealthLog(() => 5);
    h.fail(new Error(`boom ${FAKE_KEY}`));
    expect(JSON.stringify(h.get())).not.toContain(FAKE_KEY);
    h.ok();
    expect(h.get()).toEqual({ state: "ok", at: 5 });
  });
});
