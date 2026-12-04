// The bucket log store (#1012): the S3 client's signing and calls, the move of a finished
// attempt's log to one object (every step, and a crash between the write and the delete), the
// sweeper, ranged reads, retention, project delete, the settings, and the migration op. The shared
// LogStore contract for this store runs in log-store.test.ts against the same fake.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { appendLog, deleteProjectCascade, logSize, openDatabase, quotaUsage } from "../src/db";
import * as s from "../src/db/schema";
import { startBucketSweeper } from "../src/logstore/bucket-sweeper";
import {
  BucketBackend,
  BucketLogStore,
  compactAttempt,
  expireObjects,
  sweepFinished,
} from "../src/logstore/bucket-store";
import { logStoreConfigFromEnv, openBucketBackend } from "../src/logstore/config";
import { setBucketBackend } from "../src/logstore/registry";
import { S3Client, signV4 } from "../src/logstore/s3-client";
import type { LogKey } from "../src/logstore/types";
import { logStoreMigrateOp } from "../src/ops/definitions/log-store-migrate";
import { fakeS3, FAKE_KEY_ID, FAKE_SECRET } from "./s3-fake";
import { seedTenant } from "./ops-helpers";

afterEach(() => setBucketBackend(undefined));

const enc = (t: string) => Buffer.from(t);

async function setup(memberBytes = 16) {
  const db = openDatabase(":memory:");
  const t = await seedTenant(db, "org-a");
  const fake = fakeS3("logs-bucket", "auto");
  const s3 = new S3Client({
    endpoint: "http://s3.test:9000",
    bucket: "logs-bucket",
    region: "auto",
    accessKeyId: FAKE_KEY_ID,
    secretAccessKey: FAKE_SECRET,
    fetch: fake.fetch,
  });
  const be = new BucketBackend(s3, { memberBytes });
  const key: LogKey = { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId };
  const store = new BucketLogStore(db, be);
  const rows = async () => (await db.orm.select().from(s.logChunks)).length;
  const records = () => db.orm.select().from(s.logObjects);
  return { db, t, fake, s3, be, key, store, rows, records };
}

async function fill(x: Awaited<ReturnType<typeof setup>>, n = 40) {
  for (let i = 0; i < n; i++)
    await x.store.append(x.key, i * 9, enc(`line ${String(i).padStart(3, "0")}\n`));
}

describe("the S3 client", () => {
  test("signs like the AWS documentation's GET Object example (SigV4)", () => {
    const id = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
    const secret = ["wJalrXUtnFEMI/K7MDENG", "/bPxRfiCYEXAMPLEKEY"].join("");
    const h = signV4({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      payloadSha256: createHash("sha256").update("").digest("hex"),
      region: "us-east-1",
      service: "s3",
      accessKeyId: id,
      secretAccessKey: secret,
      at: Date.parse("2013-05-24T00:00:00Z"),
      extra: { range: "bytes=0-9" },
    });
    expect(h.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${id}/20130524/us-east-1/s3/aws4_request, ` +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  test("put, get, ranged get, head and delete; a wrong secret is refused", async () => {
    const x = await setup();
    await x.s3.put("a/b c.txt", enc("0123456789"));
    expect((await x.s3.get("a/b c.txt"))?.toString()).toBe("0123456789");
    expect((await x.s3.get("a/b c.txt", [2, 4]))?.toString()).toBe("234");
    expect((await x.s3.head("a/b c.txt"))?.size).toBe(10);
    await x.s3.delete("a/b c.txt");
    expect(await x.s3.get("a/b c.txt")).toBeUndefined();
    expect(await x.s3.head("a/b c.txt")).toBeUndefined();
    const bad = new S3Client({
      endpoint: "http://s3.test:9000",
      bucket: "logs-bucket",
      region: "auto",
      accessKeyId: FAKE_KEY_ID,
      secretAccessKey: "wrong",
      fetch: x.fake.fetch,
    });
    await expect(bad.put("k", enc("x"))).rejects.toThrow(/403 SignatureDoesNotMatch/);
  });

  test("a bad endpoint, bucket or region is refused up front", () => {
    const o = { bucket: "b-ok", region: "auto", accessKeyId: "i", secretAccessKey: "k" };
    expect(() => new S3Client({ ...o, endpoint: "http://u:p@h" })).toThrow(/credentials/);
    expect(() => new S3Client({ ...o, endpoint: "http://h", bucket: "../x" })).toThrow(/bucket/);
    expect(() => new S3Client({ ...o, endpoint: "http://h", region: "A B" })).toThrow(/region/);
  });

  test("every outbound call goes through the net client", () => {
    const src = readFileSync(join(import.meta.dir, "../src/logstore/s3-client.ts"), "utf8");
    expect(src).toContain("createHttpClient");
    expect(src).not.toMatch(/(?<![.\w#])fetch\(/);
    for (const f of ["bucket-store.ts", "bucket-sweeper.ts"]) {
      expect(readFileSync(join(import.meta.dir, `../src/logstore/${f}`), "utf8")).not.toMatch(
        /\bfetch\(/,
      );
    }
  });
});

describe("moving a finished attempt's log to the bucket", () => {
  test("one gzip object per attempt, rows deleted after, recorded size and hash", async () => {
    const x = await setup();
    await fill(x);
    expect(await x.rows()).toBe(40);
    expect(await compactAttempt(x.db, x.be, x.key)).toBe("moved");
    expect(await x.rows()).toBe(0);
    const [rec] = await x.records();
    expect(rec?.objectKey).toMatch(
      new RegExp(`^logs/${x.key.orgId}/${x.key.projectId}/[^/]+/${x.key.attemptId}\\.jsonl\\.gz$`),
    );
    const obj = x.fake.objects.get(rec!.objectKey)!;
    expect(obj.length).toBe(rec!.objectBytes);
    expect(createHash("sha256").update(obj).digest("hex")).toBe(rec!.sha256);
    expect(rec).toMatchObject({ chunks: 40, size: 360, storedBytes: 360 });
    // The whole object is plain gzip: gunzip reads every member, one JSON object per chunk.
    const lines = gunzipSync(obj).toString().trim().split("\n");
    expect(lines.length).toBe(40);
    expect(JSON.parse(lines[1]!)).toEqual({ o: 9, b: enc("line 001\n").toString("base64") });
    expect(JSON.parse(rec!.members).length).toBeGreaterThan(5);
    // Moving again changes nothing.
    expect(await compactAttempt(x.db, x.be, x.key)).toBe("already");
  });

  test("the rows stay when the write is not verified", async () => {
    const x = await setup();
    await fill(x, 5);
    x.fake.corrupt = true;
    await expect(compactAttempt(x.db, x.be, x.key)).rejects.toThrow(/bucket/);
    expect(await x.rows()).toBe(5);
    expect(await x.records()).toEqual([]);
    x.fake.corrupt = false;
    x.fake.down = new Error("connection refused");
    await expect(compactAttempt(x.db, x.be, x.key)).rejects.toThrow(/connection refused/);
    expect(await x.rows()).toBe(5);
    x.fake.down = undefined;
    expect(await compactAttempt(x.db, x.be, x.key)).toBe("moved");
  });

  test("a crash after the write and before the record leaves the rows; a retry completes", async () => {
    const x = await setup();
    await fill(x, 8);
    const crash = new BucketBackend(x.s3, {
      memberBytes: 16,
      afterWrite: () => {
        throw new Error("crash after write");
      },
    });
    await expect(compactAttempt(x.db, crash, x.key)).rejects.toThrow(/crash after write/);
    expect(x.fake.objects.size).toBe(1);
    expect(await x.rows()).toBe(8);
    expect(await x.records()).toEqual([]);
    // Reads are still served, from the rows.
    expect(await x.store.stat(x.key)).toEqual({ chunks: 8, size: 72 });
    expect(await compactAttempt(x.db, x.be, x.key)).toBe("moved");
    expect(x.fake.objects.size).toBe(1);
    expect(await x.rows()).toBe(0);
  });

  test("a crash between the record and the delete leaves both copies; the sweeper finishes it", async () => {
    const x = await setup();
    await fill(x, 8);
    await x.db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 1000 })
      .where(eq(s.jobAttempts.id, x.key.attemptId));
    const crash = new BucketBackend(x.s3, {
      memberBytes: 16,
      afterRecord: () => {
        throw new Error("crash before delete");
      },
    });
    await expect(compactAttempt(x.db, crash, x.key)).rejects.toThrow(/crash before delete/);
    expect(await x.rows()).toBe(8);
    expect((await x.records()).length).toBe(1);
    // Both copies exist and agree; a read is served from the object.
    expect(await x.store.stat(x.key)).toEqual({ chunks: 8, size: 72 });
    const calls = x.fake.calls.length;
    const r = await sweepFinished(x.db, x.be, { now: 1_000_000, graceMs: 0, limit: 10 });
    expect(r).toMatchObject({ scanned: 1, moved: 1, failed: 0 });
    expect(await x.rows()).toBe(0);
    // It verified the object (a HEAD) and did not write it again.
    expect(x.fake.calls.slice(calls).map((c) => c.method)).toEqual(["HEAD"]);
    expect((await x.store.read(x.key)).length).toBe(8);
  });

  test("the sweeper leaves a running attempt and a recent finish alone", async () => {
    const x = await setup();
    await fill(x, 3);
    const args = { now: 100_000, graceMs: 60_000, limit: 10 };
    expect((await sweepFinished(x.db, x.be, args)).scanned).toBe(0);
    await x.db.orm
      .update(s.jobAttempts)
      .set({ state: "failure", finishedAt: 90_000 })
      .where(eq(s.jobAttempts.id, x.key.attemptId));
    expect((await sweepFinished(x.db, x.be, args)).scanned).toBe(0);
    expect((await sweepFinished(x.db, x.be, { ...args, now: 200_000 })).moved).toBe(1);
    expect(await x.rows()).toBe(0);
  });

  test("a chunk that arrives after the move joins the object on the next move", async () => {
    const x = await setup();
    await fill(x, 4);
    await compactAttempt(x.db, x.be, x.key);
    await x.store.append(x.key, 1000, enc("late\n"));
    expect(await compactAttempt(x.db, x.be, x.key)).toBe("moved");
    expect(await x.rows()).toBe(0);
    expect((await x.store.stat(x.key)).chunks).toBe(5);
    expect((await x.store.read(x.key, 1000))[0]?.bytes.toString()).toBe("late\n");
    expect((await x.store.range(x.key, 0, 9)).toString()).toBe("line 000\n");
  });

  test("rows that change while the object is built are not deleted", async () => {
    const x = await setup();
    await fill(x, 4);
    const racing = new BucketBackend(x.s3, {
      memberBytes: 16,
      afterRecord: async () => {
        await x.store.append(x.key, 5000, enc("racing\n"));
      },
    });
    expect(await compactAttempt(x.db, racing, x.key)).toBe("changed");
    expect(await x.rows()).toBe(5);
    expect(await compactAttempt(x.db, x.be, x.key)).toBe("moved");
    expect((await x.store.stat(x.key)).chunks).toBe(5);
  });
});

describe("reads of a finished attempt", () => {
  test("a tail and a range fetch only the members they need", async () => {
    const x = await setup(64);
    await fill(x, 400);
    await compactAttempt(x.db, x.be, x.key);
    const total = x.fake.objects.get((await x.records())[0]!.objectKey)!.length;
    x.fake.calls.length = 0;
    x.fake.bytesServed = 0;
    const t = await x.store.tail(x.key, 18);
    expect(t.bytes.toString()).toBe("line 398\nline 399\n");
    expect(x.fake.bytesServed).toBeLessThan(total / 10);
    const gets = x.fake.calls.filter((c) => c.method === "GET");
    expect(gets.length).toBeGreaterThan(0);
    for (const g of gets) expect(g.range).toMatch(/^bytes=\d+-\d+$/);
    // A second read of the same member comes from the cache.
    const before = x.fake.calls.length;
    await x.store.tail(x.key, 18);
    expect(x.fake.calls.length).toBe(before);
  });

  test("grep scans the object from a cursor", async () => {
    const x = await setup(64);
    await fill(x, 100);
    await compactAttempt(x.db, x.be, x.key);
    const q = { pattern: "line 05", regex: false, ignoreCase: false, from: 0, limit: 3 };
    const first = await x.store.grep(x.key, q);
    expect(first.hits).toEqual([450, 459, 468]);
    const rest = await x.store.grep(x.key, { ...q, limit: 20, from: first.next! });
    expect(rest.hits).toEqual([477, 486, 495, 504, 513, 522, 531]);
    expect(rest.next).toBeNull();
  });

  test("a missing object is an error, not an empty log", async () => {
    const x = await setup();
    await fill(x, 3);
    await compactAttempt(x.db, x.be, x.key);
    x.fake.objects.clear();
    await expect(x.store.read(x.key)).rejects.toThrow(/missing/);
  });

  test("repos read a finished attempt through the registry", async () => {
    const x = await setup();
    setBucketBackend(x.be);
    expect(await appendLog(x.db, x.t.scope, x.t.attemptId, 0, enc("hello\n"))).toBe(true);
    await compactAttempt(x.db, x.be, x.key);
    expect(await logSize(x.db, x.t.scope, x.t.attemptId)).toBe(6);
  });
});

describe("quota, deletes and retention", () => {
  test("orgBytes counts rows and recorded sizes, and never lists the bucket", async () => {
    const x = await setup();
    await fill(x, 10);
    await compactAttempt(x.db, x.be, x.key);
    await x.store.append(x.key, 1000, enc("12345"));
    x.fake.calls.length = 0;
    expect(await x.store.orgBytes(x.key.orgId)).toBe(10 * 9 + 5);
    expect(x.fake.calls).toEqual([]);
    setBucketBackend(x.be);
    const u = await quotaUsage(x.db, x.key.orgId, Date.now(), { maxLogBytes: 1_000_000 });
    expect(u.logBytes).toBe(95);
  });

  test("deleteAttempt removes the object and its record", async () => {
    const x = await setup();
    await fill(x, 3);
    await compactAttempt(x.db, x.be, x.key);
    await x.store.deleteAttempt(x.key);
    expect(x.fake.objects.size).toBe(0);
    expect(await x.records()).toEqual([]);
    expect(await x.store.read(x.key)).toEqual([]);
  });

  test("deleteProject and the project cascade remove the project's objects", async () => {
    const x = await setup();
    await fill(x, 3);
    await compactAttempt(x.db, x.be, x.key);
    await x.store.deleteProject(x.key.orgId, x.key.projectId);
    expect(x.fake.objects.size).toBe(0);
    expect(await x.records()).toEqual([]);

    const y = await setup();
    setBucketBackend(y.be);
    await fill(y, 3);
    await compactAttempt(y.db, y.be, y.key);
    expect(y.fake.objects.size).toBe(1);
    expect(await deleteProjectCascade(y.db, y.t.scope, y.key.projectId)).toBe(true);
    await Bun.sleep(20);
    expect(y.fake.objects.size).toBe(0);
    expect(await y.records()).toEqual([]);
  });

  test("retention deletes objects older than the cutoff and keeps newer ones", async () => {
    const x = await setup();
    await fill(x, 3);
    await x.db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 5_000 })
      .where(eq(s.jobAttempts.id, x.key.attemptId));
    await compactAttempt(x.db, x.be, x.key);
    expect(await expireObjects(x.db, x.be, { cutoff: 4_000, limit: 10 })).toBe(0);
    expect(x.fake.objects.size).toBe(1);
    expect(await expireObjects(x.db, x.be, { cutoff: 6_000, limit: 10 })).toBe(1);
    expect(x.fake.objects.size).toBe(0);
    expect(await x.store.stat(x.key)).toEqual({ chunks: 0, size: 0 });
  });

  test("the sweeper applies log_retention_days", async () => {
    const x = await setup();
    await fill(x, 3);
    await x.db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 1_000 })
      .where(eq(s.jobAttempts.id, x.key.attemptId));
    const logs: string[] = [];
    const sw = startBucketSweeper(x.db, x.be, {
      retentionDays: async () => 30,
      now: () => 1_000 + 31 * 86_400_000,
      intervalMs: 3_600_000,
      graceMs: 0,
      log: (m) => logs.push(m),
    });
    await sw.runOnce();
    sw.stop();
    // The first pass moved it, the retention pass in the same tick deleted it.
    expect(logs.join("\n")).toMatch(/moved 1 finished log/);
    expect(logs.join("\n")).toMatch(/deleted 1 log object/);
    expect(x.fake.objects.size).toBe(0);
  });
});

describe("settings and boot", () => {
  const env = {
    TURNTABLE_LOG_STORE: "bucket",
    TURNTABLE_LOG_BUCKET_ENDPOINT: "https://acct.r2.example",
    TURNTABLE_LOG_BUCKET_NAME: "tt-logs",
    TURNTABLE_LOG_BUCKET_ACCESS_KEY_ID: "id",
    TURNTABLE_LOG_BUCKET_SECRET_ACCESS_KEY: "key",
  };

  test("a good config parses; region defaults to auto", () => {
    expect(logStoreConfigFromEnv(env)).toMatchObject({
      kind: "bucket",
      options: { endpoint: "https://acct.r2.example", bucket: "tt-logs", region: "auto" },
    });
    expect(
      logStoreConfigFromEnv({ ...env, TURNTABLE_LOG_BUCKET_REGION: "eu-west-1" }),
    ).toMatchObject({ options: { region: "eu-west-1" } });
  });

  test("each missing or bad setting refuses to start", () => {
    for (const k of [
      "TURNTABLE_LOG_BUCKET_ENDPOINT",
      "TURNTABLE_LOG_BUCKET_NAME",
      "TURNTABLE_LOG_BUCKET_ACCESS_KEY_ID",
      "TURNTABLE_LOG_BUCKET_SECRET_ACCESS_KEY",
    ]) {
      expect(() => logStoreConfigFromEnv({ ...env, [k]: "" })).toThrow(new RegExp(k));
    }
    expect(() => logStoreConfigFromEnv({ ...env, TURNTABLE_LOG_BUCKET_ENDPOINT: "nope" })).toThrow(
      /URL/,
    );
    expect(() =>
      logStoreConfigFromEnv({ ...env, TURNTABLE_LOG_BUCKET_ENDPOINT: "ftp://h" }),
    ).toThrow(/http/);
    expect(() => logStoreConfigFromEnv({ ...env, TURNTABLE_LOG_BUCKET_NAME: "A_B" })).toThrow(
      /bucket/,
    );
    expect(() => logStoreConfigFromEnv({ ...env, TURNTABLE_LOG_CACHE_MIB: "0" })).toThrow(
      /TURNTABLE_LOG_CACHE_MIB/,
    );
  });

  test("boot probes the bucket: an unreachable one stops the boot, the probe leaves nothing", async () => {
    const cfg = logStoreConfigFromEnv({
      ...env,
      TURNTABLE_LOG_BUCKET_ENDPOINT: "http://127.0.0.1:1",
    });
    await expect(openBucketBackend(cfg)).rejects.toThrow(/log bucket is not usable/);
    expect(await openBucketBackend({ kind: "db" })).toBeUndefined();
  });
});

describe("log_store_migrate with the bucket store", () => {
  test("moves finished attempts in batches with progress, and again changes nothing", async () => {
    const x = await setup();
    setBucketBackend(x.be);
    await fill(x, 6);
    await x.db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 1_000 })
      .where(eq(s.jobAttempts.id, x.key.attemptId));
    const run = (i: { limit?: number; after?: string }) =>
      logStoreMigrateOp.handler(
        { db: x.db, now: () => 10 * 86_400_000 } as never,
        i as never,
      ) as Promise<{
        attempts: number;
        copied: number;
        remaining?: number;
        next?: string | null;
      }>;
    const first = await run({ limit: 5 });
    expect(first).toMatchObject({ attempts: 1, copied: 1, remaining: 0, next: null });
    expect(await x.rows()).toBe(0);
    const again = await run({});
    expect(again).toMatchObject({ attempts: 0, copied: 0, remaining: 0 });
    expect((await x.store.stat(x.key)).chunks).toBe(6);
  });
});
