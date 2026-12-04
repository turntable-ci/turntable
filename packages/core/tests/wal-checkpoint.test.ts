import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { DIALECT } from "../src/db/dialect";
import { openDatabase, type Db } from "../src/db";
import { within } from "../../../scripts/perf-bound";
import { BUSY_TIMEOUT_MS } from "../src/db/sqlite-wal";
import {
  MiB,
  TRUNCATE_BUSY_MS,
  setJournalSizeLimit,
  walBytes,
  walRound,
} from "../src/db/wal-checkpoint";

const sqliteOnly = DIALECT === "sqlite" ? describe : describe.skip;

sqliteOnly("WAL upkeep (#1009)", () => {
  let dir: string;
  let path: string;
  let db: Db;
  const cfg = { intervalSeconds: 60, truncateMb: 16, journalLimitMb: 1 };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tt-wal-"));
    path = join(dir, "turntable.db");
    db = openDatabase(path);
    db.orm.run(sql`CREATE TABLE wal_t (id INTEGER PRIMARY KEY, v BLOB)`);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Grows the WAL past the threshold: autocheckpoint is off so nothing resets it.
  const grow = (mb: number) => {
    db.orm.run(sql`PRAGMA wal_autocheckpoint = 0`);
    const blob = Buffer.alloc(1024 * 1024, 1);
    for (let i = 0; i < mb; i++) db.orm.run(sql`INSERT INTO wal_t (v) VALUES (${blob})`);
  };

  test("journal_size_limit is set on open and from the setting", () => {
    const read = () =>
      Object.values(
        (db.orm.all(sql`PRAGMA journal_size_limit`) as Record<string, number>[])[0]!,
      )[0];
    expect(read()).toBe(256 * MiB);
    setJournalSizeLimit(db, 64);
    expect(read()).toBe(64 * MiB);
  });

  test("a round truncates a WAL grown past the threshold when no reader is open", () => {
    grow(24);
    expect(walBytes(path)).toBeGreaterThan(16 * MiB);
    const r = walRound(db, path, cfg);
    expect(r.error).toBeUndefined();
    expect(r.truncated).toBe(true);
    expect(walBytes(path)).toBe(0);
  });

  test("a reader holding a snapshot makes the round report busy without throwing or hanging", () => {
    grow(24);
    const reader = new Database(path);
    reader.run("BEGIN");
    reader.query("SELECT count(*) FROM wal_t").get();
    grow(2); // writes after the reader's snapshot: the log cannot be reset past its mark
    const t0 = performance.now();
    const r = walRound(db, path, cfg);
    const took = performance.now() - t0;
    reader.run("COMMIT");
    reader.close();
    expect(r.error).toBeUndefined();
    expect(r.busy).toBe(true);
    within(took, BUSY_TIMEOUT_MS); // wall clock: asserted only in the nightly TT_PERF=1 run
    // Deterministic bound: the wait is the connection's busy timeout, restored after the round.
    expect(TRUNCATE_BUSY_MS).toBeLessThan(BUSY_TIMEOUT_MS);
    expect(
      Object.values((db.orm.all(sql`PRAGMA busy_timeout`) as Record<string, number>[])[0]!)[0],
    ).toBe(BUSY_TIMEOUT_MS);
    expect(r.truncated).toBe(false);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(16 * MiB);
    // Once the reader is gone, the next round clears it.
    expect(walRound(db, path, cfg).truncated).toBe(true);
  });

  test("a round through the db gate during an open transaction waits for it instead of erroring", async () => {
    grow(2);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const tx = db.transaction(async (t) => {
      await t.run(async () => {
        t.orm.run(sql`INSERT INTO wal_t (v) VALUES (${Buffer.alloc(16, 1)})`);
      });
      entered();
      await gate; // the write lock is held while this awaits
      order.push("tx-end");
    });
    await inside;
    // The checkpointer's call shape (wal-checkpoint.ts): the round runs through db.run.
    const round = db
      .run(async () => walRound(db, path, cfg))
      .then((r) => {
        order.push("round");
        return r;
      });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual([]); // parked behind the transaction, not run inside it
    release();
    await tx;
    const r = await round;
    expect(order).toEqual(["tx-end", "round"]);
    expect(r.error).toBeUndefined();
  });
});
