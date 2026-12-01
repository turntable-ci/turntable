import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { WEBHOOK_PATH, createWebhookHandler } from "../src/github/webhook";
import { fakeFacts, setup } from "./github-helpers";
import {
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  ensureInstance,
  openDatabase,
  type Db,
} from "../src/db";
import { jobAttempts } from "../src/db/schema";
import { CheckRunsError } from "../src/checks/client";
import { observeCheckRuns, observeIngest, StatusCollector } from "../src/status/collector";
import { instanceWaitMs, startedWaits, ulidFloor } from "../src/db/repos/status-samples";
import { parseGithubIncidents, recordGithubIncidents } from "../src/status/github-incidents";
import { createStatusHandler } from "../src/status/http";
import { BUCKET_MS, p95Ms, StatusStore } from "../src/status/record";
import { buildStatus } from "../src/status/view";
import { settingsRegistry, statusPageSetting } from "../src/settings/definitions";
import { guardSettingChange } from "../src/ops/setting-guard";
import { createSettingsRuntime, resolveSettingBeforeDb } from "../src/settings/resolve";

async function webhookHarness() {
  const s = await setup();
  const f = fakeFacts();
  const handler = createWebhookHandler({ db: s.db, store: s.store, facts: f.facts, log: () => {} });
  return { handler, store: new StatusStore({ now: () => Date.now() }) };
}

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

/** One api probe a minute, as the collector takes them while the page is on. */
const minutely = (s: StatusStore, from: number, to: number): void => {
  for (let t = from; t <= to; t += 60_000) s.observe("api", true, t);
};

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
    minutely(s, T0 - 3_600_000, T0 + 3_600_000); // the record started before the incident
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
  minutely(s, T0 - 3_600_000, T0);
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
  test("a healthy database counts api and scheduling as up; a failing one counts api as down", async () => {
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
      // A stub whose run() rejects fails the same way on every dialect (a closed PGlite is a no-op).
      const broken = { run: () => Promise.reject(new Error("down")) } as unknown as Db;
      const c2 = new StatusCollector({ db: broken, store: s, now: () => Date.now() + 60_000 });
      await c2.sample();
      expect(s.window(0, Date.now() + BUCKET_MS * 2).c.api).toEqual([1, 2]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed sample still moves the last sample time", async () => {
    const s = new StatusStore();
    const broken = { run: () => Promise.reject(new Error("down")) } as unknown as Db;
    await new StatusCollector({ db: broken, store: s, now: () => T0 }).sample();
    expect(s.lastSampleAt()).toBe(T0);
  });

  test("the sample query is bounded to the id range of the lookback window", async () => {
    const db = openDatabase(":memory:");
    const org = await createOrg(db, { slug: "org-r", name: "r" });
    const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
    const scope = { orgId: org.id, projectId: project.id };
    const run = await createRun(db, scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "main",
      sha: "a".repeat(40),
    });
    const now = Date.now();
    const mk = async (key: string, id?: string) => {
      const job = (await createJob(db, scope, {
        runId: run.id,
        jobKey: key,
        name: key,
        needs: [],
      }))!;
      const a = (await createAttempt(db, scope, { jobId: job.id, provider: "fake" }))!;
      await db.orm
        .update(jobAttempts)
        .set({ startedAt: now - 1_000, ...(id ? { id } : {}) })
        .where(eq(jobAttempts.id, a.id));
    };
    await mk("recent");
    // An attempt created two days ago that only started now is outside the lookback.
    await mk("ancient", `${ulidFloor(now - 2 * 86_400_000)}0000000000000000`);
    const rows = await startedWaits(db, now - 60_000, now);
    expect(rows.length).toBe(1);
    expect(ulidFloor(0)).toBe("0000000000");
    expect(ulidFloor(T0) < ulidFloor(T0 + 1)).toBe(true);
  });
});

describe("review fixes", () => {
  const incident = (startedAt: number, resolvedAt: number | null) => ({
    id: "x1",
    name: "n",
    impact: "minor",
    startedAt,
    resolvedAt,
  });

  test("an incident from before the record has no behaviour, and is not frozen", () => {
    const s = new StatusStore({ now: () => T0 });
    minutely(s, T0 - 3_600_000, T0);
    const day = 86_400_000;
    expect(
      s.upsertIncident(incident(T0 - 30 * day, T0 - 30 * day + 3_600_000)).behaviour,
    ).toBeNull();
    // Starting before the first sample is not covered either.
    expect(s.upsertIncident(incident(T0 - 3 * day, T0 - 2 * day)).behaviour).toBeNull();
    // A covered window with samples is recorded and frozen.
    const ok = s.upsertIncident(incident(T0 - 3_600_000, T0));
    expect(ok.behaviour).not.toBeNull();
    s.jobStarted(1, T0 - 1000);
    expect(s.upsertIncident(incident(T0 - 3_600_000, T0)).behaviour).toBe(ok.behaviour);
  });

  test("an incident that spans time the page was off has no behaviour", () => {
    const s = new StatusStore({ now: () => T0 });
    // Probes for the first 10 minutes only: the page was off for the other 50.
    minutely(s, T0 - 3_600_000, T0 - 3_000_000);
    s.jobStarted(1, T0 - 3_500_000);
    const r = s.upsertIncident(incident(T0 - 3_600_000, T0));
    expect(r.behaviour).toBeNull();
  });

  test("checks kept posting is null when none were attempted", () => {
    const s = new StatusStore({ now: () => T0 });
    minutely(s, T0 - 1_800_000, T0);
    const b = s.upsertIncident(incident(T0 - 1_200_000, T0)).behaviour!;
    expect(b.checksAttempted).toBe(0);
    expect(b.checksKeptPosting).toBeNull();
  });

  test("incidents older than 90 days are pruned", () => {
    const s = new StatusStore({ now: () => T0 });
    s.upsertIncident({ ...incident(T0 - 100 * 86_400_000, T0 - 99 * 86_400_000), id: "old" });
    s.upsertIncident({ ...incident(T0 - 86_400_000, T0), id: "new" });
    s.prune();
    expect(s.incidents().map((i) => i.id)).toEqual(["new"]);
  });

  test("minutes with no sample count as API downtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "status-down-"));
    try {
      const file = join(dir, "record.json");
      const a = new StatusStore({ file, now: () => T0 });
      a.observe("api", true, T0);
      a.sampled(T0);
      a.flush();
      const b = new StatusStore({ file, now: () => T0 + 10 * 60_000 });
      expect(b.markDowntime(T0 + 10 * 60_000, 60_000)).toBe(9);
      const t = b.window(T0, T0 + 11 * 60_000).c.api!;
      expect(t).toEqual([1, 10]);
      expect(new StatusStore().markDowntime(T0, 60_000)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("time the page was off is not downtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "status-off-"));
    try {
      const file = join(dir, "record.json");
      const a = new StatusStore({ file, now: () => T0 });
      a.observe("api", true, T0);
      a.sampled(T0);
      a.flush();
      // Booted with the page off: forget the last sample, and write it down.
      const off = new StatusStore({ file, now: () => T0 + 7 * 86_400_000 });
      off.clearLast();
      off.flush();
      const on = new StatusStore({ file, now: () => T0 + 7 * 86_400_000 });
      expect(on.lastSampleAt()).toBeUndefined();
      expect(on.markDowntime(T0 + 7 * 86_400_000, 60_000)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("only the instance's own queue wait counts", () => {
    const waited = JSON.stringify({
      needs: 1_200_000,
      quota: 5,
      claimable: 400,
      "quota:runs": 9000,
    });
    expect(instanceWaitMs(waited, 0, 2_000_000)).toBe(400);
    expect(instanceWaitMs(null, 100, 600)).toBe(500);
  });

  test("a tenant's long wait does not make scheduling an outage or move queue p95", async () => {
    const db = openDatabase(":memory:");
    const org = await createOrg(db, { slug: "org-a", name: "a" });
    const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
    const scope = { orgId: org.id, projectId: project.id };
    const run = await createRun(db, scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "main",
      sha: "a".repeat(40),
    });
    const attempt = async (key: string) => {
      const job = (await createJob(db, scope, {
        runId: run.id,
        jobKey: key,
        name: key,
        needs: [],
      }))!;
      return (await createAttempt(db, scope, { jobId: job.id, provider: "fake" }))!;
    };
    const now = Date.now();
    const old = now - 2 * 3_600_000;
    const held = await attempt("held");
    await db.orm
      .update(jobAttempts)
      .set({ createdAt: old, waitingReason: "needs", waitingSince: old })
      .where(eq(jobAttempts.id, held.id));
    const s = new StatusStore();
    let clock = now;
    const c = new StatusCollector({ db, store: s, now: () => clock });
    await c.sample();
    expect(s.window(0, now + BUCKET_MS * 2).c.scheduling).toEqual([1, 1]);
    // The same wait with the instance holding it is an outage.
    await db.orm
      .update(jobAttempts)
      .set({ waitingReason: "claimable", waitingSince: old })
      .where(eq(jobAttempts.id, held.id));
    await c.sample();
    expect(s.window(0, now + BUCKET_MS * 2).c.scheduling).toEqual([1, 2]);
    // A started attempt that waited on needs counts only its own part, and only once.
    const done = await attempt("done");
    await db.orm
      .update(jobAttempts)
      .set({
        createdAt: now - 3_000_000,
        startedAt: now + 5,
        waitedMs: JSON.stringify({ needs: 2_900_000, claimable: 200 }),
      })
      .where(eq(jobAttempts.id, done.id));
    await c.sample(); // now still `now`: the attempt starts after it, so it is not counted yet
    expect(s.window(0, now + BUCKET_MS * 2).started).toBe(0);
    clock = now + 10;
    await c.sample();
    expect(s.window(0, now + BUCKET_MS * 2).started).toBe(1);
    expect(p95Ms(s.window(0, now + BUCKET_MS * 2).q)).toBe(250);
    await c.sample();
    expect(s.window(0, now + BUCKET_MS * 2).started).toBe(1);
    db.close();
  });

  test("ingest counts 2xx up and 5xx down, and ignores 4xx", async () => {
    const s = new StatusStore({ now: () => T0 });
    let status = 202;
    const h = observeIngest({ handle: async (_req: Request) => new Response("", { status }) }, s);
    for (const st of [202, 401, 405, 400, 413, 503, 500]) {
      status = st;
      await h.handle(new Request("http://x/"));
    }
    expect(s.window(0, Date.now() + BUCKET_MS * 2).c.ingest).toEqual([1, 2]);
  });

  test("a body stream that errors is a 400 and does not move ingest", async () => {
    const h = await webhookHarness();
    const wrapped = observeIngest(h.handler, h.store);
    for (let i = 0; i < 3; i++) {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("hello"));
          c.error(new Error("client went away"));
        },
      });
      const res = await wrapped.handle(
        new Request(`http://x${WEBHOOK_PATH}`, {
          method: "POST",
          body,
          duplex: "half",
        } as RequestInit),
      );
      expect(res?.status).toBe(400);
    }
    expect(h.store.window(0, Date.now() + BUCKET_MS * 2).c.ingest).toBeUndefined();
  });

  test("a record write that fails does not reject sample() or the interval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "status-flush-"));
    try {
      const file = join(dir, "blocked", "record.json");
      writeFileSync(join(dir, "blocked"), "a file where the directory should be");
      const s = new StatusStore({ file });
      const logs: string[] = [];
      const db = openDatabase(":memory:");
      await ensureInstance(db);
      const c = new StatusCollector({ db, store: s, log: (m) => logs.push(m) });
      await c.sample();
      expect(logs.some((l) => l.startsWith("status record write failed"))).toBe(true);
      expect(() => c.stop()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the status_page setting is boot-only: a database write is refused", async () => {
    const db = openDatabase(":memory:");
    const rt = createSettingsRuntime(settingsRegistry, {});
    await expect(
      guardSettingChange(rt, db, statusPageSetting, {}, {}, { value: true }),
    ).rejects.toThrow("read once at boot");
  });

  test("a tenant-caused check refusal is not counted, an outage is", async () => {
    const s = new StatusStore({ now: () => T0 });
    let status = 403;
    const api = observeCheckRuns(
      {
        create: async () => {
          throw new CheckRunsError(status, "create");
        },
        update: async () => {},
        findByExternalId: async () => undefined,
      },
      s,
    );
    await expect(api.create("t", "o/r", {} as never)).rejects.toThrow();
    status = 404;
    await expect(api.create("t", "o/r", {} as never)).rejects.toThrow();
    expect(s.window(0, Date.now() + BUCKET_MS * 2).checks).toEqual([0, 0]);
    status = 502;
    await expect(api.create("t", "o/r", {} as never)).rejects.toThrow();
    expect(s.window(0, Date.now() + BUCKET_MS * 2).checks).toEqual([0, 1]);
  });
});

describe("status_page setting", () => {
  const read = (env: Record<string, string>) =>
    resolveSettingBeforeDb(createSettingsRuntime(settingsRegistry, env), statusPageSetting.key);

  test("off by default, on from the environment, and locked by it", () => {
    expect(read({}).value).toBe(false);
    const on = read({ TURNTABLE_STATUS_PAGE: "1" });
    expect(on.value).toBe(true);
    expect(on.locked).toBe(true);
    expect(on.source).toBe("env");
    expect(read({ TURNTABLE_STATUS_PAGE: "0" }).value).toBe(false);
  });

  test("a bad value stops the boot", () => {
    expect(() => read({ TURNTABLE_STATUS_PAGE: "maybe" })).toThrow();
  });
});
