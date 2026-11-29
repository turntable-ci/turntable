import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOCK_KEY, startMock } from "@turntable/provider-daytona/testing";
import { egressForRun } from "../src/scheduler/egress";
import { createProvider } from "../src/scheduler/providers";

let mock: ReturnType<typeof startMock>;
let dir: string;
beforeEach(() => {
  mock = startMock();
  // The mock Daytona listens on loopback: allow exactly that host for the outbound client.
  process.env.TURNTABLE_NET_ALLOW_HOSTS = "127.0.0.1";
  dir = mkdtempSync(join(tmpdir(), "ls-prov-"));
});
afterEach(async () => {
  await mock.stop();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.LS_TEST_DAYTONA_KEY;
  delete process.env.TURNTABLE_NET_ALLOW_HOSTS;
});

test("daytona is selectable and its options are validated strictly", () => {
  expect(createProvider("daytona", { apiKeyEnv: "X" }).info.name).toBe("daytona");
  expect(() => createProvider("daytona", { nope: 1 })).toThrow(/unknown daytona provider option/);
  expect(() => createProvider("daytona", { maxLive: 501 })).toThrow(
    /maxLive must be an integer from 1 to 500/,
  );
  expect(() => createProvider("daytona", { maxLive: 50 })).not.toThrow();
  expect(() => createProvider("daytona", { maxLive: 500 })).not.toThrow();
  expect(() => createProvider("daytona", { maxLive: 0 })).toThrow();
  expect(() => createProvider("daytona", { maxLive: "2" })).toThrow();
  expect(() => createProvider("daytona", { ttlSeconds: 3600 })).toThrow(/ttlSeconds/);
  // The org CPU check: true is the defaults, an object sets its parts, false turns that check off.
  for (const ok of [
    true,
    false,
    {},
    { cpuLimit: 150, region: "eu", sandboxClass: "container" },
    { diskLimitGiB: 1500, memLimitGiB: 400 },
  ]) {
    expect(() => createProvider("daytona", { ownerCiPreflight: ok })).not.toThrow();
  }
  for (const ok of ["org-usage", "own-fleet"]) {
    expect(() => createProvider("daytona", { quotaMode: ok })).not.toThrow();
  }
  for (const bad of ["own", "", 1, true]) {
    expect(() => createProvider("daytona", { quotaMode: bad })).toThrow(/quotaMode/);
  }
  for (const bad of [
    "yes",
    1,
    [],
    { cpuLimit: 0 },
    { cpuLimit: 1.5 },
    { cpuLimit: "200" },
    { region: "" },
    { region: "US East" },
    { sandboxClass: 3 },
    { limit: 5 },
    { diskLimitGiB: 0 },
    { memLimitGiB: 1.5 },
    { diskLimitGiB: "2000" },
  ]) {
    expect(() => createProvider("daytona", { ownerCiPreflight: bad })).toThrow();
  }
  expect(() => createProvider("daytona", { apiKeyFile: "/k", apiKeyEnv: "K" })).toThrow(
    /only one of/,
  );
  expect(() => createProvider("daytona", { baseUrl: "" })).toThrow(/non-empty string/);
  // the account-rule settings are not options at all
  expect(() => createProvider("daytona", { labelPrefix: "x" })).toThrow(
    /unknown daytona provider option/,
  );
  expect(() => createProvider("daytona", { ownerCiPreflight: true, maxLive: 3 })).not.toThrow();
});

test("a daytona provider built from config talks to the API with the key from a file, and applies the account rules", async () => {
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, `${MOCK_KEY}\n`);
  const p = createProvider("daytona", {
    baseUrl: mock.url,
    apiKeyFile: keyFile,
    maxLive: 1,
    snapshot: "base-image",
  });
  await p.healthcheck();
  // the scheduler's own spec: an image, and a TTL past 30 minutes
  const h = await p.create({
    name: "tt-run-ABC123",
    labels: { "turntable.run": "r1", "turntable.job": "j1" },
    image: "ghcr.io/example/runner:1",
    ttlSeconds: 3600 + 900,
    network: { egress: "none" },
  });
  const body = mock.requests.find((r) => r.method === "POST" && r.path === "/api/sandbox")!
    .body as Record<string, unknown>;
  expect(body).toMatchObject({
    name: "longshore-dev-tt-run-abc123",
    snapshot: "base-image",
    networkBlockAll: true,
    ttlMinutes: 30,
    autoStopInterval: 30,
    autoDeleteInterval: 0,
  });
  expect(body.labels).toMatchObject({ "longshore-dev": "1", "turntable.run": "r1" });
  expect(body).not.toHaveProperty("buildInfo");
  expect(body).not.toHaveProperty("env");
  expect(await p.count({})).toBe(1);
  await p.destroy(h.id);
  expect(await p.count({})).toBe(0);
});

test("the key comes from the named env var, and a wrong key fails the startup healthcheck without echoing it", async () => {
  process.env.LS_TEST_DAYTONA_KEY = "not-the-right-key";
  const bad = createProvider("daytona", { baseUrl: mock.url, apiKeyEnv: "LS_TEST_DAYTONA_KEY" });
  const err = (await bad.healthcheck().catch((e: unknown) => e)) as Error;
  expect(err.message).toContain("rejected the API key");
  expect(err.message).not.toContain("not-the-right-key");
  process.env.LS_TEST_DAYTONA_KEY = MOCK_KEY;
  await createProvider("daytona", {
    baseUrl: mock.url,
    apiKeyEnv: "LS_TEST_DAYTONA_KEY",
  }).healthcheck();
});

test("egress is none unless the run's plan, or an explicit runner option, says open", () => {
  expect(egressForRun(null)).toBe("none");
  expect(egressForRun(undefined)).toBe("none");
  expect(egressForRun("{}")).toBe("none");
  expect(egressForRun(JSON.stringify({ egress: "none" }))).toBe("none");
  expect(egressForRun(JSON.stringify({ egress: "open" }))).toBe("open");
  for (const odd of [
    '{"egress":"OPEN"}',
    '{"egress":true}',
    '{"egress":"deny-all-except-proxy"}',
    "not json",
    "null",
    "[]",
    '"open"',
    '{"egress":["open"]}',
  ]) {
    expect(egressForRun(odd)).toBe("none");
  }
  expect(egressForRun(null, "open")).toBe("open");
  expect(egressForRun(JSON.stringify({ egress: "none" }), "open")).toBe("open"); // an explicit local opt-in
  expect(egressForRun(JSON.stringify({ egress: "open" }), "none")).toBe("open");
});

test("isolation is declared from what the provider really is: docker is a container, gvisor only with runsc, daytona a container", () => {
  expect(createProvider("docker", {}).info.isolation).toBe("container");
  expect(createProvider("docker", { runtime: "runc" }).info.isolation).toBe("container");
  expect(createProvider("docker", { runtime: "runsc" }).info.isolation).toBe("gvisor");
  expect(createProvider("daytona", {}).info.isolation).toBe("container");
});

test(
  "the org CPU check's settings from the config reach the provider: a low limit holds a create back, false lets it through",
  { timeout: 30_000 },
  async () => {
    const keyFile = join(dir, "key-usage");
    writeFileSync(keyFile, `${MOCK_KEY}\n`);
    // Somebody else's sandbox in the account, so the org id is known, and 40 vCPU in use.
    mock.addForeign("their-sandbox", { project: "other" }, "stopped");
    mock.usage.rows = [{ regionId: "us", sandboxClass: "container", currentCpuUsage: 40 }];
    const spec = {
      name: "tt-run-x",
      labels: { "turntable.run": "r1" },
      ttlSeconds: 600,
      network: { egress: "none" as const },
    };
    const base = { baseUrl: mock.url, apiKeyFile: keyFile, capacityWaitSeconds: 1 };
    // A limit of 30 is below what is in use: the create waits out its second and fails.
    const tight = createProvider("daytona", { ...base, ownerCiPreflight: { cpuLimit: 30 } });
    await expect(tight.create(spec)).rejects.toThrow(/vCPU in use/);
    // Defaults (200) leave room; `false` skips the check, and then no usage is read for it.
    const roomy = createProvider("daytona", { ...base, ownerCiPreflight: true });
    await roomy.destroy((await roomy.create(spec)).id);
    const before = mock.usage.calls;
    const off = createProvider("daytona", { ...base, ownerCiPreflight: false });
    await off.destroy((await off.create({ ...spec, name: "tt-run-y" })).id);
    expect(mock.usage.calls).toBe(before);
  },
);

test("the daytona fleet is config: validated when the provider is built, the default is longshore-dev", () => {
  const key = { apiKeyEnv: "X" };
  const fleetOf = (cfg: Record<string, unknown>) =>
    (createProvider("daytona", { ...key, ...cfg }) as unknown as { fleet: { name: string } }).fleet
      .name;
  expect(fleetOf({})).toBe("longshore-dev");
  expect(fleetOf({ fleet: "longshore-shadow" })).toBe("longshore-shadow");
  for (const bad of [
    "shadow",
    "Longshore-shadow",
    "turntable-",
    "turntable-".padEnd(31, "a"),
    "",
  ]) {
    expect(() => createProvider("daytona", { ...key, fleet: bad }), bad).toThrow();
  }
  expect(() => createProvider("daytona", { ...key, fleet: 5 })).toThrow(/fleet/);
});

test("daytona owner-CI labels are config, none by default, and the label wait needs them", () => {
  const key = { apiKeyEnv: "X" };
  // Nothing is assumed: no labels, no wait.
  expect(createProvider("daytona", key).info.name).toBe("daytona");
  // Configured, with or without a threshold.
  expect(
    createProvider("daytona", { ...key, ownerCiLabels: { key: "project", values: ["acme-ci"] } })
      .info.name,
  ).toBe("daytona");
  expect(
    createProvider("daytona", {
      ...key,
      ownerCiLabels: { key: "project", values: ["acme-ci", "acme-release"] },
      ownerCiLabelWaitAt: 12,
    }).info.name,
  ).toBe("daytona");
  // A threshold alone has nothing to count.
  expect(() => createProvider("daytona", { ...key, ownerCiLabelWaitAt: 8 })).toThrow(
    /needs ownerCiLabels/,
  );
  for (const bad of [
    "acme-ci",
    { key: "project" },
    { key: "project", values: [] },
    { key: "project", values: [1] },
    { key: "bad key!", values: ["a"] },
    { key: "project", values: ["a"], extra: 1 },
  ])
    expect(
      () => createProvider("daytona", { ...key, ownerCiLabels: bad }),
      JSON.stringify(bad),
    ).toThrow();
  expect(() =>
    createProvider("daytona", {
      ...key,
      ownerCiLabels: { key: "project", values: ["a"] },
      ownerCiLabelWaitAt: 0,
    }),
  ).toThrow();
});

test("the daytona provider's log option reaches the server log with the create timing line", async () => {
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, `${MOCK_KEY}\n`);
  const lines: string[] = [];
  const p = createProvider(
    "daytona",
    { baseUrl: mock.url, apiKeyFile: keyFile, maxLive: 1, snapshot: "base-image" },
    { log: (m) => lines.push(m) },
  );
  const h = await p.create({
    name: "tt-run-LOG1",
    labels: { "turntable.run": "r1", "turntable.job": "j1" },
    image: "ghcr.io/example/runner:1",
    ttlSeconds: 600,
    network: { egress: "none" },
  });
  const line = lines.find((l) => l.startsWith("daytona: create "));
  expect(line).toMatch(
    /^daytona: create \S+ took \d+ms: capacity wait \d+ms, daytona create \d+ms, setup \d+ms$/,
  );
  expect(lines.filter((l) => l.startsWith("daytona: create ")).length).toBe(1);
  await p.destroy(h.id);
});
