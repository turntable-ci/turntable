import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "../src/api/http-adapter";
import { createInstanceApi, type ProviderInfo, type ProviderRow } from "../src/api/instance";
import {
  buildProviderPut,
  ProviderForm,
  ProviderRowList,
} from "../src/features/instance/provider-rows";
import { noteText } from "../src/features/instance/feedback-page";
import { ProvidersView } from "../src/features/instance/providers-page";
import { RotatedNotice } from "../src/features/instance/rotated-notice";
import { EffectiveConcurrencyNote } from "../src/features/instance/settings-page";
import { NetworkView } from "../src/features/instance/network-status";
import { InstanceSignIn } from "../src/features/instance/sign-in";
import { isInstancePath } from "../src/features/instance/instance-shell";
import { parseLimit } from "../src/features/instance/use-action";
import { getToken } from "../src/lib/auth";
import {
  clearRotated,
  completeRotation,
  connectInstance,
  disconnectInstance,
  getInstanceToken,
  INSTANCE_TOKEN_KEY,
} from "../src/lib/instance-auth";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TOKEN = ["tti", "unit-test-value"].join("_");

function make(handler: (url: URL, init: RequestInit) => Response, onUnauth?: () => void) {
  const calls: { url: URL; init: RequestInit; body: unknown }[] = [];
  const api = createInstanceApi({
    token: () => TOKEN,
    ...(onUnauth ? { onUnauthenticated: onUnauth } : {}),
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), "http://localhost");
      calls.push({
        url,
        init,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return handler(url, init);
    }) as typeof fetch,
  });
  return { api, calls };
}

const quotas = {
  limits: {
    max_concurrent: 2,
    max_runs_per_hour: null,
    max_sandbox_minutes_per_day: null,
    max_log_bytes: null,
    max_stored_bytes: null,
  },
  usage: [],
};

describe("instance client", () => {
  test("every call is an /api/v1/instance route carrying only the instance token", async () => {
    const { api, calls } = make((url) => {
      if (url.pathname.endsWith("/whoami"))
        return json({ id: "i1", name: "ops", expires_at: null });
      if (url.pathname.endsWith("/orgs")) return json({ orgs: [{ slug: "acme", name: "Acme" }] });
      if (url.pathname.endsWith("/settings")) return json({ settings: [] });
      if (url.pathname.endsWith("/quotas")) return json(quotas);
      return json({});
    });
    await api.whoami();
    await api.listOrgs();
    await api.listSettings();
    await api.setQuotas({ org: "acme", patch: { maxConcurrent: 2 } });
    for (const c of calls) {
      expect(c.url.pathname.startsWith("/api/v1/instance/")).toBe(true);
      expect((c.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
      expect(c.url.searchParams.has("org")).toBe(false);
    }
  });

  test("set_quotas names only the limits to change, and null removes one", async () => {
    const { api, calls } = make(() => json(quotas));
    const out = await api.setQuotas({
      org: "acme",
      patch: { maxConcurrent: 2, maxLogBytes: null },
    });
    expect(calls[0]!.url.pathname).toBe("/api/v1/instance/quotas");
    expect(calls[0]!.body).toEqual({ target_org: "acme", max_concurrent: 2, max_log_bytes: null });
    expect(out.limits.maxConcurrent).toBe(2);
  });

  test("instance settings keep their instance scope and go to /instance/settings", async () => {
    const { api, calls } = make(() =>
      json({
        settings: [
          {
            key: "backup_keep",
            scope: "instance",
            description: "d",
            value: 10,
            default: 10,
            source: "env",
            locked: true,
            locked_by: "TURNTABLE_BACKUP_KEEP",
            role: "admin",
            mcp_editable: false,
          },
        ],
      }),
    );
    const [s] = await api.listSettings();
    expect(s).toMatchObject({ scope: "instance", source: "env", locked: true });
    await api.setSetting({ key: "backup_keep", value: 5 });
    await api.setSetting({ key: "backup_keep", unset: true });
    expect(calls[1]!.body).toEqual({ key: "backup_keep", value: 5 });
    expect(calls[2]!.body).toEqual({ key: "backup_keep", unset: true });
  });

  test("create_project and set_project_settings send the target org and project", async () => {
    const { api, calls } = make((url) =>
      url.pathname.endsWith("/projects")
        ? json({ org: "acme", project: "web", id: "p1", name: "Web" })
        : json({
            project: "p1",
            sandbox_snapshot: "snap-1",
            max_concurrent: null,
            untrusted_run_approval: "no_agents",
          }),
    );
    await api.createProject({ org: "acme", slug: "web", name: "Web" });
    const s = await api.setProjectSettings({
      org: "acme",
      project: "web",
      patch: { sandboxSnapshot: "snap-1" },
    });
    expect(calls[0]!.body).toEqual({ target_org: "acme", slug: "web", name: "Web" });
    expect(calls[1]!.url.pathname).toBe("/api/v1/instance/project-settings");
    expect(calls[1]!.body).toEqual({
      target_org: "acme",
      target_project: "web",
      sandbox_snapshot: "snap-1",
    });
    expect(s.sandboxSnapshot).toBe("snap-1");
  });

  test("db_backup returns the path, size and sha256 and nothing else", async () => {
    const { api, calls } = make(() =>
      json({
        path: "/data/backups/b.db",
        name: "b.db",
        size_bytes: 4096,
        sha256: "ab".repeat(32),
        version: "0.0.0",
        created_at: "2026-01-01T00:00:00.000Z",
        pruned: ["old.db"],
      }),
    );
    const r = await api.dbBackup();
    expect(Object.keys(r).sort()).toEqual(["path", "sha256", "sizeBytes"]);
    expect(r.sizeBytes).toBe(4096);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe("/api/v1/instance/db-backup");
  });

  test("feedback is listed by status and triaged over the instance routes", async () => {
    const wire = {
      id: "F1",
      org: "acme",
      project_id: null,
      principal_kind: "token",
      principal_id: "t1",
      kind: "bug",
      text: "it broke",
      run_id: null,
      job_id: null,
      status: "new",
      triage_note: null,
      triaged_by: null,
      triaged_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const { api, calls } = make((url) =>
      url.pathname.endsWith("/triage")
        ? json({ ...wire, status: "triaged" })
        : json({ entries: [wire], next_cursor: null }),
    );
    const list = await api.listFeedback({ status: "new" });
    expect(list[0]).toMatchObject({ id: "F1", org: "acme", principal: "token:t1", status: "new" });
    expect(calls[0]!.url.pathname).toBe("/api/v1/instance/feedback");
    expect(calls[0]!.url.searchParams.get("status")).toBe("new");
    const done = await api.triageFeedback({ id: "F1", status: "triaged" });
    expect(done.status).toBe("triaged");
    expect(calls[1]!.body).toEqual({ id: "F1", status: "triaged" });
  });

  test("a note keeps every line, whatever the line endings", () => {
    expect(noteText("Step 1 failed\r\nThe cache key was wrong\r\nExpected a hit")).toBe(
      "Step 1 failed\nThe cache key was wrong\nExpected a hit",
    );
    expect(noteText("hidden\rshown")).toBe("hidden\nshown");
    expect(noteText("a\u001b[31mb")).not.toContain("\u001b");
  });

  test("a refusal is thrown with the server's words, unchanged", async () => {
    const msg = "max_concurrent 9 is above the instance's per-org cap of 4; it can only lower it";
    const { api } = make(() => json({ error: { code: "invalid_input", message: msg } }, 400));
    const err = await api.setQuotas({ org: "acme", patch: { maxConcurrent: 9 } }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe(msg);
  });

  test("a 401 reports the token as not accepted", async () => {
    let n = 0;
    const { api } = make(
      () => json({ error: { code: "unauthenticated", message: "no" } }, 401),
      () => n++,
    );
    await api.whoami().catch(() => {});
    expect(n).toBe(1);
  });

  test("rotation returns the new secret and the revoked id", async () => {
    const { api, calls } = make(() =>
      json({
        id: "i2",
        secret: "new-secret",
        expires_at: "2026-02-01T00:00:00.000Z",
        revoked_id: "i1",
      }),
    );
    const r = await api.rotateToken();
    expect(r).toMatchObject({ id: "i2", secret: "new-secret", revokedId: "i1" });
    expect(calls[0]!.url.pathname).toBe("/api/v1/instance/tokens/rotate");
  });

  test("without a token nothing is sent", async () => {
    let sent = 0;
    const api = createInstanceApi({
      token: () => null,
      fetch: (async (_u: RequestInfo | URL) => {
        sent++;
        return json({});
      }) as typeof fetch,
    });
    await expect(api.whoami()).rejects.toBeInstanceOf(ApiError);
    expect(sent).toBe(0);
  });
});

describe("separate sign-in", () => {
  test("the instance token is kept apart from the org session", () => {
    connectInstance(TOKEN);
    expect(getInstanceToken()).toBe(TOKEN);
    expect(getToken()).not.toBe(TOKEN);
    expect(INSTANCE_TOKEN_KEY).not.toBe("tt-token");
    disconnectInstance();
    expect(getInstanceToken()).toBeNull();
  });

  test("the org client, the realtime socket and the instance client never share a token source", () => {
    const src = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
    expect(src("../src/api/index.ts")).not.toContain("instance-auth");
    expect(src("../src/api/ws-adapter.ts")).not.toContain("instance-auth");
    expect(src("../src/api/http-adapter.ts")).not.toContain("instance-auth");
    expect(src("../src/api/instance.ts")).not.toContain("@/lib/auth");
    expect(src("../src/api/instance.ts")).not.toContain("/mcp");
    expect(src("../src/api/instance.ts")).not.toContain("realtime");
  });

  test("the instance area is its own path, apart from any org", () => {
    expect(isInstancePath("/-/instance")).toBe(true);
    expect(isInstancePath("/-/instance/backups")).toBe(true);
    expect(isInstancePath("/acme/-/instance")).toBe(false);
    expect(isInstancePath("/-/instancey")).toBe(false);
  });

  test("the sign-in says it is separate and takes a tti_ token", () => {
    const html = renderToStaticMarkup(<InstanceSignIn />);
    expect(html).toContain("Instance administrator");
    expect(html).toContain("separate sign-in");
    expect(html).toContain("tti_...");
    expect(html).toContain('type="password"');
  });
});

describe("rotation", () => {
  test("the new secret is shown with a copy button and the revocation warning", () => {
    const html = renderToStaticMarkup(<RotatedNotice secret="new-secret-value" />);
    expect(html).toContain("new-secret-value");
    expect(html).toContain("Copy");
    expect(html).toContain("only time the secret is shown");
    expect(html).toContain("old token is revoked");
    expect(html).toContain("sign in with the new one");
  });

  test("completing a rotation drops the revoked token and holds the secret in memory only", () => {
    connectInstance(TOKEN);
    completeRotation("new-secret-value");
    expect(getInstanceToken()).toBeNull();
    clearRotated();
  });
});

describe("limit fields", () => {
  test("blank leaves a limit alone, none removes it, a number sets it", () => {
    expect(parseLimit("")).toBeUndefined();
    expect(parseLimit("  ")).toBeUndefined();
    expect(parseLimit("none")).toBeNull();
    expect(parseLimit("12")).toBe(12);
    // Not a number: sent as typed so the server refuses it in its own words.
    expect(parseLimit("-3")).toBe("-3");
    expect(parseLimit("abc")).toBe("abc");
  });
});

describe("routes", () => {
  test("the instance paths match their own routes, not an org's project settings", async () => {
    const { router } = await import("../src/router");
    for (const name of ["settings", "quotas", "projects", "backups", "token"]) {
      const m = router.matchRoutes(`/-/instance/${name}`);
      expect(m.at(-1)!.routeId).toBe(`/-/instance/${name}`);
    }
  });
});

describe("effective concurrency (#661)", () => {
  test("the client maps the sandbox limits read and the page shows the number and its bound", async () => {
    const { api, calls } = make(() =>
      json({
        limits: [],
        effective_concurrency: {
          value: 6,
          bounded_by: "provider_daytona_max_live",
          org_cap: 2,
          cpu_limit: 150,
          note: "n",
        },
      }),
    );
    const c = await api.sandboxLimits();
    expect(calls[0]!.url.pathname).toBe("/api/v1/instance/sandbox-limits");
    expect(c).toMatchObject({ value: 6, boundedBy: "provider_daytona_max_live", orgCap: 2 });
    const html = renderToStaticMarkup(<EffectiveConcurrencyNote c={c} />);
    expect(html).toContain(">6<");
    expect(html).toContain("provider_daytona_max_live");
    expect(html).toContain("150 vCPU");
  });
});

describe("network status (#698)", () => {
  test("the client maps the instance network read", async () => {
    const { api, calls } = make(() =>
      json({
        state: "degraded",
        since: "2026-01-01T00:00:00.000Z",
        windows: [{ start: "2026-01-01T00:00:00.000Z", end: null }],
        consecutive_failures: 2,
        last_probe_at: null,
        targets: [{ target: "forge", ok: false, dns_ms: null, http_ms: null, error: "ENOTFOUND" }],
      }),
    );
    const s = await api.networkStatus();
    expect(calls[0]!.url.pathname).toBe("/api/v1/instance/network");
    expect(s.state).toBe("degraded");
    expect(s.windows[0]!.end).toBeNull();
    expect(s.targets[0]!.error).toBe("ENOTFOUND");
  });

  test("the page says degraded, shows the open window and probe errors", () => {
    const html = renderToStaticMarkup(
      <NetworkView
        status={{
          state: "degraded",
          since: Date.UTC(2026, 0, 1),
          windows: [{ start: Date.UTC(2026, 0, 1), end: null }],
          consecutiveFailures: 2,
          targets: [{ target: "forge", ok: false, dnsMs: null, httpMs: null, error: "ENOTFOUND" }],
        }}
      />,
    );
    expect(html).toContain('data-network="degraded"');
    expect(html).toContain("Network degraded since 2026-01-01 00:00:00 UTC");
    expect(html).toContain("still degraded");
    expect(html).toContain("ENOTFOUND");
  });

  test("after the give-up the banner says gave up, not plain degraded (#785)", () => {
    const html = renderToStaticMarkup(
      <NetworkView
        status={{
          state: "gave_up",
          since: Date.UTC(2026, 0, 1),
          windows: [{ start: Date.UTC(2026, 0, 1), end: null }],
          consecutiveFailures: 40,
          targets: [],
        }}
      />,
    );
    expect(html).toContain('data-network="gave_up"');
    expect(html).toContain("gave up waiting");
    expect(html).not.toContain("Network degraded since");
  });

  test("healthy shows one line and past windows", () => {
    const html = renderToStaticMarkup(
      <NetworkView
        status={{
          state: "healthy",
          since: null,
          windows: [{ start: Date.UTC(2026, 0, 1), end: Date.UTC(2026, 0, 1, 0, 10) }],
          consecutiveFailures: 0,
          targets: [],
        }}
      />,
    );
    expect(html).toContain("Network healthy.");
    expect(html).toContain("2026-01-01 00:00:00 to 2026-01-01 00:10:00");
  });
});

describe("compute providers page (#866)", () => {
  const base = {
    classes: [{ class: "default", snapshot: null, image: null }],
    configSource: "env" as const,
    locked: true,
    limits: [],
    website: null,
    docsUrl: null,
    pricingUrl: null,
    description: null,
    authMethods: [],
    authRequired: false,
    authState: "set" as const,
    liveSandboxes: 2,
    health: { state: "unknown" as const },
  };
  const daytona: ProviderInfo = {
    ...base,
    kind: "daytona",
    name: "daytona",
    isolation: "microvm",
    website: "https://www.daytona.io",
    docsUrl: "https://www.daytona.io/docs/en/sandboxes/",
    pricingUrl: "https://www.daytona.io/pricing",
    description: "Sandboxes in three classes.",
    authMethods: [
      {
        id: "api-key",
        kind: "api_key",
        label: "Daytona API key",
        default: true,
        docsUrl: "https://www.daytona.io/docs/en/authentication",
        fields: [
          {
            name: "api-key",
            env: "DAYTONA_API_KEY",
            sensitive: true,
            required: true,
            description: "Daytona API key.",
            state: "missing",
          },
          {
            name: "target",
            env: "DAYTONA_TARGET",
            sensitive: false,
            required: false,
            description: "Region.",
            state: "set",
          },
        ],
      },
    ],
    authRequired: true,
    authState: "missing",
    limits: [
      {
        name: "max_live",
        settingKey: "provider_daytona_max_live",
        value: 2,
        source: "default",
        locked: false,
      },
    ],
    health: { state: "error", at: 1_700_000_000_000, errorClass: "InfraError" },
  };

  test("a card per provider: icon, fields, locked note, settings link, set or missing only", () => {
    const html = renderToStaticMarkup(
      <ProvidersView
        providers={[daytona, { ...base, kind: "docker", name: "docker", isolation: "container" }]}
      />,
    );
    expect(html).toContain('data-icon="daytona"');
    expect(html).toContain('data-icon="docker"');
    expect(html).toContain("berth-logo-light");
    expect(html).toContain("berth-logo-dark");
    expect(html).not.toContain(".png");
    expect(html).toContain("Configured by environment, change it there.");
    expect(html).toContain('data-auth="missing"');
    expect(html).toContain("InfraError");
    expect(html).toContain("provider_daytona_max_live");
    expect(html).toContain('href="/-/instance/settings"');
  });

  test("berth data: description, links, auth methods with secret, required and set or missing", () => {
    const html = renderToStaticMarkup(<ProvidersView providers={[daytona]} />);
    expect(html).toContain("Sandboxes in three classes.");
    expect(html).toContain('href="https://www.daytona.io/pricing"');
    expect(html).toContain('href="https://www.daytona.io/docs/en/sandboxes/"');
    expect(html).toContain('data-auth-method="api-key"');
    expect(html).toMatch(/DAYTONA_API_KEY.*secret, required.*data-state="missing"/);
    expect(html).toMatch(/DAYTONA_TARGET.*plain, optional.*data-state="set"/);
  });

  test("a link that is not https is not rendered", () => {
    const html = renderToStaticMarkup(
      <ProvidersView providers={[{ ...daytona, website: "javascript:alert(1)" }]} />,
    );
    expect(html).not.toContain("javascript:");
  });

  test("an unlocked provider has no locked note; an unknown kind gets the fallback icon", () => {
    const html = renderToStaticMarkup(
      <ProvidersView
        providers={[{ ...base, kind: "novel", name: "novel", isolation: "x", locked: false }]}
      />,
    );
    expect(html).not.toContain("change it there");
    expect(html).toContain('data-icon="fallback"');
  });

  test("the empty state names the env variables and #662", () => {
    const html = renderToStaticMarkup(<ProvidersView providers={[]} />);
    expect(html).toContain('data-empty="providers"');
    expect(html).toContain("TURNTABLE_PROVIDER_CONFIG_JSON");
    expect(html).toContain("need no restart");
  });

  test("the client maps the wire and never has a credential field", async () => {
    const { api } = make(() =>
      json({
        providers: [
          {
            kind: "daytona",
            name: "Daytona",
            website: "https://www.daytona.io",
            docs_url: null,
            pricing_url: null,
            description: null,
            auth_methods: [
              {
                id: "api-key",
                kind: "api_key",
                label: "Daytona API key",
                default: true,
                docs_url: "https://www.daytona.io/docs/en/authentication",
                fields: [
                  {
                    name: "api-key",
                    env: "DAYTONA_API_KEY",
                    sensitive: true,
                    required: true,
                    description: "key",
                    state: "set",
                  },
                ],
              },
            ],
            isolation: "microvm",
            classes: [],
            config_source: "env",
            locked: true,
            limits: [],
            auth_required: true,
            auth_state: "set",
            live_sandboxes: null,
            health: { state: "ok", at: "2026-01-01T00:00:00.000Z" },
          },
        ],
      }),
    );
    const [p] = await api.listProviders();
    expect(p).toMatchObject({
      authState: "set",
      name: "Daytona",
      health: { state: "ok" },
      liveSandboxes: null,
    });
    expect(p!.authMethods[0]!.fields[0]).toMatchObject({ sensitive: true, state: "set" });
    expect(Object.keys(p!)).not.toContain("apiKey");
  });
});

describe("compute provider rows (#906)", () => {
  const row = (over: Partial<ProviderRow> = {}): ProviderRow => ({
    name: "shadow",
    kind: "daytona",
    state: "active",
    locked: false,
    authState: "set",
    config: { target: "eu" },
    limits: { maxLive: 3 },
    availableTo: "none",
    liveSandboxes: 1,
    ...over,
  });

  test("an env-defined row is locked: no edit, drain or remove, a note instead", () => {
    const html = renderToStaticMarkup(
      <ProviderRowList rows={[row({ name: "default", locked: true }), row()]} />,
    );
    const [locked, free] = html.split('data-provider-row="shadow"') as [string, string];
    expect(locked).toContain("data-locked-note");
    expect(locked).not.toContain(">Edit<");
    expect(locked).not.toContain(">Drain<");
    expect(locked).toContain(">Test<");
    expect(free).toContain(">Edit<");
    expect(free).toContain(">Drain<");
    expect(free).toContain(">Remove<");
    expect(free).not.toContain("data-locked-note");
  });

  test("a draining row offers resume and enables remove; the credential is only set or missing", () => {
    const html = renderToStaticMarkup(
      <ProviderRowList rows={[row({ state: "draining", authState: "missing" })]} />,
    );
    expect(html).toContain(">Resume<");
    expect(html).toContain('data-auth="missing"');
    expect(html).not.toMatch(/Remove<\/button>.*disabled/);
  });

  test("the add form takes the credential write-only, and the edit form never shows it", () => {
    const add = renderToStaticMarkup(<ProviderForm error={null} onSubmit={() => {}} />);
    expect(add).toContain('type="password"');
    expect(add).toContain("Add provider");
    const edit = renderToStaticMarkup(
      <ProviderForm initial={row()} error="refused" onSubmit={() => {}} />,
    );
    expect(edit).toContain("Edit");
    expect(edit).toContain('placeholder="set"');
    expect(edit).not.toContain('value="set"');
    expect(edit).toContain("refused");
  });

  test("saving an edit keeps the config and limits the form does not show", () => {
    const initial = row({
      config: { target: "eu", ttlSeconds: 600, quotaMode: "strict" },
      limits: { maxLive: 3, cpuLimit: 4 },
    });
    const put = buildProviderPut(initial, {
      name: "shadow",
      kind: "daytona",
      credential: "",
      target: "us",
      baseUrl: "",
      snapshot: "",
      maxLive: "5",
    });
    expect(put.config).toEqual({ target: "us", ttlSeconds: 600, quotaMode: "strict" });
    expect(put.limits).toEqual({ maxLive: 5, cpuLimit: 4 });
    expect("credential" in put).toBe(false);
  });

  test("the client maps the rows, sends the credential only on put and has no credential field back", async () => {
    const seen: { path: string; body: string }[] = [];
    const wireRow = {
      name: "shadow",
      kind: "daytona",
      state: "active",
      locked: false,
      auth_state: "set",
      config: { target: "eu" },
      limits: { max_live: 3 },
      available_to: "none",
      live_sandboxes: 1,
      updated_at: null,
    };
    const { api } = make((url, init) => {
      seen.push({ path: url.pathname, body: String(init.body ?? "") });
      if (url.pathname.endsWith("/providers/test"))
        return json({ name: "shadow", ok: false, error_class: "auth" });
      if (url.pathname.endsWith("/providers/remove"))
        return json({ name: "shadow", removed: true });
      if (url.pathname.endsWith("/providers")) return json({ providers: [], rows: [wireRow] });
      return json({ provider: wireRow });
    });
    const [r] = await api.listProviderRows();
    expect(r).toMatchObject({ name: "shadow", authState: "set", limits: { maxLive: 3 } });
    expect(Object.keys(r!)).not.toContain("credential");
    await api.putProvider({ name: "shadow", kind: "daytona", config: {}, credential: "k" });
    await api.putProvider({ name: "shadow", kind: "daytona", config: {} });
    expect(await api.testProvider("shadow")).toEqual({ ok: false, errorClass: "auth" });
    await api.drainProvider({ name: "shadow" });
    await api.removeProvider("shadow");
    const puts = seen.filter((x) => x.path.endsWith("/providers/put"));
    expect(puts[0]!.body).toContain('"credential":"k"');
    expect(puts[1]!.body).not.toContain("credential");
    expect(seen.map((x) => x.path.split("/").pop())).toEqual([
      "providers",
      "put",
      "put",
      "test",
      "drain",
      "remove",
    ]);
  });
});
