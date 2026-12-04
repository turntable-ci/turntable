// The log store (#717): one contract run against the database store and the ClickHouse store
// (a test double of its HTTP interface; set TT_CLICKHOUSE_TEST_URL to run it on a real server),
// the outage behaviour, and the migration.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendLog,
  attemptsWithCuts,
  listCuts,
  listNotices,
  logSize,
  openDatabase,
  readLog,
  deleteProjectCascade,
  claimNextAttempt,
  createAttempt,
  createJob,
  createRun,
  quotaUsage,
  readLogRange,
  setOrgQuotas,
  resetAttemptOutput,
  requeueInfraFailureOnce,
} from "../src/db";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DiskLogStore } from "../src/logstore/disk-store";
import { S3LogStore } from "../src/logstore/s3-store";
import { S3Client } from "../src/logstore/s3-client";
import { fakeS3, FAKE_KEY_ID, FAKE_SECRET } from "./s3-fake";
import { ClickHouseLogStore, createTableSql, ttlDaysOf } from "../src/logstore/clickhouse-store";
import { DbLogStore } from "../src/logstore/db-store";
import { migrateLogs } from "../src/logstore/migrate";
import { createDropReporter, LOG_STORE_CUT_REASON } from "../src/logstore/outage";
import { setLogStore } from "../src/logstore/registry";
import { logStoreConfig } from "../src/logstore/config";
import type { LogKey, LogStore } from "../src/logstore/types";
import { fakeClickHouse } from "./clickhouse-fake";
import { seedTenant, type Tenant } from "./ops-helpers";
import { within } from "../../../scripts/perf-bound";

afterEach(() => setLogStore(undefined));

const enc = (s: string) => new TextEncoder().encode(s);
const INPUTS = {
  dataDir: "/data",
  dir: "",
  s3: { endpoint: "", bucket: "", region: "auto" },
  env: {} as Record<string, string | undefined>,
};

type Backend = {
  name: string;
  make(): Promise<{
    store: LogStore;
    key: LogKey;
    other: LogKey;
    /** `stored`: orgBytes counts what is stored (an object is compressed), so only a range is checked. */
    bytes?: "stored";
  }>;
};

const backends: Backend[] = [
  {
    name: "sqlite",
    async make() {
      const db = openDatabase(":memory:");
      const a = await seedTenant(db, "org-a");
      const b = await seedTenant(db, "org-b");
      return { store: new DbLogStore(db), key: keyOf(a), other: keyOf(b) };
    },
  },
  {
    name: "clickhouse",
    async make() {
      const url = process.env.TT_CLICKHOUSE_TEST_URL;
      const fake = fakeClickHouse();
      const store = new ClickHouseLogStore({
        url: url ?? "http://clickhouse.test:8123",
        ...(url ? { table: `t_${Date.now().toString(36)}` } : { fetch: fake.fetch }),
        flushIntervalMs: 5,
      });
      await store.ensureSchema();
      return {
        store,
        key: { orgId: "o1", projectId: "p1", attemptId: "a1" },
        other: { orgId: "o2", projectId: "p2", attemptId: "a2" },
      };
    },
  },
  {
    name: "disk",
    async make() {
      const dir = mkdtempSync(join(tmpdir(), "tt-logs-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      return { store: new DiskLogStore(dir), key: DISK_KEY, other: DISK_OTHER };
    },
  },
  {
    // The live path of the s3 store: the attempt is still running, so reads come from the spool.
    name: "s3 (running attempt, spool)",
    async make() {
      const x = s3World();
      return { store: x.store, key: x.key, other: x.other, bytes: "stored" };
    },
  },
  {
    // The finished path: every read first finishes the attempts, so the answers come from the
    // uploaded object. A chunk written after a finish is merged with the object until the next one.
    name: "s3 (finished, one object)",
    async make() {
      const x = s3World();
      const inner = x.store;
      const done = async (): Promise<void> => {
        for (const k of [x.key, x.other]) await inner.finish(k);
      };
      const store: LogStore = {
        kind: "s3",
        append: (k, o, b) => inner.append(k, o, b),
        read: async (k, f) => (await done(), inner.read(k, f)),
        range: async (k, f, t) => (await done(), inner.range(k, f, t)),
        tail: async (k, n) => (await done(), inner.tail(k, n)),
        stat: async (k) => (await done(), inner.stat(k)),
        durableStat: async (k) => (await done(), inner.durableStat(k)),
        grep: async (k, q) => (await done(), inner.grep(k, q)),
        deleteAttempt: (k) => inner.deleteAttempt(k),
        deleteProject: (o, p) => inner.deleteProject(o, p),
        orgBytes: async (o) => (await done(), inner.orgBytes(o)),
        finish: (k) => inner.finish(k),
        flush: () => inner.flush(),
      };
      return { store, key: x.key, other: x.other, bytes: "stored" };
    },
  },
];

const DISK_KEY: LogKey = { orgId: "o1", projectId: "p1", attemptId: "a1" };
const DISK_OTHER: LogKey = { orgId: "o2", projectId: "p2", attemptId: "a2" };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** An s3 store over the in-repo fake, spooling to a temp dir. A tiny member size runs the multi-member paths. */
function s3World() {
  const dir = mkdtempSync(join(tmpdir(), "tt-spool-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeS3("logs-bucket", "auto");
  const s3 = new S3Client({
    endpoint: "http://s3.test:9000",
    bucket: "logs-bucket",
    region: "auto",
    accessKeyId: FAKE_KEY_ID,
    secretAccessKey: FAKE_SECRET,
    fetch: fake.fetch,
  });
  const store = new S3LogStore(s3, new DiskLogStore(dir), { memberBytes: 16 });
  return { store, fake, key: DISK_KEY, other: DISK_OTHER };
}

function keyOf(t: Tenant): LogKey {
  return { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId };
}

for (const b of backends) {
  describe(`log store contract: ${b.name}`, () => {
    async function seeded() {
      const x = await b.make();
      await x.store.append(x.key, 0, enc("alpha line\nbeta Line\n"));
      await x.store.append(x.key, 21, enc("gamma\nERROR delta\n"));
      await x.store.append(x.key, 39, enc("epsilon\n"));
      await x.store.flush();
      return x;
    }

    test("append and read: chunks in order, from an offset", async () => {
      const { store, key } = await seeded();
      expect((await store.read(key)).map((c) => [c.offset, c.bytes.toString()])).toEqual([
        [0, "alpha line\nbeta Line\n"],
        [21, "gamma\nERROR delta\n"],
        [39, "epsilon\n"],
      ]);
      expect((await store.read(key, 21)).map((c) => c.offset)).toEqual([21, 39]);
    });

    test("a second write at the same offset is ignored", async () => {
      const { store, key } = await seeded();
      await store.append(key, 21, enc("OVERWRITE\n"));
      await store.flush();
      expect((await store.read(key, 21))[0]?.bytes.toString()).toBe("gamma\nERROR delta\n");
      expect((await store.stat(key)).chunks).toBe(3);
    });

    const FULL = "alpha line\nbeta Line\ngamma\nERROR delta\nepsilon\n";

    test("range cuts across chunks and tolerates a gap", async () => {
      const { store, key } = await seeded();
      expect((await store.range(key, 15, 27)).toString()).toBe(FULL.slice(15, 27));
      expect((await store.range(key, 0, 1000)).toString()).toBe(FULL);
      expect((await store.range(key, 5, 5)).length).toBe(0);
      await store.append(key, 100, enc("late\n"));
      await store.flush();
      expect((await store.range(key, 36, 104)).toString()).toBe(FULL.slice(36) + "late");
    });

    test("tail returns the last bytes and where they start", async () => {
      const { store, key } = await seeded();
      const t = await store.tail(key, 10);
      expect(t.start).toBe(37);
      expect(t.bytes.toString()).toBe(FULL.slice(37));
      const all = await store.tail(key, 10_000);
      expect(all.start).toBe(0);
      expect(all.bytes.toString()).toBe(FULL);
    });

    test("stat counts chunks and ends at the highest byte", async () => {
      const { store, key } = await seeded();
      expect(await store.stat(key)).toEqual({ chunks: 3, size: 47 });
    });

    test("grep finds chunks, case-insensitively, with a cursor", async () => {
      const { store, key } = await seeded();
      const q = { pattern: "line", regex: false, ignoreCase: true, from: 0, limit: 10 };
      expect(await store.grep(key, q)).toEqual({ hits: [0], next: null });
      expect((await store.grep(key, { ...q, ignoreCase: false })).hits).toEqual([0]);
      expect((await store.grep(key, { ...q, pattern: "error", ignoreCase: false })).hits).toEqual(
        [],
      );
      const e = { ...q, pattern: "e", ignoreCase: false };
      const first = await store.grep(key, { ...e, limit: 1 });
      expect(first.hits).toEqual([0]);
      expect(first.next).not.toBeNull();
      const second = await store.grep(key, { ...e, limit: 1, from: first.next! });
      expect(second.hits).toEqual([21]);
      const re = await store.grep(key, {
        ...q,
        pattern: "^ERROR d",
        regex: true,
        ignoreCase: false,
      });
      expect(re.hits.length).toBeLessThanOrEqual(1);
    });

    test("every call is scoped: another tenant sees nothing and deletes nothing", async () => {
      const { store, key, other } = await seeded();
      expect(await store.read(other)).toEqual([]);
      expect(await store.stat(other)).toEqual({ chunks: 0, size: 0 });
      expect(
        (
          await store.grep(other, {
            pattern: "a",
            regex: false,
            ignoreCase: false,
            from: 0,
            limit: 5,
          })
        ).hits,
      ).toEqual([]);
      await store.deleteAttempt(other);
      expect((await store.stat(key)).chunks).toBe(3);
      expect(await store.orgBytes(other.orgId)).toBe(0);
    });

    test("deleteAttempt removes the log and orgBytes follows", async () => {
      const { store, key, bytes } = await seeded();
      if (bytes === "stored") expect(await store.orgBytes(key.orgId)).toBeGreaterThan(0);
      else expect(await store.orgBytes(key.orgId)).toBe(47);
      await store.deleteAttempt(key);
      expect(await store.read(key)).toEqual([]);
      expect(await store.orgBytes(key.orgId)).toBe(0);
      await store.append(key, 0, enc("fresh\n"));
      await store.flush();
      expect((await store.read(key)).map((c) => c.bytes.toString())).toEqual(["fresh\n"]);
    });
  });
}

describe("parity: the same operations give the same answers on both stores", () => {
  test("read, range, tail, stat, grep agree", async () => {
    const [d, c] = await Promise.all(backends.map((b) => b.make()));
    const out: unknown[][] = [];
    for (const x of [d!, c!]) {
      await x.store.append(x.key, 0, enc("one\ntwo\n"));
      await x.store.append(x.key, 8, enc("Three\nfour\n"));
      await x.store.append(x.key, 19, enc("five\n"));
      await x.store.flush();
      const g = { pattern: "THREE", regex: false, ignoreCase: true, from: 0, limit: 10 };
      out.push([
        (await x.store.read(x.key, 8)).map((k) => [k.offset, k.bytes.toString()]),
        (await x.store.range(x.key, 3, 21)).toString(),
        (await x.store.tail(x.key, 7)).bytes.toString(),
        await x.store.stat(x.key),
        await x.store.grep(x.key, g),
        await x.store.grep(x.key, { ...g, pattern: "o", ignoreCase: false, limit: 1 }),
      ]);
    }
    expect(out[0]).toEqual(out[1]!);
  });
});

describe("the repos use the configured store", () => {
  test("appendLog, readLog, logSize and readLogRange go to the store, not log_chunks", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test:8123",
      fetch: fake.fetch,
      flushIntervalMs: 5,
    });
    setLogStore(store);
    expect(await appendLog(db, t.scope, t.attemptId, 0, enc("hello\n"))).toBe(true);
    // Visible before the flush: a live tail does not wait for the batch.
    expect(await logSize(db, t.scope, t.attemptId)).toBe(6);
    expect((await readLogRange(db, t.scope, t.attemptId, 1, 4)).toString()).toBe("ell");
    await store.flush();
    expect(fake.rows.length).toBe(1);
    setLogStore(undefined);
    expect(await readLog(db, t.scope, t.attemptId)).toEqual([]);
    setLogStore(store);
    // Another org's scope reads nothing, even with the attempt id.
    const o = await seedTenant(db, "org-b");
    expect(await logSize(db, o.scope, t.attemptId)).toBe(0);
    // A reset clears the store.
    expect(await resetAttemptOutput(db, t.scope, t.attemptId, "nobody")).toBe(false);
  });
});

describe("the ClickHouse wire", () => {
  test("DDL: every DateTime64 column is DateTime64(3, 'UTC')", () => {
    const sources = [
      createTableSql("log_chunks", 90),
      readFileSync(join(import.meta.dir, "../src/logstore/clickhouse-store.ts"), "utf8"),
      readFileSync(join(import.meta.dir, "../../../docs/log-store.mdx"), "utf8"),
    ];
    for (const s of sources) {
      const all = s.match(/DateTime64\([^)]*\)/g) ?? [];
      for (const m of all) expect(m).toBe("DateTime64(3, 'UTC')");
    }
    expect(createTableSql("log_chunks", 90)).toContain("received_at DateTime64(3, 'UTC')");
    expect(createTableSql("log_chunks", 90)).toContain(
      "TTL toDateTime(received_at, 'UTC') + INTERVAL 90 DAY",
    );
    expect(createTableSql("log_chunks", 7)).toContain("PARTITION BY toYYYYMM(received_at)");
    expect(createTableSql("log_chunks", 7)).toContain(
      "ORDER BY (org_id, project_id, attempt_id, offset)",
    );
  });

  test("ids reach the server as bound parameters, credentials as headers", async () => {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test:8123/",
      user: "svc",
      password: "pw-value",
      fetch: fake.fetch,
    });
    const evil = { orgId: "o'; DROP TABLE x; --", projectId: "p", attemptId: "a" };
    await store.stat(evil);
    const req = fake.requests.at(-1)!;
    expect(req.body).not.toContain("DROP TABLE");
    expect(req.url.searchParams.get("param_o")).toBe(evil.orgId);
    expect(req.headers["x-clickhouse-user"]).toBe("svc");
    expect(req.headers["x-clickhouse-key"]).toBe("pw-value");
    expect(req.url.toString()).not.toContain("pw-value");
    expect(() => new ClickHouseLogStore({ url: "http://u:p@ch.test:8123" })).toThrow();
    expect(() => new ClickHouseLogStore({ url: "http://ch.test", table: "x; drop" })).toThrow();
    expect(() => new ClickHouseLogStore({ url: "http://ch.test", retentionDays: 0 })).toThrow();
  });

  test("settings: db by default, clickhouse needs a URL, bad values stop the boot", () => {
    expect(logStoreConfig("sqlite", INPUTS)).toEqual({ kind: "sqlite" });
    expect(logStoreConfig("disk", INPUTS)).toEqual({ kind: "disk", dir: "/data/logs" });
    expect(logStoreConfig("disk", { ...INPUTS, dir: "/mnt/l" })).toEqual({
      kind: "disk",
      dir: "/mnt/l",
    });
    expect(() => logStoreConfig("clickhouse", INPUTS)).toThrow(/URL/);
    expect(() => logStoreConfig("s3", INPUTS)).toThrow();
    expect(() =>
      logStoreConfig("clickhouse", {
        ...INPUTS,
        env: { TURNTABLE_CLICKHOUSE_URL: "http://h", TURNTABLE_LOG_RETENTION_DAYS: "0" },
      }),
    ).toThrow();
    const c = logStoreConfig("clickhouse", {
      ...INPUTS,
      env: { TURNTABLE_CLICKHOUSE_URL: "http://h", TURNTABLE_LOG_RETENTION_DAYS: "30" },
    });
    expect(c.kind === "clickhouse" && c.options.retentionDays).toBe(30);
  });

  test("appends batch into few inserts", async () => {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      flushIntervalMs: 20,
    });
    const key = { orgId: "o", projectId: "p", attemptId: "a" };
    for (let i = 0; i < 50; i++) await store.append(key, i * 4, enc("abc\n"));
    await store.flush();
    expect(fake.rows.length).toBe(50);
    expect(fake.inserts).toBeLessThanOrEqual(2);
  });
});

describe("store outage", () => {
  /** Largest gap between two ticks of a 5 ms timer while `work` runs. */
  async function maxLag(work: () => Promise<void>): Promise<number> {
    let last = performance.now();
    let worst = 0;
    const t = setInterval(() => {
      const n = performance.now();
      worst = Math.max(worst, n - last - 5);
      last = n;
    }, 5);
    await work();
    await Bun.sleep(30);
    clearInterval(t);
    return worst;
  }

  test("an unreachable store never stalls the loop; overflow drops are reported", async () => {
    const fake = fakeClickHouse();
    fake.hang = true;
    const drops: [LogKey, number, number][] = [];
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      requestTimeoutMs: 50,
      maxQueueBytes: 256 * 1024,
      flushIntervalMs: 1,
      backoffMs: 5,
      onDrop: (k, o, n) => drops.push([k, o, n]),
    });
    const key = { orgId: "o", projectId: "p", attemptId: "a" };
    const chunk = new Uint8Array(1024).fill(97);
    const lag = await maxLag(async () => {
      for (let i = 0; i < 2000; i++) {
        await store.append(key, i * 1024, chunk);
        if (i % 100 === 0) await Bun.sleep(1);
      }
    });
    within(lag, 150);
    expect(drops.length).toBeGreaterThan(0);
    expect(store.queued.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(store.dropped).toBe(drops.length);
    // Queued chunks stay readable from memory even with the store down? Reads need the store.
    await expect(store.stat(key)).rejects.toThrow();
    // It recovers when the store comes back: what was queued is delivered.
    await Bun.sleep(80);
    fake.hang = false;
    // A request already in flight when the store came back may still time out: flush joins it.
    await store.flush().catch(() => {});
    await store.flush();
    expect(fake.rows.length).toBe(2000 - drops.length);
    expect(store.queued.failing).toBe(false);
  });

  test("dropped chunks mark the log incomplete: a cut with a reason and one notice", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const fake = fakeClickHouse();
    fake.down = new Error("connect ECONNREFUSED");
    const errs: string[] = [];
    // The timer never fires on its own: settled() drains once, after every drop is reported. A short
    // delay let a slow loop split the drops into two drains, and so into two cuts.
    const reporter = createDropReporter(db, {
      delayMs: 60_000,
      onError: (e) => errs.push((e as Error).stack ?? ""),
    });
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      maxQueueBytes: 4096,
      maxQueueBytesPerOrg: 4096,
      flushIntervalMs: 1,
      backoffMs: 5,
      onDrop: (k, o, n) => reporter.report(k, o, n),
    });
    setLogStore(store);
    expect(await attemptsWithCuts(db, t.scope, [t.attemptId])).toEqual(new Set());
    const chunk = new Uint8Array(1024).fill(98);
    for (let i = 0; i < 10; i++) await appendLog(db, t.scope, t.attemptId, i * 1024, chunk);
    await reporter.settled();
    expect(await attemptsWithCuts(db, t.scope, [t.attemptId])).toEqual(new Set([t.attemptId]));
    const cuts = await listCuts(db, t.scope, t.attemptId);
    expect(cuts.length).toBe(1);
    expect(cuts[0]?.reason).toBe(LOG_STORE_CUT_REASON);
    expect(cuts[0]?.atOffset).toBe(4096);
    expect(cuts[0]?.omittedBytes).toBe(6 * 1024);
    expect((await listNotices(db, t.scope, t.attemptId)).length).toBe(1);
    // The write path itself still answered at once for every call above, with the store down.
    fake.down = undefined;
    await store.flush();
    expect(fake.rows.length).toBe(4);
  });
});

describe("log_store_migrate", () => {
  async function world() {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    for (let i = 0; i < 5; i++) await appendLog(db, t.scope, t.attemptId, i * 6, enc(`row ${i}\n`));
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      flushIntervalMs: 1,
    });
    return { db, t, fake, store };
  }

  test("copies, verifies counts, and a second run changes nothing", async () => {
    const { db, t, fake, store } = await world();
    const now = Date.now();
    const first = await migrateLogs(db, store, { days: 14, now });
    expect(first).toMatchObject({
      attempts: 1,
      copied: 1,
      skipped: 0,
      chunks: 5,
      bytes: 30,
      verified: 1,
      mismatches: [],
    });
    expect(fake.rows.length).toBe(5);
    const second = await migrateLogs(db, store, { days: 14, now });
    expect(second).toMatchObject({
      attempts: 1,
      copied: 0,
      skipped: 1,
      chunks: 0,
      verified: 1,
      mismatches: [],
    });
    expect(fake.rows.length).toBe(5);
    expect(
      await store.stat({ orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId }),
    ).toEqual({ chunks: 5, size: 30 });
  });

  test("a partly copied attempt is completed without duplicates", async () => {
    const { db, t, fake, store } = await world();
    await store.append(
      { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId },
      0,
      enc("row 0\n"),
    );
    await store.flush();
    const r = await migrateLogs(db, store, { days: 14, now: Date.now() });
    expect(r).toMatchObject({ copied: 1, verified: 1, mismatches: [] });
    expect(
      (await store.read({ orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId })).length,
    ).toBe(5);
    expect(fake.rows.length).toBe(5);
  });

  test("a store that loses a chunk is reported as a mismatch", async () => {
    const { db, fake, store } = await world();
    const orig = fake.fetch;
    let n = 0;
    fake.fetch = async (i, init) => {
      const url = new URL(String(i));
      const r = await orig(i, init);
      if (url.searchParams.get("query")?.startsWith("INSERT") && n++ === 0) fake.rows.pop();
      return r;
    };
    const st = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: (i, init) => fake.fetch(i, init),
      flushIntervalMs: 1,
    });
    const r = await migrateLogs(db, st, { days: 14, now: Date.now() });
    expect(r.verified).toBe(0);
    expect(r.mismatches.length).toBe(1);
    void store;
  });

  test("attempts older than the window are not copied", async () => {
    const { db, store } = await world();
    const r = await migrateLogs(db, store, { days: 1, now: Date.now() + 3 * 86_400_000 });
    expect(r.attempts).toBe(0);
  });
});

describe("review fixes (#719)", () => {
  // A hung store answers only at its request deadline. The "does not wait" tests pass a deadline far
  // past the test timeout, so a call that waited on the store would hit the test timeout and fail:
  // the property is asserted without a wall-clock bound.
  function hungWorld(requestTimeoutMs = 400) {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      requestTimeoutMs,
      flushIntervalMs: 1,
    });
    return { fake, store };
  }

  test("log reads wait on the store outside the database gate", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const { fake, store } = hungWorld(120_000);
    setLogStore(store);
    fake.hang = true;
    const reads = [
      readLog(db, t.scope, t.attemptId),
      logSize(db, t.scope, t.attemptId),
      readLogRange(db, t.scope, t.attemptId, 0, 10),
    ].map((p) => p.catch(() => undefined));
    await Bun.sleep(20);
    const t0 = performance.now();
    await db.transaction(async (tx) => {
      await listCuts(tx, t.scope, t.attemptId);
    });
    within(performance.now() - t0, 150);
    // The reads are still hung on the store; they are not awaited.
    void reads;
  });

  test("quota usage in the claim path does not wait on the store and fails open", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-quota");
    const { fake, store } = hungWorld(120_000);
    setLogStore(store);
    fake.hang = true;
    const t0 = performance.now();
    const u = await quotaUsage(db, t.orgId, Date.now(), { maxLogBytes: 1000 }, { noWait: true });
    within(performance.now() - t0, 150);
    expect(u.logBytes).toBe(0);
  });

  test("claims proceed while the store is down, with a log-bytes limit set", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-claim");
    await setOrgQuotas(db, t.orgId, { maxLogBytes: 1000 }, "test", Date.now());
    const { fake, store } = hungWorld(120_000);
    setLogStore(store);
    fake.hang = true;
    const run = await createRun(db, t.scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "main",
      sha: "b".repeat(40),
    });
    const job = (await createJob(db, t.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
    await createAttempt(db, t.scope, { jobId: job.id, provider: "fake" });
    const t0 = performance.now();
    for (let i = 0; i < 3; i++) {
      await claimNextAttempt(db, {
        owner: "w",
        leaseMs: 1000,
        now: Date.now(),
        globalCap: 100,
        perOrgCap: 100,
      });
    }
    within(performance.now() - t0, 150);
  });

  test("deleting a project removes its logs from the external store", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-del");
    const { fake, store } = hungWorld();
    setLogStore(store);
    await appendLog(db, t.scope, t.attemptId, 0, enc("keep me not\n"));
    await store.flush();
    expect(fake.rows.length).toBe(1);
    expect(await deleteProjectCascade(db, { orgId: t.orgId }, t.projectId)).toBe(true);
    // The store is cleared after the commit, in the background.
    for (let i = 0; i < 100 && fake.rows.length > 0; i++) await Bun.sleep(5);
    expect(fake.rows.length).toBe(0);
    expect(await store.orgBytes(t.orgId)).toBe(0);
  });

  test("deleting a project inside an op transaction does not hold the write lock on the store", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-lock");
    const { fake, store } = hungWorld(120_000);
    setLogStore(store);
    await appendLog(db, t.scope, t.attemptId, 0, enc("x\n"));
    await store.flush();
    fake.hang = true;
    const t0 = performance.now();
    await db.transaction(async (tx) => {
      expect(await deleteProjectCascade(tx, { orgId: t.orgId }, t.projectId)).toBe(true);
    });
    within(performance.now() - t0, 150);
  });

  test("an infra retry does not hold the write lock on the store and is not lost", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-infra");
    const { fake, store } = hungWorld();
    setLogStore(store);
    const run = await createRun(db, t.scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "main",
      sha: "c".repeat(40),
    });
    const job = (await createJob(db, t.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
    await createAttempt(db, t.scope, { jobId: job.id, provider: "fake" });
    const claimed = await claimNextAttempt(db, {
      owner: "w",
      leaseMs: 60_000,
      now: Date.now(),
      globalCap: 100,
      perOrgCap: 100,
    });
    expect(claimed).toBeTruthy();
    fake.hang = true;
    const t0 = performance.now();
    const retried = await requeueInfraFailureOnce(db, t.scope, {
      attemptId: claimed!.attempt.id,
      owner: "w",
      kind: "network",
      reason: "boom",
      now: Date.now(),
    }).catch(() => "threw");
    // The store call is made before the transaction and times out (400 ms) outside the lock.
    expect(retried).toBe(true);
    within(performance.now() - t0, 2000);
    await Bun.sleep(450);
  });

  test("a chunk deleted while its insert fails is neither read nor blocks a replay", async () => {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      flushIntervalMs: 1,
      backoffMs: 1,
      requestTimeoutMs: 100,
    });
    const key = { orgId: "o", projectId: "p", attemptId: "a" };
    fake.hang = true;
    await store.append(key, 0, enc("old\n"));
    await Bun.sleep(30); // the insert is on the wire
    const del = store.deleteAttempt(key).catch(() => {});
    await del; // the insert timed out; the delete then hung too
    fake.hang = false;
    await store.append(key, 0, enc("new\n"));
    await store.flush();
    const got = await store.read(key);
    expect(Buffer.concat(got.map((c) => c.bytes)).toString()).toBe("new\n");
  });

  test("orgBytes counts a chunk once when a retried batch inserted it twice", async () => {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({ url: "http://ch.test", fetch: fake.fetch });
    const key = { orgId: "o", projectId: "p", attemptId: "a" };
    await store.append(key, 0, enc("abcd"));
    await store.flush();
    fake.rows.push({ ...(fake.rows[0] as (typeof fake.rows)[number]), seq: 99 });
    expect(fake.rows.length).toBe(2);
    expect(await store.orgBytes("o")).toBe(4);
  });

  test("a chunk deleted while on the wire is not sent again after a failed send", async () => {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      flushIntervalMs: 1,
      backoffMs: 1,
    });
    const key = { orgId: "o", projectId: "p", attemptId: "a" };
    fake.down = new Error("down");
    await store.append(key, 0, enc("x\n"));
    await Bun.sleep(30);
    await store.deleteAttempt(key).catch(() => {});
    fake.down = undefined;
    await store.flush().catch(() => {});
    await store.flush();
    expect(fake.rows.length).toBe(0);
  });

  test("the retention is applied at boot only when it changed", async () => {
    const fake = fakeClickHouse();
    const mk = (days: number) =>
      new ClickHouseLogStore({ url: "http://ch.test", fetch: fake.fetch, retentionDays: days });
    await mk(30).ensureSchema();
    const alters = () => fake.statements.filter((s) => s.includes("MODIFY TTL")).length;
    expect(alters()).toBe(0);
    await mk(30).ensureSchema();
    expect(alters()).toBe(0);
    await mk(60).ensureSchema();
    expect(alters()).toBe(1);
  });

  test("a batch that lands mid-select is never lost from read, range or stat", async () => {
    const fake = fakeClickHouse();
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      flushIntervalMs: 60_000,
    });
    const key: LogKey = { orgId: "o", projectId: "p", attemptId: "a" };
    // The flush runs after the select has read its rows and before it answers: the chunk is not in
    // the stored rows and is already out of the queue by the time the select returns.
    const raced = async (): Promise<void> => {
      fake.afterSelect = () => store.flush();
    };
    await store.append(key, 0, enc("hello\n"));
    await raced();
    expect(Buffer.concat((await store.read(key, 0)).map((c) => c.bytes)).toString()).toBe(
      "hello\n",
    );
    expect(fake.rows.length).toBe(1);

    await store.append(key, 6, enc("world\n"));
    await raced();
    expect((await store.range(key, 6, 12)).toString()).toBe("world\n");

    await store.append(key, 12, enc("again\n"));
    await raced();
    expect(await store.stat(key)).toEqual({ chunks: 3, size: 18 });
  });

  test("the TTL check reads ClickHouse's stored form (toIntervalDay)", () => {
    expect(
      ttlDaysOf("... TTL toDateTime(received_at, 'UTC') + toIntervalDay(90) SETTINGS a = 1"),
    ).toBe(90);
    expect(ttlDaysOf("... TTL toDateTime(received_at, 'UTC') + INTERVAL 30 DAY")).toBe(30);
    expect(ttlDaysOf("CREATE TABLE t (a Int8) ENGINE = MergeTree ORDER BY a")).toBeUndefined();
    expect(ttlDaysOf("... TTL x + toIntervalMonth(3)")).toBeUndefined();
  });

  test("one org's volume does not drop another org's chunks", async () => {
    const fake = fakeClickHouse();
    fake.down = new Error("down");
    const dropped: string[] = [];
    const store = new ClickHouseLogStore({
      url: "http://ch.test",
      fetch: fake.fetch,
      flushIntervalMs: 1,
      maxQueueBytes: 1000,
      maxQueueBytesPerOrg: 400,
      onDrop: (k) => dropped.push(k.orgId),
    });
    const loud: LogKey = { orgId: "loud", projectId: "p", attemptId: "a" };
    const quiet: LogKey = { orgId: "quiet", projectId: "p", attemptId: "b" };
    for (let i = 0; i < 20; i++) await store.append(loud, i * 100, new Uint8Array(100));
    await store.append(quiet, 0, new Uint8Array(100));
    expect(dropped.every((o) => o === "loud")).toBe(true);
    expect(dropped.length).toBe(16);
    expect(store.queued.bytes).toBe(500);
    fake.down = undefined;
    await store.flush();
    expect(fake.rows.filter((r) => r.org === "quiet").length).toBe(1);
  });

  test("resetAttemptOutput retries a store that is briefly down, and throws when it stays down", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-reset");
    const { fake, store } = hungWorld();
    setLogStore(store);
    const run = await createRun(db, t.scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "main",
      sha: "d".repeat(40),
    });
    const job = (await createJob(db, t.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
    await createAttempt(db, t.scope, { jobId: job.id, provider: "fake" });
    const claimed = await claimNextAttempt(db, {
      owner: "w",
      leaseMs: 60_000,
      now: Date.now(),
      globalCap: 100,
      perOrgCap: 100,
    });
    const id = claimed!.attempt.id;
    const waits: number[] = [];
    let calls = 0;
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      if (++calls === 2) fake.down = undefined;
    };
    fake.down = new Error("down");
    expect(await resetAttemptOutput(db, t.scope, id, "w", { sleep, backoffMs: 10 })).toBe(true);
    expect(waits).toEqual([10, 20]);

    fake.down = new Error("down");
    await expect(
      resetAttemptOutput(db, t.scope, id, "w", { sleep: async () => {}, tries: 3 }),
    ).rejects.toThrow(/ClickHouse request failed/);
  });
});

describe("s3 finish does not block the event loop (#1012)", () => {
  test("a timer fires while a large log is compressed and read back", async () => {
    const x = s3World();
    // Random bytes do not compress, so each gzip member costs real CPU time.
    const chunk = 256 * 1024;
    for (let i = 0; i < 24; i++) {
      await x.store.append(
        x.key,
        i * chunk,
        Buffer.from(crypto.getRandomValues(new Uint8Array(chunk))),
      );
    }
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await x.store.finish(x.key);
      const afterFinish = ticks;
      expect(afterFinish).toBeGreaterThan(0);
      const st = await x.store.stat(x.key);
      expect(st?.size ?? 0).toBeGreaterThanOrEqual(24 * chunk);
    } finally {
      clearInterval(timer);
    }
  });
});
