// The log adapters (#1012): the S3 client, the disk adapter (index, rotation, running attempts), the
// s3 adapter (spool, one verified object on finish, crash recovery, ranged reads, retention), the
// fallthrough to log_chunks, the settings and boot checks, the finish hook, and the migration op.
// The LogStore contract for every adapter runs in log-store.test.ts against the same fakes.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { appendLog, createAttempt, logSize, openDatabase, readLog, updateAttempt } from "../src/db";
import * as s from "../src/db/schema";
import { logStoreConfig, openLogStore } from "../src/logstore/config";
import { DiskLogStore } from "../src/logstore/disk-store";
import { migrateLogs } from "../src/logstore/migrate";
import { startLogSweeper } from "../src/logstore/log-sweeper";
import { checkLogStorage } from "../src/doctor/checks";
import { setLogStore, setLogStoreFactory, setLogStoreInfo } from "../src/logstore/registry";
import { S3Client, signV4 } from "../src/logstore/s3-client";
import { objectKeyOf, S3LogStore } from "../src/logstore/s3-store";
import type { LogKey, LogStore } from "../src/logstore/types";
import { logStoreMigrateOp } from "../src/ops/definitions/log-store-migrate";
import { fakeS3, FAKE_KEY_ID, FAKE_SECRET } from "./s3-fake";
import { seedTenant } from "./ops-helpers";

const cleanups: (() => void)[] = [];
afterEach(() => {
  setLogStore(undefined);
  setLogStoreFactory(undefined);
  setLogStoreInfo(undefined);
  for (const c of cleanups.splice(0)) c();
});

const enc = (t: string) => Buffer.from(t);
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "tt-adapters-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const DAY = 86_400_000;
const K = (n: number): LogKey => ({ orgId: "org1", projectId: "proj1", attemptId: `att${n}` });

function setup(memberBytes = 16, hooks: ConstructorParameters<typeof S3LogStore>[2] = {}) {
  const fake = fakeS3("logs-bucket", "auto");
  const s3 = new S3Client({
    endpoint: "http://s3.test:9000",
    bucket: "logs-bucket",
    region: "auto",
    accessKeyId: FAKE_KEY_ID,
    secretAccessKey: FAKE_SECRET,
    fetch: fake.fetch,
  });
  const dir = tmp();
  const spool = new DiskLogStore(dir);
  const store = new S3LogStore(s3, spool, { memberBytes, ...hooks });
  return { fake, s3, dir, spool, store };
}

async function fill(store: LogStore, key: LogKey, n = 40) {
  for (let i = 0; i < n; i++)
    await store.append(key, i * 9, enc(`line ${String(i).padStart(3, "0")}\n`));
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
    const x = setup();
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

  test("list pages through a prefix; put carries metadata that head returns", async () => {
    const x = setup();
    for (const k of ["logs/a/1", "logs/a/2", "logs/a/3", "logs/b/1"])
      await x.s3.put(k, enc("xy"), { "tt-index": "1-2" });
    const seen: string[] = [];
    let token: string | undefined;
    do {
      const page = await x.s3.list("logs/a/", token);
      seen.push(...page.objects.map((o) => `${o.key}:${o.size}`));
      token = page.next;
    } while (token);
    expect(seen).toEqual(["logs/a/1:2", "logs/a/2:2", "logs/a/3:2"]);
    expect((await x.s3.head("logs/b/1"))?.meta["tt-index"]).toBe("1-2");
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
    for (const f of ["s3-store.ts", "log-sweeper.ts", "disk-store.ts", "config.ts"]) {
      expect(readFileSync(join(import.meta.dir, `../src/logstore/${f}`), "utf8")).not.toMatch(
        /\bfetch\(/,
      );
    }
  });
});

describe("the disk adapter", () => {
  test("files and a sidecar index under <dir>/<org>/<project>; a new process reads them back", async () => {
    const dir = tmp();
    const a = new DiskLogStore(dir);
    await fill(a, K(1), 5);
    await a.append(K(1), 0, enc("ignored\n"));
    expect(existsSync(join(dir, "org1", "proj1", "att1.log"))).toBe(true);
    expect(statSync(join(dir, "org1", "proj1", "att1.idx")).size).toBe(5 * 20);
    const b = new DiskLogStore(dir);
    expect(await b.stat(K(1))).toEqual({ chunks: 5, size: 45 });
    expect((await b.range(K(1), 9, 18)).toString()).toBe("line 001\n");
    expect((await b.tail(K(1), 9)).bytes.toString()).toBe("line 004\n");
  });

  test("an append in flight survives cache eviction: no two chunks share a position", async () => {
    const dir = tmp();
    const a = new DiskLogStore(dir);
    const first = a.append(K(1), 0, enc("aaaa"));
    const others = Array.from({ length: 528 }, (_, i) => a.stat(K(i + 2)));
    const second = a.append(K(1), 4, enc("bbbb"));
    await Promise.all([first, second, ...others]);
    await a.append(K(1), 8, enc("cccc"));
    const b = new DiskLogStore(dir);
    expect((await b.range(K(1), 0, 12)).toString()).toBe("aaaabbbbcccc");
  });

  test("an unindexed tail (a crash between the data and its index) and a torn index record are ignored", async () => {
    const dir = tmp();
    const a = new DiskLogStore(dir);
    await fill(a, K(1), 3);
    appendFileSync(join(dir, "org1", "proj1", "att1.log"), "orphan bytes");
    appendFileSync(join(dir, "org1", "proj1", "att1.idx"), Buffer.alloc(7));
    const b = new DiskLogStore(dir);
    expect(await b.stat(K(1))).toEqual({ chunks: 3, size: 27 });
    await b.append(K(1), 27, enc("line 003\n"));
    expect((await b.range(K(1), 27, 36)).toString()).toBe("line 003\n");
    expect(await new DiskLogStore(dir).stat(K(1))).toEqual({ chunks: 4, size: 36 });
  });

  test("out-of-order chunks read back in order, and ids that could escape the directory are refused", async () => {
    const a = new DiskLogStore(tmp());
    await a.append(K(1), 9, enc("two\n"));
    await a.append(K(1), 0, enc("one\n"));
    expect((await a.read(K(1))).map((c) => c.bytes.toString())).toEqual(["one\n", "two\n"]);
    await expect(a.append({ ...K(1), attemptId: "../x" }, 0, enc("x"))).rejects.toThrow(/unsafe/);
  });

  test("rotation: retention by days removes only finished attempts", async () => {
    const dir = tmp();
    const a = new DiskLogStore(dir);
    for (const n of [1, 2, 3]) await fill(a, K(n), 2);
    await a.finish(K(1));
    await a.finish(K(2));
    // Attempt 1 finished 40 days ago, 2 finished now, 3 is still running (no marker) and is old.
    const old = new Date(Date.now() - 40 * DAY);
    utimesSync(join(dir, "org1", "proj1", "att1.fin"), old, old);
    const r = await a.sweep({ now: Date.now(), retentionMs: 30 * DAY, maxBytes: 0 });
    expect(r.removed).toBe(1);
    expect((await a.stat(K(1))).chunks).toBe(0);
    expect((await a.stat(K(2))).chunks).toBe(2);
    expect((await a.stat(K(3))).chunks).toBe(2);
  });

  test("rotation: the byte cap removes the oldest finished attempts first and never a running one", async () => {
    const dir = tmp();
    const a = new DiskLogStore(dir);
    for (const n of [1, 2, 3, 4]) await fill(a, K(n), 2); // 18 bytes each
    for (const n of [1, 2, 3]) await a.finish(K(n));
    const at = (n: number, daysAgo: number) => {
      const d = new Date(Date.now() - daysAgo * DAY);
      utimesSync(join(dir, "org1", "proj1", `att${n}.fin`), d, d);
    };
    at(1, 3);
    at(2, 2);
    at(3, 1);
    // 72 bytes held, cap 40: attempts 1 then 2 go; 3 (finished) and 4 (running) stay.
    const r = await a.sweep({ now: Date.now(), retentionMs: 30 * DAY, maxBytes: 40 });
    expect(r.removed).toBe(2);
    expect((await a.stat(K(1))).chunks + (await a.stat(K(2))).chunks).toBe(0);
    expect((await a.stat(K(3))).chunks).toBe(2);
    expect((await a.stat(K(4))).chunks).toBe(2);
    // Even far over the cap, a running attempt stays.
    const r2 = await a.sweep({ now: Date.now(), retentionMs: 30 * DAY, maxBytes: 1 });
    expect(r2.removed).toBe(1);
    expect((await a.stat(K(4))).chunks).toBe(2);
  });

  test("an attempt with no marker counts as finished only after a whole idle retention", async () => {
    const dir = tmp();
    const a = new DiskLogStore(dir);
    await fill(a, K(1), 2);
    const old = new Date(Date.now() - 40 * DAY);
    utimesSync(join(dir, "org1", "proj1", "att1.log"), old, old);
    expect((await a.sweep({ now: Date.now(), retentionMs: 30 * DAY, maxBytes: 0 })).removed).toBe(
      1,
    );
  });

  test("deleteProject removes the project's directory and nothing else", async () => {
    const a = new DiskLogStore(tmp());
    await fill(a, K(1), 1);
    await fill(a, { orgId: "org1", projectId: "proj2", attemptId: "x" }, 1);
    await a.deleteProject("org1", "proj1");
    expect((await a.stat(K(1))).chunks).toBe(0);
    expect((await a.stat({ orgId: "org1", projectId: "proj2", attemptId: "x" })).chunks).toBe(1);
  });
});

describe("the s3 adapter", () => {
  test("a running attempt is served from the spool with no bucket calls", async () => {
    const x = setup();
    await fill(x.store, K(1), 5);
    expect((await x.store.tail(K(1), 9)).bytes.toString()).toBe("line 004\n");
    expect((await x.store.read(K(1), 27)).length).toBe(2);
    expect(x.fake.calls).toEqual([]);
    expect(x.fake.objects.size).toBe(0);
  });

  test("finish uploads one gzip object with its index, verifies it, and deletes the spool", async () => {
    const x = setup();
    await fill(x.store, K(1));
    await x.store.finish(K(1));
    expect([...x.fake.objects.keys()]).toEqual([objectKeyOf(K(1))]);
    expect(existsSync(join(x.dir, "org1", "proj1", "att1.log"))).toBe(false);
    const methods = x.fake.calls.map((c) => c.method);
    expect(methods.indexOf("PUT")).toBeLessThan(methods.lastIndexOf("HEAD"));
    // `gunzip` reads the whole object: every chunk's JSON line, then the index line.
    const lines = gunzipSync(x.fake.objects.get(objectKeyOf(K(1))) as Buffer)
      .toString("utf8")
      .trim()
      .split("\n");
    expect(lines.length).toBe(41);
    expect(JSON.parse(lines[40] as string).index.chunks).toBe(40);
    // Reads now come from the object, and a second finish changes nothing.
    expect((await x.store.stat(K(1))).chunks).toBe(40);
    await x.store.finish(K(1));
    expect(x.fake.objects.size).toBe(1);
  });

  test("an ETag that is not the MD5 (SSE-KMS) does not fail the finish", async () => {
    const x = setup();
    x.fake.kmsEtag = true;
    await fill(x.store, K(1));
    await x.store.finish(K(1));
    expect(existsSync(join(x.dir, "org1", "proj1", "att1.log"))).toBe(false);
  });

  test("a tail and a range fetch only the members they need", async () => {
    const x = setup(64);
    await fill(x.store, K(1), 200);
    await x.store.finish(K(1));
    const total = x.fake.objects.get(objectKeyOf(K(1)))!.length;
    const fresh = new S3LogStore(x.s3, new DiskLogStore(tmp()), { memberBytes: 64 });
    x.fake.bytesServed = 0;
    const t = await fresh.tail(K(1), 20);
    expect(t.bytes.toString()).toBe(["line 197\n", "line 198\n", "line 199\n"].join("").slice(-20));
    expect((await fresh.range(K(1), 900, 918)).toString()).toBe("line 100\nline 101\n");
    expect(x.fake.bytesServed).toBeLessThan(total / 4);
  });

  test("grep scans the object from a cursor", async () => {
    const x = setup();
    await fill(x.store, K(1), 30);
    await x.store.finish(K(1));
    const q = { pattern: "line 01", regex: false, ignoreCase: false, from: 0, limit: 3 };
    const first = await x.store.grep(K(1), q);
    expect(first.hits).toEqual([90, 99, 108]);
    const next = await x.store.grep(K(1), { ...q, from: first.next as number, limit: 10 });
    expect(next.hits.length).toBe(7);
    expect(next.next).toBeNull();
  });

  test("a failed or unverified write keeps the spool and a retry completes it", async () => {
    let boom = true;
    const x = setup(16, {
      afterWrite: () => {
        if (boom) throw new Error("crash after write");
      },
    });
    await fill(x.store, K(1), 6);
    await expect(x.store.finish(K(1))).rejects.toThrow(/crash after write/);
    expect((await x.store.read(K(1))).length).toBe(6);
    boom = false;
    await x.store.finish(K(1));
    expect(existsSync(join(x.dir, "org1", "proj1", "att1.log"))).toBe(false);
    expect((await x.store.read(K(1))).length).toBe(6);

    const y = setup();
    y.fake.corrupt = true;
    await fill(y.store, K(1), 3);
    await expect(y.store.finish(K(1))).rejects.toThrow(/does not hold|does not match/);
    expect(existsSync(join(y.dir, "org1", "proj1", "att1.log"))).toBe(true);
  });

  test("a crash between the verified write and the spool delete leaves both; reads merge; recovery finishes", async () => {
    let crash = true;
    const x = setup(16, {
      afterVerify: () => {
        if (crash) throw new Error("crash after verify");
      },
    });
    await fill(x.store, K(1), 6);
    await expect(x.store.finish(K(1))).rejects.toThrow(/crash after verify/);
    expect(x.fake.objects.size).toBe(1);
    expect(existsSync(join(x.dir, "org1", "proj1", "att1.log"))).toBe(true);
    // A new process: both copies exist and read as one log, without duplicates.
    const again = new S3LogStore(x.s3, new DiskLogStore(x.dir), { memberBytes: 16 });
    expect(await again.stat(K(1))).toEqual({ chunks: 6, size: 54 });
    expect((await again.range(K(1), 0, 54)).toString()).toBe(
      Array.from({ length: 6 }, (_, i) => `line ${String(i).padStart(3, "0")}\n`).join(""),
    );
    crash = false;
    const r = await again.recover(async () => false);
    expect(r).toMatchObject({ uploaded: 1, failed: 0 });
    expect(existsSync(join(x.dir, "org1", "proj1", "att1.log"))).toBe(false);
    expect((await again.stat(K(1))).chunks).toBe(6);
  });

  test("boot recovery uploads a spool of an attempt the database says is over, and leaves a running one", async () => {
    const x = setup();
    await fill(x.store, K(1), 3);
    await fill(x.store, K(2), 3);
    const fresh = new S3LogStore(x.s3, new DiskLogStore(x.dir), { memberBytes: 16 });
    const r = await fresh.recover(async (k) => k.attemptId === "att1");
    expect(r).toMatchObject({ uploaded: 1, failed: 0 });
    expect(x.fake.objects.has(objectKeyOf(K(1)))).toBe(true);
    expect(x.fake.objects.has(objectKeyOf(K(2)))).toBe(false);
    expect((await fresh.stat(K(2))).chunks).toBe(3);
  });

  test("a bucket outage during recovery is reported and the spool stays for the next tick", async () => {
    const x = setup();
    await fill(x.store, K(1), 3);
    x.fake.down = new Error("connection refused");
    const r = await x.store.recover(async () => true);
    expect(r.failed).toBe(1);
    expect(r.errors[0]).toContain("att1");
    x.fake.down = undefined;
    expect((await x.store.recover(async () => true)).uploaded).toBe(1);
  });

  test("a chunk that arrives after the finish is merged by the next one", async () => {
    const x = setup();
    await fill(x.store, K(1), 3);
    await x.store.finish(K(1));
    await x.store.append(K(1), 27, enc("late\n"));
    expect((await x.store.stat(K(1))).chunks).toBe(4);
    expect((await x.store.tail(K(1), 5)).bytes.toString()).toBe("late\n");
    await x.store.finish(K(1));
    expect(existsSync(join(x.dir, "org1", "proj1", "att1.log"))).toBe(false);
    expect((await x.store.stat(K(1))).chunks).toBe(4);
  });

  test("retention deletes objects older than the cutoff across list pages", async () => {
    const x = setup();
    for (const n of [1, 2, 3, 4, 5]) {
      await fill(x.store, K(n), 2);
      await x.store.finish(K(n));
    }
    x.fake.modified.set(objectKeyOf(K(1)), Date.now() - 40 * DAY);
    x.fake.modified.set(objectKeyOf(K(4)), Date.now() - 40 * DAY);
    const r = await x.store.expire({ cutoff: Date.now() - 30 * DAY, pages: 10 });
    expect(r.deleted).toBe(2);
    expect(x.fake.objects.size).toBe(3);
  });

  test("deleteAttempt, deleteProject and orgBytes cover the object and the spool", async () => {
    const x = setup();
    await fill(x.store, K(1), 4);
    await x.store.finish(K(1));
    await fill(x.store, K(2), 4);
    const other = { orgId: "org2", projectId: "p", attemptId: "z" };
    await fill(x.store, other, 4);
    await x.store.finish(other);
    const mine = await x.store.orgBytes("org1");
    expect(mine).toBeGreaterThan(36);
    await x.store.deleteAttempt(K(1));
    expect(x.fake.objects.has(objectKeyOf(K(1)))).toBe(false);
    await x.store.deleteProject("org1", "proj1");
    expect((await x.store.stat(K(2))).chunks).toBe(0);
    expect(await x.store.orgBytes("org1")).toBe(0);
    expect(x.fake.objects.has(objectKeyOf(other))).toBe(true);
  });

  test("the sweeper uploads spools of finished attempts and applies log_retention_days", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const x = setup();
    const key = { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId };
    await fill(x.store, key, 3);
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 1_000 })
      .where(eq(s.jobAttempts.id, t.attemptId));
    const sw = startLogSweeper(db, x.store, {
      retentionDays: async () => 30,
      maxBytes: async () => 0,
      intervalMs: 3_600_000,
    });
    await sw.runOnce();
    sw.stop();
    expect(x.fake.objects.has(objectKeyOf(key))).toBe(true);
    x.fake.modified.set(objectKeyOf(key), Date.now() - 31 * DAY);
    const sw2 = startLogSweeper(db, x.store, {
      retentionDays: async () => 30,
      maxBytes: async () => 0,
      intervalMs: 3_600_000,
    });
    await sw2.runOnce();
    sw2.stop();
    expect(x.fake.objects.size).toBe(0);
  });
});

describe("settings and boot", () => {
  const inputs = {
    dataDir: "/data",
    dir: "",
    s3: { endpoint: "https://acct.r2.example", bucket: "tt-logs", region: "auto" },
    env: {
      TURNTABLE_LOG_S3_ACCESS_KEY_ID: "id",
      TURNTABLE_LOG_S3_SECRET_ACCESS_KEY: "key",
    } as Record<string, string | undefined>,
  };

  test("disk defaults to <data dir>/logs; s3 parses and spools under the data dir", () => {
    expect(logStoreConfig("disk", inputs)).toEqual({ kind: "disk", dir: "/data/logs" });
    expect(logStoreConfig("s3", inputs)).toMatchObject({
      kind: "s3",
      spoolDir: "/data/log-spool",
      options: { endpoint: "https://acct.r2.example", bucket: "tt-logs", region: "auto" },
    });
  });

  test("each missing or bad s3 setting refuses to start with a message that names it", () => {
    for (const [patch, re] of [
      [{ s3: { ...inputs.s3, endpoint: "" } }, /ENDPOINT/],
      [{ s3: { ...inputs.s3, bucket: "" } }, /BUCKET/],
      [{ env: { ...inputs.env, TURNTABLE_LOG_S3_ACCESS_KEY_ID: "" } }, /ACCESS_KEY_ID/],
      [{ env: { ...inputs.env, TURNTABLE_LOG_S3_SECRET_ACCESS_KEY: "" } }, /SECRET_ACCESS_KEY/],
      [{ s3: { ...inputs.s3, endpoint: "nope" } }, /URL/],
      [{ s3: { ...inputs.s3, endpoint: "ftp://h" } }, /http/],
      [{ s3: { ...inputs.s3, bucket: "A_B" } }, /bucket/],
      [{ env: { ...inputs.env, TURNTABLE_LOG_CACHE_MIB: "0" } }, /TURNTABLE_LOG_CACHE_MIB/],
    ] as const) {
      expect(() => logStoreConfig("s3", { ...inputs, ...patch })).toThrow(re);
    }
  });

  test("boot probes the bucket and the directories: a bad one stops the boot", async () => {
    const dir = tmp();
    const cfg = logStoreConfig("s3", {
      ...inputs,
      dataDir: dir,
      s3: { ...inputs.s3, endpoint: "http://127.0.0.1:1" },
    });
    await expect(openLogStore(cfg, () => {})).rejects.toThrow(/log bucket is not usable/);
    const file = join(dir, "afile");
    writeFileSync(file, "x");
    await expect(openLogStore({ kind: "disk", dir: join(file, "logs") }, () => {})).rejects.toThrow(
      /log directory .* is not writable/,
    );
    expect(await openLogStore({ kind: "sqlite" }, () => {})).toBeUndefined();
    expect(await openLogStore({ kind: "disk", dir: join(dir, "ok") }, () => {})).toBeInstanceOf(
      DiskLogStore,
    );
  });
});

describe("reads fall through to log_chunks", () => {
  test("an attempt only in the database stays readable after the adapter changes, and new chunks go to the adapter", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    await appendLog(db, t.scope, t.attemptId, 0, enc("old line\n"));
    const disk = new DiskLogStore(tmp());
    setLogStore(disk);
    expect((await readLog(db, t.scope, t.attemptId)).map((c) => c.bytes.toString())).toEqual([
      "old line\n",
    ]);
    expect(await logSize(db, t.scope, t.attemptId)).toBe(9);
    await appendLog(db, t.scope, t.attemptId, 9, enc("new\n"));
    const key = { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId };
    expect((await disk.read(key)).map((c) => c.bytes.toString())).toEqual(["new\n"]);
    // The adapter holds the attempt now, so it answers alone.
    expect(await logSize(db, t.scope, t.attemptId)).toBe(13);
  });

  test("another org's scope reads nothing through the fallthrough", async () => {
    const db = openDatabase(":memory:");
    const a = await seedTenant(db, "org-a");
    const b = await seedTenant(db, "org-b");
    await appendLog(db, a.scope, a.attemptId, 0, enc("secret\n"));
    setLogStore(new DiskLogStore(tmp()));
    expect(await readLog(db, b.scope, a.attemptId)).toEqual([]);
    expect(await logSize(db, b.scope, a.attemptId)).toBe(0);
  });
});

describe("the attempt's end finishes its log", () => {
  test("updateAttempt to a finished state calls finish after commit, once", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const calls: string[] = [];
    const disk = new DiskLogStore(tmp());
    const spy: LogStore = Object.create(disk, {
      finish: { value: async (k: LogKey) => void calls.push(k.attemptId) },
    });
    setLogStore(spy);
    await updateAttempt(db, t.scope, t.attemptId, { state: "running" });
    expect(calls).toEqual([]);
    await updateAttempt(db, t.scope, t.attemptId, { state: "success", exitCode: 0 });
    expect(calls).toEqual([t.attemptId]);
  });
});

describe("log_store_migrate between adapters", () => {
  type Out = {
    attempts: number;
    copied: number;
    skipped: number;
    verified: number;
    mismatches: string[];
    next: string | null;
  };

  async function world() {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const key = { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId };
    for (let i = 0; i < 6; i++)
      await appendLog(db, t.scope, t.attemptId, i * 9, enc(`line ${String(i).padStart(3, "0")}\n`));
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 1_000 })
      .where(eq(s.jobAttempts.id, t.attemptId));
    return { db, t, key };
  }
  const run = (db: unknown, i: Record<string, unknown>) =>
    logStoreMigrateOp.handler({ db, now: () => Date.now() } as never, i as never) as Promise<Out>;

  test("sqlite to disk in batches with progress; a second run changes nothing", async () => {
    const x = await world();
    const disk = new DiskLogStore(tmp());
    setLogStore(disk);
    setLogStoreFactory(async (k) => (k === "disk" ? disk : undefined));
    const first = await run(x.db, { limit: 1 });
    expect(first).toMatchObject({ attempts: 1, copied: 1, verified: 1, mismatches: [] });
    expect(first.next).toBe(x.key.attemptId);
    expect(await disk.stat(x.key)).toEqual({ chunks: 6, size: 54 });
    expect(await disk.isFinished(x.key)).toBe(true);
    const done = await run(x.db, { limit: 1, after: first.next as string });
    expect(done).toMatchObject({ attempts: 0, copied: 0, next: null });
    const again = await run(x.db, {});
    expect(again).toMatchObject({ copied: 0, skipped: 1, verified: 1 });
    expect(await disk.stat(x.key)).toEqual({ chunks: 6, size: 54 });
  });

  test("disk to s3 uploads one object per finished attempt; s3 to disk copies it back", async () => {
    const x = await world();
    const disk = new DiskLogStore(tmp());
    for (let i = 0; i < 6; i++)
      await disk.append(x.key, i * 9, enc(`line ${String(i).padStart(3, "0")}\n`));
    const w = setup();
    setLogStore(w.store);
    setLogStoreFactory(async (k) => (k === "disk" ? disk : k === "s3" ? w.store : undefined));
    const r = await run(x.db, { from: "disk" });
    expect(r).toMatchObject({ copied: 1, verified: 1, mismatches: [] });
    expect(w.fake.objects.has(objectKeyOf(x.key))).toBe(true);
    expect(existsSync(join(w.dir, x.key.orgId, x.key.projectId, `${x.key.attemptId}.log`))).toBe(
      false,
    );
    const back = new DiskLogStore(tmp());
    setLogStore(back);
    setLogStoreFactory(async (k) => (k === "disk" ? back : k === "s3" ? w.store : undefined));
    expect(await run(x.db, { from: "s3" })).toMatchObject({ copied: 1, verified: 1 });
    expect((await back.range(x.key, 0, 54)).length).toBe(54);
  });

  test("attempts copy concurrently; the cursor stops before a failed one and a rerun finishes", async () => {
    const x = await world();
    const ids = [x.t.attemptId];
    for (let n = 0; n < 5; n++) {
      const a = (await createAttempt(x.db, x.t.scope, { jobId: x.t.jobId, provider: "test" }))!;
      await appendLog(x.db, x.t.scope, a.id, 0, enc(`other ${n}\n`));
      ids.push(a.id);
    }
    const sorted = [...ids].sort();
    const bad = sorted[3] as string;
    const disk = new DiskLogStore(tmp());
    let fail = true;
    let live = 0;
    let peak = 0;
    const store = new Proxy(disk, {
      get(target, prop) {
        if (prop !== "append") {
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as Function).bind(target) : v;
        }
        // Later attempts finish first, so completion order differs from id order.
        return async (k: LogKey, off: number, b: Uint8Array) => {
          live += 1;
          peak = Math.max(peak, live);
          await new Promise((r) => setTimeout(r, 30 - sorted.indexOf(k.attemptId) * 4));
          live -= 1;
          if (fail && k.attemptId === bad) throw new Error("boom");
          return target.append(k, off, b);
        };
      },
    }) as LogStore;
    const opts = { days: 3650, now: Date.now(), from: undefined, concurrency: 4 };
    const first = await migrateLogs(x.db, store, opts);
    expect(peak).toBeGreaterThan(1);
    expect(first.next).toBe(sorted[2] as string);
    expect(first.attempts).toBe(3);
    expect(first.mismatches[0]).toContain(`${bad}: copy failed: boom`);
    fail = false;
    const second = await migrateLogs(x.db, store, { ...opts, after: first.next as string });
    expect(second).toMatchObject({ next: null, mismatches: [] });
    for (const id of ids) {
      expect((await disk.stat({ ...x.key, attemptId: id })).chunks).toBeGreaterThan(0);
    }
    // Order-independent: a serial run over a fresh store gives the same totals.
    const serial = await migrateLogs(x.db, new DiskLogStore(tmp()), { ...opts, concurrency: 1 });
    const par = await migrateLogs(x.db, new DiskLogStore(tmp()), { ...opts, concurrency: 32 });
    expect(par).toEqual(serial);
    expect(serial).toMatchObject({ attempts: 6, copied: 6, verified: 6 });
  });

  test("a failure on a later page returns the progress as `next` instead of throwing", async () => {
    const x = await world();
    const ids = [x.t.attemptId];
    for (let n = 0; n < 101; n++) {
      const a = (await createAttempt(x.db, x.t.scope, { jobId: x.t.jobId, provider: "test" }))!;
      await appendLog(x.db, x.t.scope, a.id, 0, enc(`other ${n}\n`));
      ids.push(a.id);
    }
    const sorted = [...ids].sort();
    const bad = sorted[100] as string; // the first attempt of the second page of 100
    const disk = new DiskLogStore(tmp());
    const store = new Proxy(disk, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== "append") return typeof v === "function" ? (v as Function).bind(target) : v;
        return async (k: LogKey, off: number, b: Uint8Array) => {
          if (k.attemptId === bad) throw new Error("boom");
          return target.append(k, off, b);
        };
      },
    }) as LogStore;
    const r = await migrateLogs(x.db, store, { days: 3650, now: Date.now(), limit: 1000 });
    expect(r.attempts).toBe(100);
    expect(r.next).toBe(sorted[99] as string);
    expect(r.mismatches[0]).toContain(`${bad}: copy failed: boom`);
    // With no progress at all the call still throws.
    const none = migrateLogs(x.db, store, {
      days: 3650,
      now: Date.now(),
      after: sorted[99] as string,
    });
    await expect(none).rejects.toThrow("boom");
  });

  test("totals count only the attempts at or before `next`", async () => {
    const x = await world();
    const ids = [x.t.attemptId];
    for (let n = 0; n < 5; n++) {
      const a = (await createAttempt(x.db, x.t.scope, { jobId: x.t.jobId, provider: "test" }))!;
      await appendLog(x.db, x.t.scope, a.id, 0, enc(`other ${n}\n`));
      ids.push(a.id);
    }
    const sorted = [...ids].sort();
    const bad = sorted[1] as string;
    const disk = new DiskLogStore(tmp());
    const store = new Proxy(disk, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== "append") return typeof v === "function" ? (v as Function).bind(target) : v;
        return async (k: LogKey, off: number, b: Uint8Array) => {
          if (k.attemptId === bad) {
            await new Promise((r) => setTimeout(r, 20));
            throw new Error("boom");
          }
          return target.append(k, off, b);
        };
      },
    }) as LogStore;
    const r = await migrateLogs(x.db, store, {
      days: 3650,
      now: Date.now(),
      limit: 5,
      concurrency: 5,
    });
    // Attempts 3 to 5 finished, but they are past `next`: not counted, and the next call counts them.
    expect(r).toMatchObject({ attempts: 1, copied: 1, verified: 1, next: sorted[0] as string });
  });

  test("copying an adapter onto itself is refused", async () => {
    const x = await world();
    await expect(run(x.db, {})).rejects.toThrow(/both sqlite/);
  });
});

describe("doctor reports log storage", () => {
  const base = {
    adapter: "disk",
    location: "/data/logs",
    bytes: 5 * 1024 * 1024,
    retentionDays: 30,
  } as const;

  test("adapter, location, bytes and retention; a cap nearly full is a warning", async () => {
    setLogStoreInfo(async () => ({ ...base, maxBytes: undefined }));
    const ok = await checkLogStorage();
    expect(ok.status).toBe("pass");
    expect(ok.summary).toBe("logs: disk at /data/logs, 5.0 MiB used, kept 30 days");
    setLogStoreInfo(async () => ({ ...base, maxBytes: 5 * 1024 * 1024 + 1 }));
    expect((await checkLogStorage()).status).toBe("warn");
    setLogStoreInfo(async () => ({ ...base, maxBytes: undefined, error: "EACCES" }));
    const bad = await checkLogStorage();
    expect(bad.status).toBe("warn");
    expect(bad.summary).not.toContain("EACCES");
  });

  test("without a running server there is nothing to report", async () => {
    expect((await checkLogStorage()).status).toBe("pass");
  });
});
