// `egress: allowlist` (#704): the per-project host list, how a run is placed and refused, and how
// it is realised (the sandbox confined to the egress proxy, the proxy tunnelling to listed hosts).
// The tunnel's own conformance properties are in packages/proxy/tests/egress-allow.test.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { type ProxyEndpoint, SpecError } from "@turntable/provider-sdk";
import { DaytonaProvider } from "@turntable/provider-daytona";
import { MOCK_KEY, startMock } from "@turntable/provider-daytona/testing";
import { type Db } from "../src/db";
import { getAttempt, getJob, getProject, getRun } from "../src/db/repos";
import * as s from "../src/db/schema";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import type { Principal } from "../src/ops/principal";
import { effectiveEgressAllowHosts } from "../src/ops/setting-guard";
import { SecretsProxy, withSecretsProxy } from "../src/proxy";
import { proxyEgress } from "../src/run/job-exec";
import { allowlistEnforceable, egressDecision, withEgressPolicy } from "../src/scheduler/egress";
import type { AttemptContext, AttemptOutcome } from "../src/scheduler/types";
import { SecretVault } from "../src/secrets/vault";
import { ambientSettings } from "../src/settings/ambient";
import { egressAllowHostsSetting } from "../src/settings/definitions";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const done: AttemptOutcome = { state: "success", reason: "ok" };
const info = (name: string, egressPolicy: string[]) =>
  ({ name, network: { egressPolicy, ingress: false, proxyReachability: true } }) as never;

describe("the egress_allow_hosts setting", () => {
  const parse = (v: unknown) => egressAllowHostsSetting.type.safeParse(v);

  test("a project setting, empty by default, that no agent may change", () => {
    expect(egressAllowHostsSetting.scope).toBe("project");
    expect(egressAllowHostsSetting.default).toEqual([]);
    expect(egressAllowHostsSetting.mcpEditable).toBe(false);
    expect(egressAllowHostsSetting.toml).toBe("egress.allow_hosts");
  });

  test("exact hosts and one-label wildcards are valid", () => {
    expect(parse(["registry.npmjs.org", "*.githubusercontent.com", "GitHub.com"]).success).toBe(
      true,
    );
  });

  test("IPs, ports, schemes, paths and wide wildcards are refused", () => {
    for (const bad of [
      "169.254.169.254",
      "10.0.0.1",
      "::1",
      "registry.npmjs.org:443",
      "https://registry.npmjs.org",
      "registry.npmjs.org/path",
      "*",
      "*.com",
      "*.*.example.com",
      "a.*.example.com",
      "localhost",
      "metadata.google.internal",
    ]) {
      expect(parse([bad]).success).toBe(false);
    }
    expect(parse(Array.from({ length: 101 }, (_, i) => `h${i}.example.com`)).success).toBe(false);
  });

  test("adding a host is a loosening, audited with the host; removing one is not", () => {
    const loosens = egressAllowHostsSetting.loosens!;
    expect(loosens(["a.example.com"], ["a.example.com", "b.example.com"])).toEqual([
      "sandboxes may now reach b.example.com",
    ]);
    expect(loosens(["a.example.com", "b.example.com"], ["a.example.com"])).toEqual([]);
    expect(loosens(["A.example.com"], ["a.example.com"])).toEqual([]);
  });
});

describe("setting it through the ops", () => {
  let db: Db;
  let a: Tenant;
  let env: DispatchEnv;
  beforeEach(async () => {
    ({ db, a } = await seedWorld());
    env = { registry, db };
  });
  const as = async (role: "admin" | "release_operator", input: Record<string, unknown>) => {
    const project = (await getProject(db, { orgId: a.orgId }, a.projectId))!;
    if (role === "admin") {
      const principal: Principal = { kind: "member", id: "admin-a", orgId: a.orgId, role };
      return dispatch(env, { kind: "principal", principal }, "set_setting", {
        ...input,
        project: project.slug,
      });
    }
    const tok = (await mintToken(db, a.scope, role)).secret;
    return dispatch(env, { kind: "bearer", token: tok }, "set_setting", input);
  };

  test("an admin sets a valid list; it is read back lower-cased for the proxy", async () => {
    expect(await effectiveEgressAllowHosts(ambientSettings(), db, a.orgId, a.projectId)).toEqual(
      [],
    );
    const r = await as("admin", {
      key: "egress_allow_hosts",
      value: ["Registry.npmjs.org", "*.githubusercontent.com"],
    });
    expect(r.ok).toBe(true);
    expect(await effectiveEgressAllowHosts(ambientSettings(), db, a.orgId, a.projectId)).toEqual([
      "registry.npmjs.org",
      "*.githubusercontent.com",
    ]);
  });

  test("an invalid list is refused and nothing is stored; a lower role is refused", async () => {
    const bad = await as("admin", { key: "egress_allow_hosts", value: ["169.254.169.254"] });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error.message).toContain("IP literals");
    const low = await as("release_operator", {
      key: "egress_allow_hosts",
      value: ["a.example.com"],
    });
    expect(low.ok).toBe(false);
    expect(await effectiveEgressAllowHosts(ambientSettings(), db, a.orgId, a.projectId)).toEqual(
      [],
    );
  });
});

describe("which providers can carry an allowlist run", () => {
  test("only by confinement to the egress proxy; a provider's own allowlist claim is not used", () => {
    expect(allowlistEnforceable(["none", "open", "deny-all-except-proxy"])).toBe(true);
    expect(allowlistEnforceable(["none", "proxy-domain-filtered"])).toBe(true);
    expect(allowlistEnforceable(["none", "open"])).toBe(false);
    expect(allowlistEnforceable(["none", "allowlist"])).toBe(false);
    const ok = egressDecision({
      egress: "allowlist",
      secretBearing: false,
      provider: info("docker", ["none", "open", "deny-all-except-proxy"]),
    });
    expect(ok).toEqual({ ok: true });
    for (const cannot of [["none", "open"], ["none", "allowlist"], ["none"]]) {
      expect(
        egressDecision({ egress: "allowlist", secretBearing: false, provider: info("p", cannot) }),
      ).toEqual({ ok: false, reason: "egress: provider p cannot enforce egress allowlist" });
    }
  });

  test("Daytona is a candidate: it confines a sandbox to the proxy", () => {
    const daytona = new DaytonaProvider({ apiKey: () => "unused", baseUrl: "http://127.0.0.1:9" });
    expect(
      egressDecision({ egress: "allowlist", secretBearing: false, provider: daytona.info }),
    ).toEqual({ ok: true });
  });
});

describe("withEgressPolicy refuses an allowlist attempt the proxy did not register", () => {
  const ctx = (proxy: unknown, egressPolicy: string[], resume = false) =>
    ({
      run: { plan: JSON.stringify({ egress: "allowlist", trust: "untrusted_pr" }) },
      job: { jobKey: "j" },
      provider: { info: info("daytona", egressPolicy) },
      ...(proxy ? { proxy } : {}),
      ...(resume ? { resume: { sandboxId: "s", execId: "e" } } : {}),
    }) as unknown as AttemptContext;
  const confined = ["none", "open", "deny-all-except-proxy"];

  test("no proxy: not run, with the reason", async () => {
    let ran = 0;
    const run = withEgressPolicy(async () => (ran++, done));
    const out = await run(ctx(undefined, confined));
    expect(out.state).toBe("infra_error");
    expect(out.reason).toContain("enforced by the egress proxy");
    // A proxy registered without the allowlist is not enough either.
    const out2 = await run(ctx({ vaultRules: true }, confined));
    expect(out2.state).toBe("infra_error");
    expect(ran).toBe(0);
  });

  test("a provider that cannot confine to the proxy is refused even with the proxy", async () => {
    let ran = 0;
    const run = withEgressPolicy(async () => (ran++, done));
    const out = await run(ctx({ egressAllowlist: true }, ["none", "open"]));
    expect(out.reason).toContain("cannot enforce egress allowlist");
    expect(ran).toBe(0);
  });

  test("registered and confinable: it runs", async () => {
    let ran = 0;
    const run = withEgressPolicy(async () => (ran++, done));
    expect((await run(ctx({ egressAllowlist: true }, confined))).state).toBe("success");
    expect(ran).toBe(1);
  });

  test("a resumed attempt without the registration is refused, not resumed open", async () => {
    let seen: AttemptContext | undefined;
    const run = withEgressPolicy(async (c) => ((seen = c), done));
    await run(ctx(undefined, confined, true));
    expect(seen?.refuseResume).toContain("enforced by the egress proxy");
  });
});

describe("the egress proxy registers an allowlist attempt with the project's hosts", () => {
  let db: Db;
  let a: Tenant;
  let proxy: SecretsProxy;
  beforeEach(async () => {
    ({ db, a } = await seedWorld());
    proxy = await SecretsProxy.start({
      db,
      vault: new SecretVault({ db, masterKey: randomBytes(32) }),
      bindHost: "127.0.0.1",
      upstream: async () => new Response("no"),
      tunnel: async () => {
        throw new Error("nothing is dialled here");
      },
    });
  });
  afterEach(async () => {
    await proxy.stop();
  });

  async function seed(klass: string, plan: unknown): Promise<AttemptContext> {
    await db.orm
      .update(s.runs)
      .set({
        trust: JSON.stringify({ class: klass, workflowHash: "h" }),
        plan: JSON.stringify(plan),
      })
      .where(eq(s.runs.id, a.runId));
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "running", trustClass: klass })
      .where(eq(s.jobAttempts.id, a.attemptId));
    return {
      run: (await getRun(db, a.scope, a.runId))!,
      job: (await getJob(db, a.scope, a.jobId))!,
      attempt: (await getAttempt(db, a.scope, a.attemptId))!,
      scope: a.scope,
      provider: {} as AttemptContext["provider"],
      signal: new AbortController().signal,
      store: {} as AttemptContext["store"],
    };
  }

  test("an untrusted pull request with untrustedEgress allowlist runs behind the proxy, and is revoked after", async () => {
    const ctx = await seed("untrusted_pr", { egress: "allowlist", trust: "untrusted_pr" });
    let seen: AttemptContext | undefined;
    let during = 0;
    const out = await withSecretsProxy(async (c) => ((seen = c), (during = proxy.active), done), {
      proxy,
      egressAllowHosts: async () => ["registry.npmjs.org"],
    })(ctx);
    expect(out.state).toBe("success");
    expect(seen?.proxy?.egressAllowlist).toBe(true);
    // No vault rules for untrusted code, whatever the project holds.
    expect(seen?.proxy?.vaultRules).toBe(false);
    expect(during).toBe(1);
    expect(proxy.active).toBe(0);
  });

  test("an empty list, or no way to read one, is not run", async () => {
    for (const egressAllowHosts of [async () => [] as string[], undefined]) {
      const ctx = await seed("untrusted_pr", { egress: "allowlist", trust: "untrusted_pr" });
      let ran = false;
      const out = await withSecretsProxy(async () => ((ran = true), done), {
        proxy,
        ...(egressAllowHosts ? { egressAllowHosts } : {}),
      })(ctx);
      expect(out.state).toBe("infra_error");
      expect(out.reason).toContain("lists no hosts (egress_allow_hosts)");
      expect(ran).toBe(false);
      expect(proxy.active).toBe(0);
    }
  });

  test("a run with egress none never reads the list and is not proxied", async () => {
    const ctx = await seed("untrusted_pr", { egress: "none", trust: "untrusted_pr" });
    let read = 0;
    let seen: AttemptContext | undefined;
    await withSecretsProxy(async (c) => ((seen = c), done), {
      proxy,
      egressAllowHosts: async () => (read++, ["registry.npmjs.org"]),
    })(ctx);
    expect(read).toBe(0);
    expect(seen?.proxy).toBeUndefined();
  });

  test("the whole chain: the egress policy passes only behind the registration", async () => {
    const ctx = await seed("untrusted_pr", { egress: "allowlist", trust: "untrusted_pr" });
    let ran = false;
    const provider = {
      info: info("daytona", ["none", "open", "deny-all-except-proxy"]),
    } as unknown as AttemptContext["provider"];
    const inner = withEgressPolicy(async () => ((ran = true), done));
    const out = await withSecretsProxy(inner, {
      proxy,
      egressAllowHosts: async () => ["registry.npmjs.org"],
    })({ ...ctx, provider });
    expect(out.state).toBe("success");
    expect(ran).toBe(true);
  });
});

describe("realised on Daytona: the sandbox is confined to the proxy, never given the host list", () => {
  let mock: ReturnType<typeof startMock>;
  beforeEach(() => {
    mock = startMock();
  });
  afterEach(async () => {
    await mock.stop();
  });
  const make = (o: { allowDomainListConfinement?: boolean } = {}) =>
    new DaytonaProvider({
      apiKey: () => MOCK_KEY,
      baseUrl: mock.url,
      pollMs: 5,
      sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
      ...o,
    });
  const created = (): Record<string, unknown> | undefined =>
    mock.requests.filter((r) => r.method === "POST" && r.path === "/api/sandbox").at(-1)?.body as
      Record<string, unknown> | undefined;
  const spec = (egress: string, proxy: ProxyEndpoint) =>
    ({
      name: "job-1",
      labels: {},
      ttlSeconds: 600,
      network: { egress, proxy },
    }) as never;

  test("with the proxy's stable addresses: an address allow list of exactly those", async () => {
    const d = make();
    const listen = { host: "proxy.example.com", port: 443, addresses: ["203.0.113.5"] };
    const pick = proxyEgress(d.info.network.egressPolicy, listen);
    expect(pick).toBe("deny-all-except-proxy");
    // The relay start runs in the sandbox, which the mock cannot do: the create body is the point.
    await d.create(spec(pick!, listen)).catch(() => {});
    expect(created()?.networkAllowList).toBe("203.0.113.5/32");
    expect(created()?.domainAllowList).toBeUndefined();
  });

  test("without stable addresses and without the operator's opt-in: refused, never open", async () => {
    const d = make();
    const listen: ProxyEndpoint = { host: "proxy.example.com", port: 443 };
    const pick = proxyEgress(d.info.network.egressPolicy, listen);
    expect(pick).toBe("deny-all-except-proxy");
    await expect(d.create(spec(pick!, listen))).rejects.toBeInstanceOf(SpecError);
    expect(created()).toBeUndefined();
  });

  test("with the opt-in: a domain list of the proxy's name only", async () => {
    const d = make({ allowDomainListConfinement: true });
    const listen: ProxyEndpoint = {
      host: "proxy.example.com",
      port: 443,
      tlsName: "proxy.example.com",
    };
    const pick = proxyEgress(d.info.network.egressPolicy, listen);
    expect(pick).toBe("proxy-domain-filtered");
    await d.create(spec(pick!, listen)).catch(() => {});
    expect(created()?.domainAllowList).toBe("proxy.example.com");
  });

  test("the allowlist policy itself is never sent to Daytona", async () => {
    const d = make();
    await expect(
      d.create({
        name: "job-1",
        labels: {},
        ttlSeconds: 600,
        network: { egress: "allowlist", allowHosts: ["registry.npmjs.org"] },
      }),
    ).rejects.toBeInstanceOf(SpecError);
    expect(created()).toBeUndefined();
  });
});
