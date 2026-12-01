import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureInstance, openDatabase } from "../src/db";
import { observeCheckRuns, StatusCollector } from "../src/status/collector";
import { parseGithubIncidents, recordGithubIncidents } from "../src/status/github-incidents";
import { createStatusHandler } from "../src/status/http";
import { BUCKET_MS, p95Ms, StatusStore } from "../src/status/record";
import { buildStatus } from "../src/status/view";

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);

describe("status record", () => {
  test("p95 is the upper bound of the bucket holding it", () => {
    const s = new StatusStore({ now: () => T0 });
    for (let i = 0; i < 95; i++) s.jobStarted(200, T0);
    for (let i = 0; i < 5; i++) s.jobStarted(20_000, T0);
    expect(p95Ms(s.day("2026-11-20")!.q)).toBe(250);
    s.jobStarted(20_000, T0);
    s.jobStarted(20_000, T0);
    expect(p95Ms(s.day("2026-11-20")!.q)).toBe(30_000);
    expect(p95Ms(new StatusStore().window(0, 1).q)).toBeNull();
  });

  test("90 days, oldest first, with availability per day", () => {
    const s = new StatusStore({ now: () => T0 });
    s.observe("api", true, T0 - 86_400_000);
    s.observe("api", false, T0 - 86_400_000);
    const v = buildStatus(s, T0);
    expect(v.days).toHaveLength(90);
    expect(v.days[89]!.date).toBe("2026-11-20");
    expect(v.days[88]!.availability.api).toBe(50);
    expect(v.days[0]!.overall).toBeNull();
    expect(v.current.api).toBe("no_data");
  });

  test("current state comes from the last 15 minutes", () => {
    const s = new StatusStore({ now: () => T0 });
    s.observe("api", true, T0 - 60_000);
    s.observe("ingest", false, T0 - 60_000);
    s.observe("scheduling", true, T0 - 3 * 3_600_000);
    const v = buildStatus(s, T0);
    expect(v.current.api).toBe("operational");
    expect(v.current.ingest).toBe("outage");
    expect(v.current.scheduling).toBe("no_data");
  });

  test("persists to a file and reloads", () => {
    const dir = mkdtempSync(join(tmpdir(), "status-"));
    try {
      const file = join(dir, "nested", "record.json");
      const a = new StatusStore({ file, now: () => T0 });
      a.observe("api", true, T0);
      a.flush();
      const b = new StatusStore({ file, now: () => T0 });
      expect(b.day("2026-11-20")!.c.api).toEqual([1, 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prune drops fine buckets older than a week", () => {
    const s = new StatusStore({ now: () => T0 });
    s.observe("api", true, T0 - 8 * 86_400_000);
    s.observe("api", true, T0);
    s.prune();
    expect(s.window(0, T0 - 7 * 86_400_000).c.api).toBeUndefined();
    expect(s.window(T0 - BUCKET_MS, T0 + BUCKET_MS).c.api).toEqual([1, 1]);
  });
});

const FEED = {
  incidents: [
    {
      id: "abc123",
      name: "Disruption with GitHub Actions",
      impact: "major",
      created_at: new Date(T0).toISOString(),
      resolved_at: new Date(T0 + 3_600_000).toISOString(),
      components: [{ name: "Actions" }],
    },
    {
      id: "zzz",
      name: "Git operations",
      impact: "minor",
      created_at: new Date(T0).toISOString(),
      components: [{ name: "Git Operations" }],
    },
    { id: "bad id!", created_at: "x", components: [{ name: "Actions" }] },
  ],
};

describe("github incident window", () => {
  test("only Actions incidents with sane ids are parsed", () => {
    const got = parseGithubIncidents(FEED);
    expect(got.map((i) => i.id)).toEqual(["abc123"]);
    expect(parseGithubIncidents(null)).toEqual([]);
  });

  test("an incident records what Turntable did inside the window", async () => {
    const s = new StatusStore({ now: () => T0 + 2 * 3_600_000 });
    s.jobStarted(1000, T0 + 600_000);
    s.jobStarted(1000, T0 + 1_200_000);
    s.checkPosted(true, T0 + 1_200_000);
    s.checkPosted(true, T0 + 1_300_000);
    s.checkPosted(false, T0 + 1_400_000);
    s.jobStarted(1000, T0 + 5 * 3_600_000); // outside the window
    const n = await recordGithubIncidents(
      s,
      async () => new Response(JSON.stringify(FEED), { status: 200 }),
    );
    expect(n).toBe(1);
    const [i] = s.incidents();
    expect(i!.behaviour).toMatchObject({
      jobsStarted: 2,
      checksPosted: 2,
      checksAttempted: 3,
      runsKeptStarting: true,
      checksKeptPosting: false,
    });
    // Frozen once resolved: later traffic does not rewrite it.
    s.jobStarted(1000, T0 + 1_500_000);
    await recordGithubIncidents(s, async () => new Response(JSON.stringify(FEED)));
    expect(s.incidents()[0]!.behaviour!.jobsStarted).toBe(2);
  });

  test("a feed error throws and records nothing", async () => {
    const s = new StatusStore();
    await expect(
      recordGithubIncidents(s, async () => new Response("x", { status: 503 })),
    ).rejects.toThrow();
    expect(s.incidents()).toEqual([]);
  });
});

describe("public routes", () => {
  const s = new StatusStore({ now: () => T0 });
  s.observe("api", true, T0);
  s.jobStarted(300, T0);
  s.upsertIncident({
    id: "abc123",
    name: "<script>x</script>",
    impact: "major",
    startedAt: T0 - 600_000,
    resolvedAt: T0 + 100,
  });
  const h = createStatusHandler(s, () => T0);

  test("/status.json exports the record", async () => {
    const res = (await h.handle(new Request("http://x/status.json")))!;
    expect(res.headers.get("content-type")).toContain("application/json");
    const j = (await res.json()) as ReturnType<typeof buildStatus>;
    expect(j.schema).toBe("turntable.status.v1");
    expect(j.days).toHaveLength(90);
    expect(j.incidents[0]!.behaviour).not.toBeNull();
  });

  test("/status renders state, 90 days and escapes incident names", async () => {
    const res = (await h.handle(new Request("http://x/status")))!;
    const html = await res.text();
    expect(html).toContain("Current state");
    expect(html).toContain("Operational");
    expect(html.match(/<tr><td>20\d\d-/g)).toHaveLength(90);
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;script&gt;");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  test("other paths and methods", async () => {
    expect(await h.handle(new Request("http://x/other"))).toBeUndefined();
    expect((await h.handle(new Request("http://x/status", { method: "POST" })))!.status).toBe(405);
  });
});

describe("check posting observation", () => {
  test("counts successes and failures and rethrows", async () => {
    const s = new StatusStore({ now: () => T0 });
    let fail = false;
    const api = observeCheckRuns(
      {
        create: async () => {
          if (fail) throw new Error("boom");
          return "1";
        },
        update: async () => {},
        findByExternalId: async () => undefined,
      },
      s,
    );
    await api.create("t", "o/r", {} as never);
    fail = true;
    await expect(api.create("t", "o/r", {} as never)).rejects.toThrow("boom");
    const t = s.window(0, Date.now() + BUCKET_MS * 2);
    expect(t.checks).toEqual([1, 2]);
    expect(t.c.check_posting).toEqual([1, 2]);
  });
});

describe("collector sample", () => {
  test("a healthy database counts api and scheduling as up; a closed one counts api as down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "status-db-"));
    try {
      const db = openDatabase(join(dir, "t.db"));
      await ensureInstance(db);
      const s = new StatusStore();
      const c = new StatusCollector({ db, store: s });
      await c.sample();
      const up = s.window(0, Date.now() + BUCKET_MS * 2);
      expect(up.c.api).toEqual([1, 1]);
      expect(up.c.scheduling).toEqual([1, 1]);
      db.close();
      await c.sample();
      expect(s.window(0, Date.now() + BUCKET_MS * 2).c.api).toEqual([1, 2]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
