import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INFRA_KINDS, isRetryableInfra, PlanError, tarDirectory } from "@turntable/act-runner";
import { createBackoff, type SafeFetch } from "@turntable/net";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import { InfraError } from "@turntable/provider-sdk";
import { bindRepo, type Db, getVerdict, listRepos, putVerdict, setActionPolicy } from "../src/db";
import {
  actionCredentials,
  PUBLIC_CHECK_DELAYS_MS,
  publicStaleUseCount,
} from "../src/pins/action-credentials";
import { createForgeToken } from "../src/pins/forge-token";
import { cachedReachability, cachedResolver } from "../src/pins/verdict-cache";
import { createActRunner } from "../src/scheduler";
import type { AttemptContext } from "../src/scheduler/types";
import { seedWorld, type Tenant } from "./ops-helpers";

const SHA = (c: string) => c.repeat(40);
const tmp = mkdtempSync(join(tmpdir(), "ls-forge-token-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let db: Db;
let a: Tenant;
beforeEach(async () => {
  ({ db, a } = await seedWorld());
});

function tokenFile(contents: string): string {
  const f = join(tmp, `tok-${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, contents);
  chmodSync(f, 0o600);
  return f;
}

describe("which credential the worker uses", () => {
  const run = (repo: string | null, local = false) => ({ repo, local });
  const ctx = (r: ReturnType<typeof run>) => ({ run: r, scope: a.scope });

  test("the poll token for a repo the poller watches; then an App token read-only; then the env", async () => {
    const minted: unknown[] = [];
    const auth = {
      async mint(installationId: string, scope: unknown) {
        minted.push({ installationId, scope });
        return { token: "app-token-for-checks" };
      },
    };
    await bindRepo(db, a.scope, {
      forge: "github",
      owner: "acme",
      repo: "app",
      installationId: "55",
    });
    const get = createForgeToken({
      db,
      poll: {
        tokenFile: tokenFile("poll-token-value\n"),
        repos: [{ repo: "Acme/Web", org: "org-a", project: "app" }],
      },
      auth,
      envToken: "env-token-value",
    });
    // Watched by the poller (any case): its token, no mint.
    expect(await get(ctx(run("acme/web")))).toBe("poll-token-value");
    expect(minted).toHaveLength(0);
    // Not watched, bound through the App: an installation token, read only, no repo limit.
    expect(await get(ctx(run("acme/app")))).toEqual({
      token: "app-token-for-checks",
      publicActions: true,
    });
    expect(minted).toEqual([
      { installationId: "55", scope: { permissions: { metadata: "read", contents: "read" } } },
    ]);
    // Neither: the env token. A local run uses it too and never a poll or App token.
    expect(await get(ctx(run("other/thing")))).toBe("env-token-value");
    expect(await get(ctx(run("acme/web", true)))).toBe("env-token-value");
    expect(await get(ctx(run(null)))).toBe("env-token-value");
  });

  test("the poll token serves only the org and project the poll entry lands runs in", async () => {
    // seedWorld's tenant a is org "org-a", project "app".
    const file = tokenFile("poll-token-value");
    const get = (org: string | undefined, project: string | undefined) =>
      createForgeToken({
        db,
        poll: { tokenFile: file, repos: [{ repo: "acme/web", org, project }] },
        envToken: "env-token-value",
      });
    expect(
      await get("org-a", "app")({ run: { repo: "acme/web", local: false }, scope: a.scope }),
    ).toBe("poll-token-value");
    // The same repo bound in another org, or another project, does not borrow the token.
    expect(
      await get("org-b", "app")({ run: { repo: "acme/web", local: false }, scope: a.scope }),
    ).toBe("env-token-value");
    expect(
      await get("org-a", "other")({ run: { repo: "acme/web", local: false }, scope: a.scope }),
    ).toBe("env-token-value");
    // The defaults are the local org and project, which this tenant is not.
    expect(
      await get(undefined, undefined)({ run: { repo: "acme/web", local: false }, scope: a.scope }),
    ).toBe("env-token-value");
  });

  test("with nothing it is unauthenticated, and says so once", async () => {
    const logs: string[] = [];
    const get = createForgeToken({ db, log: (m) => logs.push(m) });
    expect(await get(ctx(run("acme/web")))).toBeUndefined();
    expect(await get(ctx(run("acme/web")))).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("unauthenticated");
  });

  test("a failing mint or an unreadable token file falls back instead of failing the job", async () => {
    await bindRepo(db, a.scope, {
      forge: "github",
      owner: "acme",
      repo: "app",
      installationId: "55",
    });
    const logs: string[] = [];
    const get = createForgeToken({
      db,
      poll: { tokenFile: join(tmp, "missing"), repos: [{ repo: "acme/web" }] },
      auth: {
        async mint() {
          throw new Error("HTTP 503");
        },
      },
      envToken: "env-token-value",
      log: (m) => logs.push(m),
    });
    expect(await get(ctx(run("acme/web")))).toBe("env-token-value");
    expect(await get(ctx(run("acme/app")))).toBe("env-token-value");
    expect(logs.join("\n")).not.toContain("env-token-value");
  });
});

describe("verdicts kept in the database", () => {
  test("a resolution is remembered across restarts until it ages out; shas and failures are not stored", async () => {
    let now = 1_000_000;
    let calls = 0;
    const base = async (_o: string, _r: string, ref: string) => {
      calls++;
      if (ref === "boom") throw new InfraError("GitHub is down");
      return SHA("1");
    };
    const make = () => cachedResolver({ db, scope: a.scope, base, now: () => now });
    expect(await make()("acme", "tool", "v1")).toBe(SHA("1"));
    // A restart: a new resolver, the same database. No second call.
    expect(await make()("acme", "tool", "v1")).toBe(SHA("1"));
    expect(calls).toBe(1);
    // Past the TTL it asks again.
    now += 6 * 60_000;
    await make()("acme", "tool", "v1");
    expect(calls).toBe(2);
    // A full sha is never resolved or stored; a failure is not remembered.
    await make()("acme", "tool", SHA("2"));
    await expect(make()("acme", "tool", "boom")).rejects.toBeInstanceOf(InfraError);
    await expect(make()("acme", "tool", "boom")).rejects.toBeInstanceOf(InfraError);
    expect(calls).toBe(5);
    expect(
      await getVerdict(db, a.scope, { kind: "resolve", repo: "acme/tool", ref: "boom" }, 1e12, now),
    ).toBeUndefined();
  });

  test("reachability: yes is immutable, no lasts only ten minutes, and it survives a restart", async () => {
    let now = 5_000_000;
    let calls = 0;
    let answer = true;
    const base = async () => (calls++, answer);
    const make = () => cachedReachability({ db, scope: a.scope, base, now: () => now });
    expect(await make()("acme", "tool", SHA("1"))).toBe(true);
    expect(await make()("acme", "tool", SHA("1"))).toBe(true);
    expect(calls).toBe(1);
    // A verified sha is never re-verified, however old (#621), and pruning keeps it.
    now += 30 * 86_400_000;
    await make()("acme", "tool", SHA("1"));
    expect(calls).toBe(1);

    answer = false;
    expect(await make()("acme", "tool", SHA("f"))).toBe(false);
    expect(await make()("acme", "tool", SHA("f"))).toBe(false);
    expect(calls).toBe(2);
    // Ten minutes on, a negative verdict is checked again, so a fixed situation is noticed.
    now += 11 * 60_000;
    answer = true;
    expect(await make()("acme", "tool", SHA("f"))).toBe(true);
    expect(calls).toBe(3);
    // Pruning (a write 30 days on) keeps the verified yes verdict.
    now += 30 * 86_400_000;
    await make()("acme", "tool", SHA("2"));
    expect(await make()("acme", "tool", SHA("1"))).toBe(true);
    expect(calls).toBe(4);
  });

  test("verdicts learned with a credential are kept apart from anonymous ones", async () => {
    let calls = 0;
    const base = async () => (calls++, SHA("1"));
    const anon = cachedResolver({ db, scope: a.scope, base });
    const authed = cachedResolver({ db, scope: a.scope, base, credentialed: true });
    await authed("acme", "tool", "v1");
    await authed("acme", "tool", "v1");
    expect(calls).toBe(1);
    // The anonymous path does not see it.
    await anon("acme", "tool", "v1");
    expect(calls).toBe(2);
    const reachAuthed = cachedReachability({
      db,
      scope: a.scope,
      base: async () => true,
      credentialed: true,
    });
    await reachAuthed("acme", "tool", SHA("1"));
    expect(
      await getVerdict(db, a.scope, { kind: "reach", repo: "acme/tool", sha: SHA("1") }, 1e15),
    ).toBeUndefined();
    expect(
      await getVerdict(db, a.scope, { kind: "reach_auth", repo: "acme/tool", sha: SHA("1") }, 1e15),
    ).toBeDefined();
  });

  test("verdicts are per project and per repo", async () => {
    const base = async () => true;
    await cachedReachability({ db, scope: a.scope, base })("acme", "tool", SHA("1"));
    expect(
      await getVerdict(db, a.scope, { kind: "reach", repo: "acme/tool", sha: SHA("1") }, 1e12),
    ).toBeDefined();
    expect(
      await getVerdict(db, a.scope, { kind: "reach", repo: "acme/other", sha: SHA("1") }, 1e12),
    ).toBeUndefined();
  });
});

describe("the worker's action resolution", () => {
  const world = new FakeWorld({ hostPaths: [tmp] });
  afterAll(() => world.dispose());
  const WORKFLOW = `name: ci
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: acme/tool@v1
`;
  async function nodeTarball(): Promise<Uint8Array> {
    const top = "x-y-abc123";
    const d = mkdtempSync(join(tmp, "t-"));
    mkdirSync(join(d, top), { recursive: true });
    writeFileSync(
      join(d, top, "action.yml"),
      "name: n\nruns:\n  using: node20\n  main: index.js\n",
    );
    return tarDirectory(d, [top]);
  }

  /** A GitHub API that records the Authorization of every call and can rate-limit. */
  function github(
    over: {
      limit?: { path: RegExp; times: number; headers: Record<string, string> };
      /** `owner/repo` names that are private: invisible (404) without a token, `private: true` with one. */
      priv?: string[];
    } = {},
  ) {
    const calls: { path: string; auth: string | null }[] = [];
    let limited = 0;
    const impl: SafeFetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, auth: new Headers(init?.headers).get("authorization") });
      if (over.limit && over.limit.path.test(url.pathname) && limited < over.limit.times) {
        limited++;
        return new Response("rate limited", { status: 403, headers: over.limit.headers });
      }
      const repoName = /^\/repos\/([^/]+\/[^/]+)/.exec(url.pathname)?.[1]?.toLowerCase();
      const isPrivate = repoName !== undefined && (over.priv ?? []).includes(repoName);
      const authed = new Headers(init?.headers).get("authorization") !== null;
      if (isPrivate && !authed) return new Response("not found", { status: 404 });
      if (url.pathname.endsWith("/commits/v1")) return new Response(SHA("c"));
      if (/\/compare\//.test(url.pathname)) return Response.json({ status: "identical" });
      if (/^\/repos\/[^/]+\/[^/]+$/.test(url.pathname)) {
        return Response.json({ default_branch: "main", private: isPrivate });
      }
      return new Response("unexpected", { status: 500 });
    };
    return { impl, calls };
  }

  /** Plans the job with the given runner options; the sandbox is made to fail right after. */
  async function plan(
    opts: Partial<Parameters<typeof createActRunner>[0]>,
    extra: {
      workflow?: string;
      run?: Record<string, unknown>;
      store?: Record<string, unknown>;
    } = {},
  ) {
    // The worker needs the project bound to the repo it fetches.
    if (!(await listRepos(db, a.scope)).some((r) => r.owner === "acme" && r.repo === "web")) {
      await bindRepo(db, a.scope, { forge: "github", owner: "acme", repo: "web" });
    }
    const base = world.provider();
    const provider = Object.assign(Object.create(base), {
      create: async () => {
        throw new InfraError("stop after planning");
      },
    });
    const runner = createActRunner({
      db,
      source: {
        checkout: async () => ({
          tarball: new Uint8Array(),
          readFile: (p: string) =>
            p === ".github/workflows/ci.yml" ? (extra.workflow ?? WORKFLOW) : undefined,
        }),
      },
      fetchAction: nodeTarball,
      planRoot: join(tmp, "root"),
      ...opts,
    });
    const noop = async () => {};
    return runner({
      attempt: { id: "att1", plan: null },
      job: { id: "job1", jobKey: "a", planned: null },
      run: {
        id: "run1",
        sha: SHA("a"),
        event: "push",
        ref: "refs/heads/main",
        workflowPath: ".github/workflows/ci.yml",
        repo: "acme/web",
        local: false,
        trust: null,
        plan: null,
        approval: null,
        ...extra.run,
      },
      scope: a.scope,
      provider,
      signal: new AbortController().signal,
      store: {
        setExec: noop,
        setPlan: noop,
        setTrustClass: noop,
        reset: noop,
        appendLog: noop,
        recordStep: noop,
        addCut: noop,
        ...extra.store,
      },
    } as unknown as AttemptContext);
  }

  test("resolution and the reachability check use the poll token, for the run's own repo", async () => {
    const gh = github();
    const forgeToken = createForgeToken({
      db,
      poll: {
        tokenFile: tokenFile("poll-token-value"),
        repos: [{ repo: "acme/web", org: "org-a", project: "app" }],
      },
    });
    await plan({ fetch: gh.impl, forgeToken }, { workflow: wf("acme/web@v1") });
    expect(gh.calls.length).toBeGreaterThanOrEqual(3);
    for (const c of gh.calls) expect(c.auth).toBe("Bearer poll-token-value");
  });

  test("with no credential the calls are unauthenticated (what the bug was)", async () => {
    const gh = github();
    await plan({ fetch: gh.impl });
    expect(gh.calls.length).toBeGreaterThanOrEqual(3);
    for (const c of gh.calls) expect(c.auth).toBeNull();
  });

  test("a restart re-verifies nothing: verdicts come from the database", async () => {
    const first = github();
    await plan({ fetch: first.impl });
    expect(first.calls.length).toBeGreaterThanOrEqual(3);
    // A new runner (a new process) with the same database makes no GitHub call at all.
    const second = github();
    await plan({ fetch: second.impl });
    expect(second.calls).toHaveLength(0);
  });

  test("a rate limit backs off as GitHub asks, then succeeds", async () => {
    const waits: number[] = [];
    const gh = github({
      limit: { path: /\/compare\//, times: 2, headers: { "retry-after": "3" } },
    });
    const out = await plan({
      fetch: gh.impl,
      backoff: { sleep: async (ms) => void waits.push(ms) },
    });
    // It got past planning (the sandbox then refuses, which is the stop we asked for).
    expect(out.reason).toContain("stop after planning");
    expect(waits).toEqual([4000, 4000]);
  });

  test("a primary limit waits for the reset; one that outlasts the budget is an infra error saying when", async () => {
    const now = 2_000_000_000_000;
    const reset = String(now / 1000 + 30);
    const waits: number[] = [];
    const short = github({
      limit: {
        path: /\/commits\/v1$/,
        times: 1,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset },
      },
    });
    const ok = await plan({
      fetch: short.impl,
      now: () => now,
      backoff: { now: () => now, sleep: async (ms) => void waits.push(ms) },
    });
    expect(ok.reason).toContain("stop after planning");
    expect(waits).toEqual([31_000]);

    const long = github({
      limit: {
        path: /\/commits\/v1$/,
        times: 99,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 3600) },
      },
    });
    const limited = await plan({
      fetch: long.impl,
      // The first run's verdicts are not reused here: this one must ask GitHub.
      verdictTtl: { resolveMs: 0, reachNoMs: 0 },
      now: () => now,
      backoff: { now: () => now, sleep: async () => {}, budgetMs: 120_000 },
    });
    // Not a failure: a transient infra kind that requeues the attempt after the reset (#621).
    expect(limited).toMatchObject({ state: "infra_error", infraKind: "github_rate_limited" });
    expect(limited.reason).toContain("rate limited");
    expect(limited.reason).toContain("wait budget");
    expect(limited.retryAfterMs).toBe(3_600_000 + 1000);
  });

  const wf = (uses: string) => `name: ci
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: ${uses}
`;
  const withToken = (token: string) => ({
    forgeToken: async () => token,
  });
  const tarballs: string[] = [];
  const spyTarball = async (repo: string) => {
    tarballs.push(repo);
    return nodeTarball();
  };
  const authedPaths = (calls: { path: string; auth: string | null }[]) =>
    calls.filter((c) => c.auth !== null).map((c) => c.path);

  test("seeded public and reachability verdicts plan with GitHub unreachable: no request at all (#1111)", async () => {
    const sha = SHA("d");
    await setActionPolicy(db, a.scope, { allowedOwners: ["trusted-org"] });
    await putVerdict(db, a.scope, {
      kind: "public",
      repo: "trusted-org/tool",
      sha: "",
      verdict: true,
    });
    await putVerdict(db, a.scope, {
      kind: "reach_auth",
      repo: "trusted-org/tool",
      sha,
      verdict: true,
    });
    const calls: string[] = [];
    const unreachable: SafeFetch = async (input) => {
      calls.push(String(input));
      throw new Error("getaddrinfo ENOTFOUND api.github.com");
    };
    const out = await plan(
      { fetch: unreachable, ...withToken("poll-token-value") },
      { workflow: wf(`trusted-org/tool@${sha}`) },
    );
    expect(out.reason).toContain("stop after planning");
    expect(calls).toEqual([]);
  });

  test("a private action a workflow names is resolved without any token and is just not found", async () => {
    const gh = github({ priv: ["secret-org/private-thing"] });
    // Even with a poll token AND an env-style token in hand, nothing is sent for it.
    const out = await plan(
      { fetch: gh.impl, ...withToken("poll-token-value"), fetchAction: spyTarball },
      { workflow: wf("secret-org/private-thing@v1") },
    );
    expect(out).toMatchObject({ state: "failure" });
    expect(out.reason).toContain("policy:");
    expect(out.reason).toContain("HTTP 404");
    expect(gh.calls.length).toBeGreaterThan(0);
    for (const c of gh.calls) expect(c.auth).toBeNull();
    expect(tarballs).toHaveLength(0);
  });

  test("the run's own repo uses the token", async () => {
    const gh = github();
    const out = await plan(
      { fetch: gh.impl, ...withToken("poll-token-value") },
      { workflow: wf("acme/web@v1") },
    );
    expect(out.reason).toContain("stop after planning");
    expect(gh.calls.length).toBeGreaterThanOrEqual(3);
    for (const c of gh.calls) expect(c.auth).toBe("Bearer poll-token-value");
  });

  test("an untrusted run never uses a token, not even for its own repo", async () => {
    const gh = github();
    // A pull_request run with no stored class is assessed untrusted_pr.
    const out = await plan(
      { fetch: gh.impl, ...withToken("poll-token-value") },
      { workflow: wf("acme/web@v1"), run: { event: "pull_request", ref: "refs/pull/1/head" } },
    );
    expect(out.reason).toContain("stop after planning");
    expect(gh.calls.length).toBeGreaterThanOrEqual(3);
    for (const c of gh.calls) expect(c.auth).toBeNull();
  });

  test("an allowlisted owner uses the token; a private repo of one is still refused", async () => {
    await setActionPolicy(db, a.scope, { allowedOwners: ["trusted-org"] });
    const open = github();
    const ok = await plan(
      { fetch: open.impl, ...withToken("poll-token-value") },
      { workflow: wf("trusted-org/tool@v1") },
    );
    expect(ok.reason).toContain("stop after planning");
    expect(authedPaths(open.calls).length).toBe(open.calls.length);
    // The privacy check itself ran with the token and found it public.
    expect(open.calls.some((c) => c.path === "/repos/trusted-org/tool")).toBe(true);

    const closed = github({ priv: ["trusted-org/hidden"] });
    tarballs.length = 0;
    const refused = await plan(
      { fetch: closed.impl, ...withToken("poll-token-value"), fetchAction: spyTarball },
      { workflow: wf("trusted-org/hidden@v1") },
    );
    expect(refused).toMatchObject({ state: "failure" });
    expect(refused.reason).toContain("action not available: trusted-org/hidden");
    expect(tarballs).toHaveLength(0);
    // A repo owned by anyone else is never given the token, allowlist or not.
    const other = github();
    await plan(
      { fetch: other.impl, ...withToken("poll-token-value") },
      { workflow: wf("stranger/tool@v1") },
    ).catch(() => {});
    expect(authedPaths(other.calls)).toEqual([]);
  });

  describe("an App installation token (#621)", () => {
    // Built at runtime, so no token-shaped literal sits in the repository.
    const MARKER = `ghs_${"Z9".repeat(12)}`;
    const mintLog: { installationId: string; scope: unknown }[] = [];
    const auth = {
      async mint(installationId: string, scope: unknown) {
        mintLog.push({ installationId, scope });
        return { token: MARKER };
      },
    };
    const bound = async () => {
      if (!(await listRepos(db, a.scope)).some((r) => r.owner === "acme" && r.repo === "web")) {
        await bindRepo(db, a.scope, {
          forge: "github",
          owner: "acme",
          repo: "web",
          installationId: "55",
        });
      }
    };
    const forgeOf = () => createForgeToken({ db, auth });
    beforeEach(() => {
      mintLog.length = 0;
    });

    test("a bound repo resolves and verifies a public third-party action with the installation token", async () => {
      await bound();
      const gh = github();
      const out = await plan(
        { fetch: gh.impl, forgeToken: forgeOf() },
        { workflow: wf("stranger/tool@v1") },
      );
      expect(out.reason).toContain("stop after planning");
      // The visibility check, the tag resolution and the reachability check: all authenticated.
      expect(gh.calls.length).toBeGreaterThanOrEqual(3);
      for (const c of gh.calls) expect(c.auth).toBe(`Bearer ${MARKER}`);
      expect(gh.calls.some((c) => c.path === "/repos/stranger/tool")).toBe(true);
      // Least privilege, and not limited to one repository.
      expect(mintLog[0]).toEqual({
        installationId: "55",
        scope: { permissions: { metadata: "read", contents: "read" } },
      });
    });

    test("a private repo is still refused with the installation token (fails closed)", async () => {
      await bound();
      const gh = github({ priv: ["stranger/hidden"] });
      tarballs.length = 0;
      const out = await plan(
        { fetch: gh.impl, forgeToken: forgeOf(), fetchAction: spyTarball },
        { workflow: wf("stranger/hidden@v1") },
      );
      expect(out).toMatchObject({ state: "failure" });
      expect(out.reason).toContain("action not available: stranger/hidden");
      expect(tarballs).toHaveLength(0);
    });

    test("a second run of the same pinned sha makes zero GitHub calls", async () => {
      await bound();
      const first = github();
      const pinned = wf(`stranger/tool@${SHA("c")}`);
      await plan({ fetch: first.impl, forgeToken: forgeOf() }, { workflow: pinned });
      expect(first.calls.length).toBeGreaterThanOrEqual(2);
      // A new runner (a restart), the same database: nothing is asked of GitHub.
      const second = github();
      const out = await plan({ fetch: second.impl, forgeToken: forgeOf() }, { workflow: pinned });
      expect(out.reason).toContain("stop after planning");
      expect(second.calls).toHaveLength(0);
    });

    test("a rate limit past the budget requeues (not a failure) and the retry after the reset passes", async () => {
      await bound();
      const now = 2_000_000_000_000;
      const long = github({
        limit: {
          path: /\/commits\/v1$/,
          times: 99,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 1100) },
        },
      });
      const limited = await plan(
        {
          fetch: long.impl,
          forgeToken: forgeOf(),
          now: () => now,
          backoff: { now: () => now, sleep: async () => {}, budgetMs: 120_000 },
        },
        { workflow: wf("stranger/tool@v1") },
      );
      expect(limited).toMatchObject({ state: "infra_error", infraKind: "github_rate_limited" });
      expect(limited.retryAfterMs).toBeGreaterThanOrEqual(1_100_000);
      expect(isRetryableInfra("github_rate_limited", "protected")).toBe(true);
      expect(INFRA_KINDS.github_rate_limited).toMatchObject({ transient: true, beforeSteps: true });
      // After the reset the limit is gone: the retry plans.
      const retry = github();
      const out = await plan(
        { fetch: retry.impl, forgeToken: forgeOf() },
        { workflow: wf("stranger/tool@v1") },
      );
      expect(out.reason).toContain("stop after planning");
    });

    test("an unbound public repo still resolves anonymously", async () => {
      // No installation for this repo: the App is configured, but nothing is minted.
      const gh = github();
      const out = await plan(
        { fetch: gh.impl, forgeToken: forgeOf() },
        { workflow: wf("stranger/tool@v1") },
      );
      expect(out.reason).toContain("stop after planning");
      expect(mintLog).toHaveLength(0);
      for (const c of gh.calls) expect(c.auth).toBeNull();
    });

    test("an untrusted run never uses it", async () => {
      await bound();
      const gh = github();
      await plan(
        { fetch: gh.impl, forgeToken: forgeOf() },
        {
          workflow: wf("stranger/tool@v1"),
          run: { event: "pull_request", ref: "refs/pull/1/head" },
        },
      );
      for (const c of gh.calls) expect(c.auth).toBeNull();
    });

    test("the token reaches neither the stored plan, the job log nor the output", async () => {
      await bound();
      const gh = github();
      const seen: string[] = [];
      const outLog: string[] = [];
      const out = await plan(
        {
          fetch: gh.impl,
          forgeToken: forgeOf(),
          out: (_k: string, t: string) => void outLog.push(t),
        },
        {
          workflow: wf("stranger/tool@v1"),
          store: {
            setPlan: async (p: string) => void seen.push(p),
            appendLog: async (_o: number, b: Uint8Array) =>
              void seen.push(new TextDecoder().decode(b)),
          },
        },
      );
      expect(gh.calls.some((c) => c.auth === `Bearer ${MARKER}`)).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      for (const s of [...seen, ...outLog, JSON.stringify(out)]) expect(s).not.toContain(MARKER);
    });
  });

  test("an unauthenticated run still resolves public actions of any owner", async () => {
    const gh = github();
    const out = await plan({ fetch: gh.impl }, { workflow: wf("stranger/tool@v1") });
    expect(out.reason).toContain("stop after planning");
  });

  test("a cache hit cannot skip the privacy check, and an anonymous path never sees a credentialed verdict", async () => {
    await setActionPolicy(db, a.scope, { allowedOwners: ["trusted-org"] });
    const priv: string[] = [];
    const gh = github({ priv });
    // A trusted run resolves a public action of an allowlisted owner with the token: cached.
    const first = await plan(
      { fetch: gh.impl, ...withToken("poll-token-value") },
      { workflow: wf("trusted-org/tool@v1") },
    );
    expect(first.reason).toContain("stop after planning");
    expect(
      await getVerdict(
        db,
        a.scope,
        { kind: "resolve_auth", repo: "trusted-org/tool", ref: "v1" },
        1e15,
      ),
    ).toBeDefined();
    expect(
      await getVerdict(db, a.scope, { kind: "resolve", repo: "trusted-org/tool", ref: "v1" }, 1e15),
    ).toBeUndefined();

    // The repo is made private. The same trusted run again: the cache is warm, and it is
    // still refused, because the privacy check sits outside the cache.
    priv.push("trusted-org/tool");
    // (Past the short window in which "public" is remembered; see the public-answer TTL.)
    const second = await plan(
      { fetch: gh.impl, ...withToken("poll-token-value"), now: () => Date.now() + 25 * 3_600_000 },
      { workflow: wf("trusted-org/tool@v1") },
    );
    expect(second).toMatchObject({ state: "failure" });
    expect(second.reason).toContain("action not available: trusted-org/tool");

    // An untrusted run takes the anonymous path: it does not see the credentialed verdict, asks
    // GitHub with no token, and gets a plain not-found.
    const before = gh.calls.length;
    const untrusted = await plan(
      { fetch: gh.impl, ...withToken("poll-token-value") },
      {
        workflow: wf("trusted-org/tool@v1"),
        run: { event: "pull_request", ref: "refs/pull/1/head" },
      },
    );
    expect(untrusted).toMatchObject({ state: "failure" });
    expect(untrusted.reason).toContain("HTTP 404");
    const fresh = gh.calls.slice(before);
    expect(fresh.length).toBeGreaterThan(0);
    for (const c of fresh) expect(c.auth).toBeNull();
  });
});

describe("the privacy check fails closed", () => {
  const owner = { token: "poll-token-value", ownRepo: "acme/web", allowedOwners: ["trusted-org"] };
  const make = (respond: () => Response | Promise<Response>) => {
    let calls = 0;
    const waits: number[] = [];
    const creds = actionCredentials({
      ...owner,
      untrusted: false,
      backoff: createBackoff({ sleep: async () => {} }),
      retrySleep: async (ms) => void waits.push(ms),
      fetch: async () => (calls++, respond()),
    });
    return { creds, calls: () => calls, waits };
  };
  const ask = (c: ReturnType<typeof make>) => c.creds.assertPublic("trusted-org", "tool");

  test("a network error that clears is retried with a bounded wait, then passes (#1111)", async () => {
    let n = 0;
    const c = make(() => {
      if (++n <= 2) throw new Error("ECONNRESET");
      return Response.json({ private: false });
    });
    await ask(c);
    expect(c.calls()).toBe(3);
    expect(c.waits).toEqual([...PUBLIC_CHECK_DELAYS_MS]);
  });

  test("a permanent network error ends as the same infra_error after 3 attempts (#1111)", async () => {
    const c = make(() => {
      throw new Error("ECONNRESET");
    });
    const e = await ask(c).catch((x) => x);
    expect(e).toBeInstanceOf(InfraError);
    expect(e.message).toBe("checking whether trusted-org/tool is public: cannot reach GitHub");
    expect(c.calls()).toBe(3);
  });

  test("only a 200 that says private: false passes", async () => {
    const ok = make(() => Response.json({ private: false }));
    await ask(ok);
    // Recorded as checked: not asked again.
    await ask(ok);
    expect(ok.calls()).toBe(1);
  });

  test("private, missing, malformed and every error status refuse; 404 is not-found", async () => {
    const policy = make(() => Response.json({ private: true }));
    await expect(ask(policy)).rejects.toBeInstanceOf(PlanError);
    const notFound = make(() => new Response("no", { status: 404 }));
    const nf = await ask(notFound).catch((e) => e);
    expect(nf).toBeInstanceOf(PlanError);
    // Private and missing say the same thing: no oracle for which private repos exist.
    const pr = await ask(policy).catch((e) => e);
    expect(nf.message).toBe(pr.message);
    expect(nf.message).toBe("action not available: trusted-org/tool");
    for (const body of [{}, { private: "false" }, { private: null }, []]) {
      const c = make(() => Response.json(body));
      expect(await ask(c).catch((e) => e)).toBeInstanceOf(InfraError);
    }
    const garbled = make(() => new Response("<html>", { status: 200 }));
    expect(await ask(garbled).catch((e) => e)).toBeInstanceOf(InfraError);
    for (const status of [401, 403, 500, 502, 503]) {
      const c = make(() => new Response("x", { status }));
      expect(await ask(c).catch((e) => e)).toBeInstanceOf(InfraError);
    }
  });

  test("a failed check is not recorded: the next call asks again", async () => {
    let n = 0;
    const c = make(() =>
      ++n === 1 ? new Response("x", { status: 503 }) : Response.json({ private: false }),
    );
    await expect(ask(c)).rejects.toBeInstanceOf(InfraError);
    await ask(c);
    expect(c.calls()).toBe(2);
    await ask(c);
    expect(c.calls()).toBe(2);
  });

  test("the run's own repo and a repo with no token need no check", async () => {
    const c = make(() => new Response("x", { status: 500 }));
    await c.creds.assertPublic("acme", "web");
    await c.creds.assertPublic("stranger", "tool");
    expect(c.calls()).toBe(0);
  });
});

describe("the public answer is cached for a day and survives a GitHub outage (#889)", () => {
  const H = 3_600_000;
  const T0 = 1_000_000_000_000;
  const setup = (respond: () => Response | Promise<Response>, ageMs: number | undefined) => {
    let calls = 0;
    let t = T0;
    let entry: { checkedAt: number } | undefined =
      ageMs === undefined ? undefined : { checkedAt: T0 - ageMs };
    const stale: string[] = [];
    const before = publicStaleUseCount();
    const creds = actionCredentials({
      token: "poll-token-value",
      ownRepo: "acme/web",
      allowedOwners: ["trusted-org"],
      untrusted: false,
      backoff: createBackoff({ sleep: async () => {} }),
      retrySleep: async () => {},
      now: () => t,
      onStalePublic: (r) => stale.push(r),
      publicCache: {
        get: async () => entry,
        put: async () => void (entry = { checkedAt: t }),
        drop: async () => void (entry = undefined),
      },
      fetch: async () => (calls++, respond()),
    });
    return {
      ask: () => creds.assertPublic("trusted-org", "tool"),
      calls: () => calls,
      entry: () => entry,
      stale,
      uses: () => publicStaleUseCount() - before,
    };
  };
  const down = (): Response => {
    throw new Error("ECONNRESET");
  };

  test("an answer younger than the TTL makes no GitHub call", async () => {
    const c = setup(() => Response.json({ private: false }), 23 * H);
    await c.ask();
    expect(c.calls()).toBe(0);
  });

  test("a network error or a 5xx with a stale pass under 7 days proceeds and counts", async () => {
    const net = setup(down, 3 * 86_400_000);
    await net.ask();
    expect(net.uses()).toBe(1);
    expect(net.stale).toEqual(["trusted-org/tool"]);
    const five = setup(() => new Response("x", { status: 503 }), 25 * H);
    await five.ask();
    expect(five.uses()).toBe(1);
  });

  test("a pass older than 7 days is not used", async () => {
    const c = setup(down, 8 * 86_400_000);
    expect(await c.ask().catch((e) => e)).toBeInstanceOf(InfraError);
    expect(c.uses()).toBe(0);
  });

  test("a network error with no entry fails closed with the same infra_error", async () => {
    const c = setup(down, undefined);
    const e = await c.ask().catch((x) => x);
    expect(e).toBeInstanceOf(InfraError);
    expect(e.message).toBe("checking whether trusted-org/tool is public: cannot reach GitHub");
    expect(c.uses()).toBe(0);
  });

  test("a 404 or a private answer refuses and clears the entry; a 4xx does not use it", async () => {
    const nf = setup(() => new Response("no", { status: 404 }), 25 * H);
    expect(await nf.ask().catch((e) => e)).toBeInstanceOf(PlanError);
    expect(nf.entry()).toBeUndefined();
    const priv = setup(() => Response.json({ private: true }), 25 * H);
    expect(await priv.ask().catch((e) => e)).toBeInstanceOf(PlanError);
    expect(priv.entry()).toBeUndefined();
    const denied = setup(() => new Response("x", { status: 403 }), 25 * H);
    expect(await denied.ask().catch((e) => e)).toBeInstanceOf(InfraError);
    expect(denied.uses()).toBe(0);
  });
});
