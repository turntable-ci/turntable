// `on: schedule` through the poller (#823): a due tick runs once on the default branch tip with
// event `schedule` and `github.event.schedule`, as a protected run; a restart after downtime runs
// one catch-up; the hourly cap and the per-project `schedules` setting apply.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Db,
  ensureLocalTenant,
  listRuns,
  markPollSkipped,
  openDatabase,
  putStoredSetting,
  type Scope,
} from "../src/db";
import { pollSeen } from "../src/db/schema";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { resetScheduleCronCache, setScheduleCronCacheMax } from "../src/poll/ingest";
import { parseTrust } from "../src/db/repos";
import { buildActEvent } from "../src/run/act-event";
import { makeGithub } from "./github-stub";

const WORKFLOW = `name: Nightly
on:
  schedule:
    - cron: '30 2 * * *'
jobs:
  full:
    runs-on: ubuntu-latest
    steps:
      - run: echo full
`;
const at = (iso: string): number => Date.parse(iso);

let db: Db;
let scope: Required<Scope>;
let now = 0;

beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
});

const poll = (max = 1000, yaml = WORKFLOW, intervalSeconds = 60) => {
  const gh = makeGithub("acme/web");
  gh.state.files.set("*", yaml);
  const cfg = pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode: "off",
        maxRunsPerHour: max,
        intervalSeconds,
      },
    ],
  });
  return pollRepo(
    {
      db,
      github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
      provider: "docker",
      now: () => now,
    },
    cfg.repos[0]!,
  );
};
const schedRuns = async () => (await listRuns(db, scope)).filter((r) => r.event === "schedule");

describe("scheduled runs", () => {
  test("a due tick runs once, protected, on the default branch tip", async () => {
    now = at("2026-03-10T02:29:00Z");
    expect((await poll()).created).toHaveLength(0); // first sight: baseline only
    now = at("2026-03-10T02:31:00Z");
    const out = await poll();
    expect(out.created).toHaveLength(1);
    const [run] = await schedRuns();
    expect(run?.sha).toBe("a".repeat(40));
    expect(run?.ref).toBe("refs/heads/main");
    expect(parseTrust({ trust: run?.trust ?? null })?.class).toBe("protected");
    expect(JSON.parse(run?.plan ?? "{}").github.event.schedule).toBe("30 2 * * *");
    // The job's own event file carries it too, so `${{ github.event.schedule }}` renders.
    expect(
      buildActEvent({
        event: "schedule",
        ref: run?.ref ?? "",
        sha: run?.sha ?? null,
        repo: "acme/web",
        prNumber: null,
        headBranch: "main",
        plan: run?.plan ?? null,
      }),
    ).toMatchObject({
      schedule: "30 2 * * *",
      repository: { full_name: "acme/web", default_branch: "main" },
    });
    // The same tick never runs twice, and the next one is not due yet.
    now = at("2026-03-10T02:40:00Z");
    expect((await poll()).created).toHaveLength(0);
    now = at("2026-03-10T23:00:00Z");
    expect((await poll()).created).toHaveLength(0);
    expect(await schedRuns()).toHaveLength(1);
  });

  test("boot catch-up: days of missed ticks make one run, and a restart does not refire", async () => {
    now = at("2026-03-01T01:00:00Z");
    await poll(); // baseline
    now = at("2026-03-01T02:31:00Z");
    await poll();
    now = at("2026-03-05T12:00:00Z"); // down for days
    expect((await poll()).created).toHaveLength(1);
    expect((await poll()).created).toHaveLength(0); // "restart": state is in the database
    const runs = await schedRuns();
    expect(runs).toHaveLength(2);
  });

  test("a workflow first seen long after its tick does not run", async () => {
    now = at("2026-03-10T09:00:00Z");
    expect((await poll()).created).toHaveLength(0);
    now = at("2026-03-10T09:01:00Z");
    expect((await poll()).created).toHaveLength(0);
  });

  test("an hourly cron fires every hour at a 1800 s interval", async () => {
    const hourly = WORKFLOW.replace("30 2 * * *", "0 * * * *");
    const start = at("2026-03-10T00:10:00Z");
    for (let i = 0; i <= 6; i++) {
      now = start + i * 1800_000; // to 03:10
      await poll(1000, hourly, 1800);
    }
    expect(await schedRuns()).toHaveLength(3); // 01:00, 02:00, 03:00
  });

  test("a daily cron fires daily at a 3600 s interval", async () => {
    const start = at("2026-04-01T00:00:00Z");
    for (let h = 0; h <= 50; h++) {
      now = start + h * 3_600_000; // to 04-03 02:00
      await poll(1000, WORKFLOW, 3600);
    }
    expect(await schedRuns()).toHaveLength(2); // 04-01 02:30 and 04-02 02:30
  });

  test("schedule markers are pruned past the cap window", async () => {
    const every = WORKFLOW.replace("30 2 * * *", "*/10 * * * *");
    now = at("2026-03-10T00:00:00Z");
    await poll(1000, every);
    for (let i = 1; i <= 24; i++) {
      now = at("2026-03-10T00:00:00Z") + i * 600_000 + 1000; // four hours
      await poll(1000, every);
    }
    const rows = await db.run((h) => h.orm.select().from(pollSeen));
    const sched = rows.filter((r) => r.event.startsWith("schedule"));
    // 24 ticks fired; only the baseline, the latest and those inside the one hour cap window stay.
    expect(await schedRuns()).toHaveLength(24);
    expect(sched.length).toBeLessThanOrEqual(8);
    expect(sched.some((r) => r.event === "schedule-baseline")).toBe(true);
  });

  test("scheduled runs count under maxRunsPerHour", async () => {
    // Two schedules of one workflow an hour apart: with a cap of 1 the second is refused.
    const two = WORKFLOW.replace(
      "- cron: '30 2 * * *'",
      "- cron: '30 2 * * *'\n    - cron: '10 3 * * *'",
    );
    now = at("2026-03-10T02:29:00Z");
    await poll(1, two);
    now = at("2026-03-10T02:31:00Z");
    expect((await poll(1, two)).created).toHaveLength(1);
    now = at("2026-03-10T03:11:00Z");
    const out = await poll(1, two);
    expect(out.created).toHaveLength(0);
    expect(out.refused.some((r) => r.reason === "hourly run cap reached")).toBe(true);
    // The refused tick is dropped, not retried: once the cap frees it does not run late.
    now = at("2026-03-10T03:40:00Z");
    expect((await poll(1, two)).created).toHaveLength(0);
    expect(await schedRuns()).toHaveLength(1);
  });

  test("skipped push markers of a push-less workflow do not starve its tick (#848)", async () => {
    now = at("2026-03-10T02:00:00Z");
    for (let i = 0; i < 5; i++) {
      await markPollSkipped(db, scope, {
        repo: "acme/web",
        workflowPath: ".github/workflows/ci.yml",
        event: "push",
        sha: (i + 1).toString(16).padStart(40, "0"),
        now: now + i * 1000,
      });
    }
    now = at("2026-03-10T02:29:00Z");
    await poll(4);
    now = at("2026-03-10T02:31:00Z");
    const out = await poll(4);
    expect(out.created).toHaveLength(1);
    expect(out.refused.map((r) => r.reason)).not.toContain("hourly run cap reached");
  });

  test("the project setting `schedules: off` stops them", async () => {
    await putStoredSetting(
      db,
      { kind: "project", id: scope.projectId, orgId: scope.orgId },
      "schedules",
      "off",
      "test",
      Date.now(),
    );
    now = at("2026-03-10T02:00:00Z");
    await poll();
    now = at("2026-03-10T02:31:00Z");
    expect((await poll()).created).toHaveLength(0);
  });

  test("a failed workflow read skips the schedule and never throws out of the poll", async () => {
    const gh = makeGithub("acme/web");
    gh.state.files.set("*", WORKFLOW);
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          prMode: "off",
        },
      ],
    });
    const logs: string[] = [];
    const failing = (async (url: string, init?: RequestInit) => {
      if (url.includes("/contents/")) return new Response("bad gateway", { status: 502 });
      return gh.fetch(url, init);
    }) as typeof gh.fetch;
    const deps = (f: typeof gh.fetch) => ({
      db,
      github: new GithubClient({ fetch: f, baseUrl: "https://api.github.com" }),
      provider: "docker",
      now: () => now,
      log: (m: string) => logs.push(m),
    });
    // The first poll sees the head (and its push) and the schedule baseline; the second finds the
    // push seen and reads nothing for it, so the only workflow read left is the schedule's.
    now = at("2026-03-10T02:00:00Z");
    await pollRepo(deps(gh.fetch), cfg.repos[0]!);
    now = at("2026-03-10T02:31:00Z");
    resetScheduleCronCache(db); // as after a restart: nothing cached
    const out = await pollRepo(
      {
        db,
        github: new GithubClient({ fetch: failing, baseUrl: "https://api.github.com" }),
        provider: "docker",
        now: () => now,
        log: (m) => logs.push(m),
      },
      cfg.repos[0]!,
    );
    expect(out.created).toHaveLength(0);
    expect(logs.some((m) => m.includes("for schedules"))).toBe(true);
  });

  test("a failed schedule read does not fail the push candidate's planning read", async () => {
    const gh = makeGithub("acme/web");
    gh.state.files.set("*", WORKFLOW.replace("on:\n  schedule:", "on:\n  push:\n  schedule:"));
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          prMode: "off",
        },
      ],
    });
    const logs: string[] = [];
    let failed = false;
    const flaky = (async (url: string, init?: RequestInit) => {
      if (url.includes("/contents/") && !failed) {
        failed = true;
        return new Response("bad gateway", { status: 502 });
      }
      return gh.fetch(url, init);
    }) as typeof gh.fetch;
    now = at("2026-03-10T02:00:00Z");
    const out = await pollRepo(
      {
        db,
        github: new GithubClient({ fetch: flaky, baseUrl: "https://api.github.com" }),
        provider: "docker",
        now: () => now,
        log: (m) => logs.push(m),
      },
      cfg.repos[0]!,
    );
    expect(failed).toBe(true);
    expect(logs.some((m) => m.includes("for schedules"))).toBe(true);
    expect(out.created).toHaveLength(1);
  });
});

describe("steady-state request cost", () => {
  test("a poll with an unchanged head makes no workflow read after the first", async () => {
    const gh = makeGithub("acme/web");
    gh.state.files.set("*", WORKFLOW);
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          prMode: "off",
        },
      ],
    });
    const deps = {
      db,
      github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
      provider: "docker",
      now: () => now,
    };
    const reads = () => gh.state.calls.filter((c) => c.path.includes("/contents/")).length;
    now = at("2026-03-10T02:00:00Z");
    await pollRepo(deps, cfg.repos[0]!);
    now = at("2026-03-10T02:01:00Z");
    await pollRepo(deps, cfg.repos[0]!);
    const before = reads();
    now = at("2026-03-10T02:02:00Z");
    await pollRepo(deps, cfg.repos[0]!);
    expect(reads()).toBe(before);
    // A new default branch sha costs one workflow read, once.
    gh.state.head = { ...gh.state.head, sha: "b".repeat(40) };
    now = at("2026-03-10T02:03:00Z");
    await pollRepo(deps, cfg.repos[0]!);
    const afterNew = reads();
    now = at("2026-03-10T02:04:00Z");
    await pollRepo(deps, cfg.repos[0]!);
    expect(reads()).toBe(afterNew);
  });
});

describe("schedule follow-ups (#825)", () => {
  const mk = (workflow: string) => {
    const gh = makeGithub("acme/web");
    gh.state.files.set("*", WORKFLOW);
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [{ repo: "acme/web", workflow, defaultBranch: "main", prMode: "off" }],
    });
    const deps = {
      db,
      github: new GithubClient({ fetch: gh.fetch, baseUrl: "https://api.github.com" }),
      provider: "docker",
      now: () => now,
    };
    const reads = () => gh.state.calls.filter((c) => c.path.includes("/contents/")).length;
    return { run: () => pollRepo(deps, cfg.repos[0]!), reads };
  };

  test("a moved default branch reads the workflow file once per poll", async () => {
    const { run, reads } = mk(".github/workflows/ci.yml");
    now = at("2026-03-10T02:00:00Z");
    await run();
    expect(reads()).toBe(1);
  });

  test("the cron cache is LRU: a hit is refreshed, the least recently used is evicted", async () => {
    const old = setScheduleCronCacheMax(2);
    try {
      resetScheduleCronCache(db);
      const a = mk(".github/workflows/ci.yml");
      const b = mk(".github/workflows/ci-b.yml");
      const c = mk(".github/workflows/ci-c.yml");
      now = at("2026-03-10T02:00:00Z");
      // Three polls each reach the steady state (the push candidate is marked seen), so only
      // the schedule's cron cache decides whether a poll reads the workflow.
      for (const x of [a, a, a, b, b, b]) {
        now += 60_000;
        await x.run();
      }
      now += 60_000;
      await a.run(); // hit: a is now the newest
      now += 60_000;
      await c.run(); // full: evicts b, not a
      const cost = async (x: ReturnType<typeof mk>): Promise<number> => {
        const before = x.reads();
        now += 60_000;
        await x.run();
        return x.reads() - before;
      };
      expect(await cost(a)).toBe(0);
      expect(await cost(b)).toBe(1);
    } finally {
      setScheduleCronCacheMax(old);
    }
  });
});
