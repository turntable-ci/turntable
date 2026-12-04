// `log_store_reclaim` (#1018): deletes `log_chunks` rows only for attempts proven present and equal
// in the configured adapter. Data-loss tests: every case that must keep rows asserts they are kept.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { appendLog, createAttempt, openDatabase } from "../src/db";
import * as s from "../src/db/schema";
import { DbLogStore } from "../src/logstore/db-store";
import { DiskLogStore } from "../src/logstore/disk-store";
import { S3Client } from "../src/logstore/s3-client";
import { S3LogStore } from "../src/logstore/s3-store";
import { migrateLogs } from "../src/logstore/migrate";
import { reclaimLogs } from "../src/logstore/reclaim";
import { setLogStore } from "../src/logstore/registry";
import type { LogKey, LogStore } from "../src/logstore/types";
import { logStoreReclaimOp } from "../src/ops/definitions/log-store-reclaim";
import { seedTenant } from "./ops-helpers";
import { fakeS3, FAKE_KEY_ID, FAKE_SECRET } from "./s3-fake";

const cleanups: (() => void)[] = [];
afterEach(() => {
  setLogStore(undefined);
  for (const c of cleanups.splice(0)) c();
});
const enc = (t: string) => Buffer.from(t);
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "tt-reclaim-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** Three finished attempts with 3 chunks each, copied to a disk store. */
async function world(copy = true) {
  const db = openDatabase(":memory:");
  const t = await seedTenant(db, "org-a");
  const ids = [t.attemptId];
  for (let n = 0; n < 2; n++) {
    ids.push((await createAttempt(db, t.scope, { jobId: t.jobId, provider: "test" }))!.id);
  }
  ids.sort();
  const keyOf = (id: string): LogKey => ({
    orgId: t.orgId,
    projectId: t.projectId,
    attemptId: id,
  });
  for (const id of ids) {
    for (let i = 0; i < 3; i++) await appendLog(db, t.scope, id, i * 8, enc(`line ${i} \n`));
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "success", finishedAt: 1_000 })
      .where(eq(s.jobAttempts.id, id));
  }
  const disk = new DiskLogStore(tmp());
  if (copy) await migrateLogs(db, disk, { days: 3650, now: Date.now() });
  const rows = async (id: string) => (await new DbLogStore(db).stat(keyOf(id))).chunks;
  return { db, t, ids, keyOf, disk, rows };
}
const reclaim = (
  db: any,
  store: LogStore,
  o: { limit?: number; after?: string | undefined } = {},
) => reclaimLogs(db, store, { limit: o.limit ?? 100, after: o.after });

describe("log_store_reclaim keeps every row it cannot prove is copied", () => {
  test("copied and equal: rows go, the adapter keeps its copy and reads still work", async () => {
    const x = await world();
    const r = await reclaim(x.db, x.disk);
    expect(r).toMatchObject({ examined: 3, reclaimed: 3, chunks: 9, next: null });
    for (const id of x.ids) {
      expect(await x.rows(id)).toBe(0);
      expect((await x.disk.stat(x.keyOf(id))).chunks).toBe(3);
    }
    // A second run finds nothing to do.
    expect(await reclaim(x.db, x.disk)).toMatchObject({ examined: 0, reclaimed: 0 });
  });

  test("target missing: nothing is deleted", async () => {
    const x = await world(false);
    const r = await reclaim(x.db, x.disk);
    expect(r.reclaimed).toBe(0);
    expect(r.missing).toEqual(x.ids);
    for (const id of x.ids) expect(await x.rows(id)).toBe(3);
  });

  test("target holds fewer chunks or fewer bytes: that attempt is kept, the others go", async () => {
    const x = await world();
    const [a, b, c] = x.ids as [string, string, string];
    await x.disk.deleteAttempt(x.keyOf(a));
    await x.disk.append(x.keyOf(a), 0, enc("line 0 \n")); // 1 of 3 chunks
    await x.disk.deleteAttempt(x.keyOf(b));
    await x.disk.append(x.keyOf(b), 0, enc("line 0 \n"));
    await x.disk.append(x.keyOf(b), 8, enc("line 1 \n"));
    await x.disk.append(x.keyOf(b), 16, enc("sh\n")); // 3 chunks, shorter
    const r = await reclaim(x.db, x.disk);
    expect(r.differs.toSorted()).toEqual([a, b].toSorted());
    expect(r).toMatchObject({ reclaimed: 1, missing: [], diverged: [] });
    expect(await x.rows(a)).toBe(3);
    expect(await x.rows(b)).toBe(3);
    expect(await x.rows(c)).toBe(0);
  });

  test("target holds MORE than the db (cutover): reported diverged, rows left", async () => {
    const x = await world();
    const a = x.ids[0] as string;
    await x.disk.append(x.keyOf(a), 24, enc("written after the switch\n"));
    const r = await reclaim(x.db, x.disk);
    expect(r.diverged).toEqual([a]);
    expect(r.reclaimed).toBe(2);
    expect(await x.rows(a)).toBe(3);
  });

  test("a running attempt is never reclaimed, even when the target matches", async () => {
    const x = await world();
    const a = x.ids[1] as string;
    await x.db.orm
      .update(s.jobAttempts)
      .set({ state: "running", finishedAt: null })
      .where(eq(s.jobAttempts.id, a));
    const r = await reclaim(x.db, x.disk);
    expect(r).toMatchObject({ reclaimed: 2, running: 1 });
    expect(await x.rows(a)).toBe(3);
  });

  test("verified again at delete time: a target that changed after the first look keeps the rows", async () => {
    const x = await world();
    const a = x.ids[0] as string;
    const seen = new Map<string, number>();
    const store = new Proxy(x.disk, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== "durableStat")
          return typeof v === "function" ? (v as Function).bind(target) : v;
        return async (k: LogKey) => {
          const n = (seen.get(k.attemptId) ?? 0) + 1;
          seen.set(k.attemptId, n);
          // The copy is lost between the first check and the delete.
          if (k.attemptId === a && n >= 2) return { chunks: 0, size: 0 };
          return target.durableStat(k);
        };
      },
    }) as LogStore;
    const r = await reclaim(x.db, store);
    expect(r.reclaimed).toBe(2);
    expect(await x.rows(a)).toBe(3);
  });

  test("an attempt that starts running between the check and the delete keeps its rows", async () => {
    const x = await world();
    const a = x.ids[2] as string;
    const store = new Proxy(x.disk, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== "durableStat")
          return typeof v === "function" ? (v as Function).bind(target) : v;
        return async (k: LogKey) => {
          if (k.attemptId === a) {
            await x.db.orm
              .update(s.jobAttempts)
              .set({ state: "running", finishedAt: null })
              .where(eq(s.jobAttempts.id, a));
          }
          return target.durableStat(k);
        };
      },
    }) as LogStore;
    const r = await reclaim(x.db, store);
    expect(r.reclaimed).toBe(2);
    expect(await x.rows(a)).toBe(3);
  });

  test("a chunk that lands after the check is not deleted with the verified ones", async () => {
    const x = await world();
    const a = x.ids[0] as string;
    let calls = 0;
    const store = new Proxy(x.disk, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== "durableStat")
          return typeof v === "function" ? (v as Function).bind(target) : v;
        return async (k: LogKey) => {
          const r = await target.durableStat(k);
          // After the delete-time look at `a`, a late chunk arrives in the database.
          if (k.attemptId === a && ++calls === 2) {
            await appendLog(x.db, x.t.scope, a, 24, enc("late\n"));
          }
          return r;
        };
      },
    }) as LogStore;
    await reclaim(x.db, store);
    expect(await x.rows(a)).toBe(1);
  });

  test("batches with a cursor reach every attempt once", async () => {
    const x = await world();
    const seen: number[] = [];
    let after: string | undefined;
    for (let i = 0; i < 5; i++) {
      const r = await reclaim(x.db, x.disk, { limit: 2, after });
      seen.push(r.reclaimed);
      if (r.next === null) break;
      after = r.next;
    }
    expect(seen.reduce((a, b) => a + b, 0)).toBe(3);
    for (const id of x.ids) expect(await x.rows(id)).toBe(0);
  });

  test("a chunk the store does not have under another tenant's id never counts as a copy", async () => {
    const x = await world(false);
    const other = await seedTenant(x.db, "org-b");
    // Same attempt id under another org in the store: not the db's key, so it proves nothing.
    for (let i = 0; i < 3; i++) {
      await x.disk.append(
        { orgId: other.orgId, projectId: other.projectId, attemptId: x.ids[0] as string },
        i * 8,
        enc(`line ${i} \n`),
      );
    }
    const r = await reclaim(x.db, x.disk);
    expect(r.reclaimed).toBe(0);
    expect(await x.rows(x.ids[0] as string)).toBe(3);
  });
});

describe("the op", () => {
  const call = (db: unknown, i: Record<string, unknown> = {}) =>
    logStoreReclaimOp.handler({ db, now: () => Date.now() } as never, i as never) as Promise<any>;

  test("refuses when no adapter is configured (the rows are the only copy)", async () => {
    const x = await world();
    await expect(call(x.db)).rejects.toThrow(/no log adapter|sqlite/);
    for (const id of x.ids) expect(await x.rows(id)).toBe(3);
  });

  test("with an adapter it reclaims, REST only, instance admin, audited as a write", async () => {
    const x = await world();
    setLogStore(x.disk);
    const out = await call(x.db, { limit: 10 });
    expect(out).toMatchObject({ reclaimed: 3, chunks: 9, next: null });
    expect(logStoreReclaimOp.mcp).toBe(false);
    expect(logStoreReclaimOp.auth).toEqual({ type: "instance", minRole: "admin" });
    expect(logStoreReclaimOp.effect).toBe("write");
    expect(logStoreReclaimOp.auditDetail?.(out)).toMatchObject({ reclaimed: 3 });
  });
});

describe("log_store_reclaim with the s3 adapter trusts only the bucket", () => {
  async function s3World() {
    const x = await world(false);
    const fake = fakeS3("logs-bucket", "auto");
    const client = new S3Client({
      endpoint: "http://s3.test:9000",
      bucket: "logs-bucket",
      region: "auto",
      accessKeyId: FAKE_KEY_ID,
      secretAccessKey: FAKE_SECRET,
      fetch: fake.fetch,
    });
    const store = new S3LogStore(client, new DiskLogStore(tmp()));
    return { ...x, fake, store };
  }

  test("an upload fails: the log is only in the spool and the rows stay; the upload works: they go", async () => {
    const x = await s3World();
    // What a failed upload leaves: every chunk in the spool, the finish refused by the bucket.
    for (const id of x.ids) {
      for (const c of await new DbLogStore(x.db).read(x.keyOf(id))) {
        await x.store.append(x.keyOf(id), c.offset, c.bytes);
      }
    }
    x.fake.down = new Error("connection refused");
    for (const id of x.ids) await expect(x.store.finish(x.keyOf(id))).rejects.toThrow();
    x.fake.down = undefined;
    // The spool holds the log, the bucket holds nothing.
    expect((await x.store.stat(x.keyOf(x.ids[0]!))).chunks).toBe(3);
    expect(x.fake.objects.size).toBe(0);
    const r = await reclaim(x.db, x.store);
    expect(r.reclaimed).toBe(0);
    expect(r.missing).toEqual(x.ids);
    for (const id of x.ids) expect(await x.rows(id)).toBe(3);
    // The upload succeeds now.
    await migrateLogs(x.db, x.store, { days: 3650, now: Date.now() });
    expect(x.fake.objects.size).toBe(3);
    expect(await reclaim(x.db, x.store)).toMatchObject({ reclaimed: 3, chunks: 9 });
    for (const id of x.ids) expect(await x.rows(id)).toBe(0);
  });

  test("a cached index does not skip the bucket check", async () => {
    const x = await s3World();
    await migrateLogs(x.db, x.store, { days: 3650, now: Date.now() });
    // Warm the cache, then lose the objects behind the store's back.
    for (const id of x.ids) expect((await x.store.stat(x.keyOf(id))).chunks).toBe(3);
    x.fake.objects.clear();
    const r = await reclaim(x.db, x.store);
    expect(r.reclaimed).toBe(0);
    expect(r.missing).toEqual(x.ids);
    for (const id of x.ids) expect(await x.rows(id)).toBe(3);
  });
});
