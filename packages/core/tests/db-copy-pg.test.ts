// instance_db_copy (#716): SQLite to Postgres (PGlite here). Counts and key checksums, sequences,
// the audit chain on the target, excluded tables, FK order, non-empty targets, and the op's gates.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit, appendEvent, type Db, openDatabase } from "../src/db";
import { applyMigrations } from "../src/db/migrate";
import { migrations as sqliteMigrations } from "../src/db/migrations.generated";
import {
  type CopyTarget,
  copySqliteToPg,
  CopyRefused,
  connectCopyTarget,
  fkOrder,
  openSnapshotSource,
  toPg,
  setCopyTargetOpener,
} from "../src/db/copy-to-pg";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { processDrain, resetProcessDrain } from "../src/scheduler/drain";
import { processIngest } from "../src/ingest/pause";
import { onPostgres } from "./pg-mode";
import { addLog, seedTenant, seedWorld, type Tenant } from "./ops-helpers";

const require_ = createRequire(import.meta.url);
const pglite = "@electric-sql/pglite";
const drv = "drizzle-orm/pglite";

type Q = { query(t: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
const opened: CopyTarget[] = [];

async function freshTarget(): Promise<CopyTarget> {
  const { PGlite } = require_(pglite) as { PGlite: new () => { close(): Promise<void> } };
  const { drizzle } = require_(drv) as { drizzle: (c: unknown) => unknown };
  const client = new PGlite();
  const t = { orm: drizzle(client), close: () => client.close() } as unknown as CopyTarget;
  opened.push(t);
  return t;
}
const rows = async (t: CopyTarget, text: string, p: unknown[] = []) =>
  (await (t.orm as unknown as { $client: Q }).$client.query(text, p)).rows;

let db: Db;
let a: Tenant;
let b: Tenant;
let src: Database;

const sqliteDescribe = onPostgres ? describe.skip : describe;

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  src = (db.orm as unknown as { $client: Database }).$client;
  for (const t of [a, b]) {
    for (let i = 0; i < 3; i++) {
      await appendAudit(
        db,
        { orgId: t.orgId },
        {
          principalKind: "member",
          principalId: "m",
          op: "x",
          effect: "write",
          outcome: "ok",
          input: { i },
        },
      );
    }
    await appendEvent(db, t.scope, { type: "run.queued", payload: {} } as never).catch(() => {});
    await addLog(db, t, "hello\nworld\n");
  }
});
afterEach(async () => {
  for (const t of opened.splice(0)) await t.close().catch(() => {});
  setCopyTargetOpener(undefined);
  resetProcessDrain();
  processIngest.reset();
});

const sourceCount = (t: string): number =>
  (src.query(`select count(*) as n from "${t}"`).get() as { n: number }).n;

sqliteDescribe("copySqliteToPg", () => {
  test("dry run reports counts, migrates the target and copies nothing", async () => {
    const target = await freshTarget();
    const r = await copySqliteToPg(src, target, { dryRun: true, exclude: [] });
    expect(r.dry_run).toBe(true);
    expect(r.target_state).toBe("empty");
    expect(r.migrations_applied.length).toBeGreaterThan(0);
    const orgs = r.tables.find((t) => t.table === "orgs")!;
    expect(orgs.source_rows).toBe(sourceCount("orgs"));
    expect(orgs.copied).toBe(0);
    expect((await rows(target, "select count(*)::int as n from orgs"))[0]!.n).toBe(0);
  });

  test("real run: counts and key checksums equal, sequences continue, audit chain verifies", async () => {
    const maxEvent = (src.query("select max(id) as m from events").get() as { m: number }).m;
    expect(maxEvent).toBeGreaterThan(0);
    const target = await freshTarget();
    const r = await copySqliteToPg(src, target, { dryRun: false, exclude: [] });
    expect(r.verified).toBe(true);
    for (const t of r.tables) {
      expect(t.copied).toBe(t.source_rows);
      expect(
        Number((await rows(target, `select count(*)::int as n from "${t.table}"`))[0]!.n),
      ).toBe(sourceCount(t.table));
    }
    expect(r.audit).toMatchObject({ orgs: 2 });
    expect(r.audit!.entries).toBeGreaterThanOrEqual(6);
    // a new event id on the target is above every copied one
    const [n] = await rows(
      target,
      `insert into events (public_id, org_id, type) values ('new-evt', $1, 'x') returning id`,
      [a.orgId],
    );
    expect(Number(n!.id)).toBeGreaterThan(maxEvent);
    // booleans and bytes arrive as their Postgres types, with the source's values
    const want = (src.query("select local from runs order by id").all() as { local: number }[]).map(
      (r) => r.local === 1,
    );
    expect(want.length).toBeGreaterThan(0);
    const got = await rows(target, "select local from runs order by id");
    expect(got.map((r) => r.local)).toEqual(want);
    const chunks = src.query("select bytes from log_chunks order by attempt_id, offset").all() as {
      bytes: Uint8Array;
    }[];
    expect(chunks.length).toBeGreaterThan(0);
    const back = await rows(target, 'select bytes from log_chunks order by attempt_id, "offset"');
    expect(back.map((r) => Buffer.from(r.bytes as Uint8Array).toString("hex"))).toEqual(
      chunks.map((r) => Buffer.from(r.bytes).toString("hex")),
    );
  });

  test("the SQLite source is not modified", async () => {
    const dump = () =>
      JSON.stringify(src.query("select * from audit_log order by id").all()) + sourceCount("orgs");
    const before = dump();
    const version = (src.query("pragma data_version").get() as { data_version: number })
      .data_version;
    await copySqliteToPg(src, await freshTarget(), { dryRun: false, exclude: [] });
    expect(dump()).toBe(before);
    expect((src.query("pragma data_version").get() as { data_version: number }).data_version).toBe(
      version,
    );
  });

  test("excluded tables are skipped", async () => {
    expect(sourceCount("log_chunks")).toBeGreaterThan(0);
    const target = await freshTarget();
    const r = await copySqliteToPg(src, target, {
      dryRun: false,
      exclude: ["log_chunks", "log_cuts", "log_notices"],
    });
    expect(r.tables.map((t) => t.table)).not.toContain("log_chunks");
    expect(r.excluded).toEqual(["log_chunks", "log_cuts", "log_notices"]);
    expect((await rows(target, "select count(*)::int as n from log_chunks"))[0]!.n).toBe(0);
    await expect(
      copySqliteToPg(src, await freshTarget(), { dryRun: true, exclude: ["nope"] }),
    ).rejects.toThrow(CopyRefused);
  });

  test("the final re-read yields between pages: no synchronous stretch beyond one page", async () => {
    const P = 3;
    // a large table: far more rows than a page
    const ins = src.query(
      "insert into events (public_id, org_id, type) values (?, ?, 'run.queued')",
    );
    for (let i = 0; i < 50; i++) ins.run(`bulk-${i}`, a.orgId);
    let yields = 0;
    let atRenewal = -1;
    let begins = 0;
    // the second BEGIN is the renewed snapshot: everything after it is the final re-read
    const spy = new Proxy(src, {
      get(t, k) {
        const v = Reflect.get(t, k, t);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (k === "run" && args[0] === "BEGIN" && ++begins === 2) atRenewal = yields;
          return (v as (...a: unknown[]) => unknown).apply(t, args);
        };
      },
    });
    const target = await freshTarget();
    const r = await copySqliteToPg(spy, target, {
      dryRun: false,
      exclude: [],
      pageSize: P,
      yieldNow: async () => {
        yields++;
      },
    });
    expect(r.verified).toBe(true);
    expect(begins).toBe(2);
    const pages = r.tables.reduce((n, t) => n + Math.ceil(t.source_rows / P), 0);
    expect(r.tables.find((t) => t.table === "events")!.source_rows).toBeGreaterThan(50);
    // one yield per page of the re-read, so a page (P rows) is the longest block
    expect(yields - atRenewal).toBe(pages);
  });

  test("targetStats pages by key, never by OFFSET, and still verifies", async () => {
    const target = await freshTarget();
    const client = (target.orm as unknown as { $client: Q }).$client;
    const seen: string[] = [];
    const original = client.query.bind(client);
    client.query = (text: string, p?: unknown[]) => {
      seen.push(text);
      return original(text, p);
    };
    const r = await copySqliteToPg(src, target, { dryRun: false, exclude: [], pageSize: 2 });
    expect(r.verified).toBe(true);
    const selects = seen.filter((t) => /^\s*select .* limit 2$/i.test(t));
    expect(selects.length).toBeGreaterThan(0);
    expect(seen.some((t) => /\boffset\s+\d/i.test(t))).toBe(false);
    // a page after the first starts from the previous page's last key
    expect(selects.some((t) => /where \(.*\) > \(\$1/.test(t))).toBe(true);
  });

  test("foreign-key order: parents come before children", () => {
    const order = fkOrder(
      src,
      (
        src
          .query(
            "select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '\\_\\_%' escape '\\'",
          )
          .all() as { name: string }[]
      ).map((r) => r.name),
    );
    const pos = new Map(order.map((t, i) => [t, i] as const));
    for (const t of order) {
      for (const f of src.query(`pragma foreign_key_list("${t}")`).all() as { table: string }[]) {
        if (f.table !== t) expect(pos.get(f.table)!).toBeLessThan(pos.get(t)!);
      }
    }
    // a child of an excluded parent is refused
    expect(() => fkOrder(src, ["jobs"])).toThrow(CopyRefused);
  });

  test("a non-empty target is refused, before it is migrated and with nothing deleted", async () => {
    const target = await freshTarget();
    await copySqliteToPg(src, target, { dryRun: false, exclude: [] });
    // a second run, real or dry, is refused: a key checksum cannot see changed contents
    for (const dryRun of [true, false]) {
      await expect(copySqliteToPg(src, target, { dryRun, exclude: [] })).rejects.toThrow(
        /already holds rows/,
      );
    }
    // the same keys with stale contents (the case an "identical" check would have accepted)
    src.run("update orgs set name = 'renamed' where id = ?", [a.orgId]);
    await expect(copySqliteToPg(src, target, { dryRun: false, exclude: [] })).rejects.toThrow(
      /already holds rows/,
    );
    expect((await rows(target, "select count(*)::int as n from orgs"))[0]!.n).toBe(
      sourceCount("orgs"),
    );
    // refused before migrating: a database with rows and no migration bookkeeping stays as it is
    const bare = await freshTarget();
    await rows(bare, "create table orgs (id text primary key)");
    await rows(bare, "insert into orgs values ('x')");
    await expect(copySqliteToPg(src, bare, { dryRun: true, exclude: [] })).rejects.toThrow(
      /already holds rows/,
    );
    const tables = await rows(
      bare,
      "select table_name from information_schema.tables where table_schema = current_schema()",
    );
    expect(tables.map((r) => r.table_name)).toEqual(["orgs"]);
  });

  test("a tampered audit row is caught on the target", async () => {
    // break the source chain: the copy copies it faithfully and the target walk refuses
    src.run("update audit_log set outcome = 'tampered' where seq = 2 and org_id = ?", [a.orgId]);
    const target = await freshTarget();
    await expect(copySqliteToPg(src, target, { dryRun: false, exclude: [] })).rejects.toThrow(
      /audit chain/,
    );
    // and the failed copy left the target empty
    expect((await rows(target, "select count(*)::int as n from orgs"))[0]!.n).toBe(0);
  });
});

sqliteDescribe("instance_db_copy op", () => {
  let env: DispatchEnv;
  let secret: string;
  const call = (input: Record<string, unknown>, token = secret) =>
    dispatch(env, { kind: "bearer", token }, "instance_db_copy", input);
  const ENV = "TURNTABLE_COPY_TARGET_URL";
  let lastTarget: CopyTarget;
  const dirs: string[] = [];

  beforeEach(async () => {
    // the op copies from a second read-only connection, so the source must be a file: move the
    // seeded in-memory database into one
    const dir = mkdtempSync(join(tmpdir(), "tt-copy-op-"));
    dirs.push(dir);
    writeFileSync(join(dir, "src.db"), src.serialize());
    db = openDatabase(join(dir, "src.db"));
    src = (db.orm as unknown as { $client: Database }).$client;
    env = { registry, db, allowInstance: true };
    secret = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
    process.env[ENV] = "postgres://invalid.example/db";
    setCopyTargetOpener(async () => {
      // the op closes what it opens: keep the handle readable (the file's afterEach closes it)
      lastTarget = await freshTarget();
      return { orm: lastTarget.orm, close: async () => {} };
    });
  });
  afterEach(() => {
    delete process.env[ENV];
    src.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("an in-memory source is refused, so BEGIN never opens on the server's connection", async () => {
    const mem = await seedWorld();
    const res = await dispatch(
      { registry, db: mem.db, allowInstance: true },
      {
        kind: "bearer",
        token: (await createInstanceTokenFromCli(mem.db, { name: "m" })).secret,
      },
      "instance_db_copy",
      { target_url_env: ENV, dry_run: true },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("invalid_input");
  });

  test("a real run is refused unless drained; a dry run is not", async () => {
    const refused = await call({ target_url_env: ENV, dry_run: false });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("conflict");
    const dry = await call({ target_url_env: ENV, dry_run: true });
    expect(dry.ok).toBe(true);
    processDrain.set(true, "copy test", Date.now());
    await processIngest.pause(db, "copy test", "test", Date.now());
    const real = await call({
      target_url_env: ENV,
      dry_run: false,
      exclude_tables: ["log_chunks"],
    });
    expect(real.ok).toBe(true);
    if (real.ok) expect((real.output as { verified: boolean }).verified).toBe(true);
    // the op's own audit entry was written before the copy, so it is on the target too
    const onTarget = await rows(
      lastTarget,
      "select outcome from audit_log where op = 'instance_db_copy'",
    );
    expect(onTarget.map((r) => r.outcome)).toContain("started");
  });

  test("a real run is refused while ingest is not paused, unless forced", async () => {
    processDrain.set(true, "copy test", Date.now());
    const refused = await call({ target_url_env: ENV, dry_run: false });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("conflict");
      expect(refused.error.message).toContain("instance_ingest_pause");
    }
    const forced = await call({
      target_url_env: ENV,
      dry_run: false,
      force: true,
      exclude_tables: ["log_chunks"],
    });
    expect(forced.ok).toBe(true);
  });

  test("a second real run while one is running is refused: a copy is already running", async () => {
    processDrain.set(true, "copy test", Date.now());
    await processIngest.pause(db, "copy test", "test", Date.now());
    let opened!: () => void;
    const inFirst = new Promise<void>((r) => (opened = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setCopyTargetOpener(async () => {
      opened();
      await gate;
      lastTarget = await freshTarget();
      return { orm: lastTarget.orm, close: async () => {} };
    });
    const first = call({ target_url_env: ENV, dry_run: false, exclude_tables: ["log_chunks"] });
    await inFirst;
    const auditsBefore = (
      src
        .query(
          "select count(*) as n from audit_log where op = 'instance_db_copy' and outcome = 'started'",
        )
        .get() as {
        n: number;
      }
    ).n;
    const second = await call({ target_url_env: ENV, dry_run: false });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe("conflict");
      expect(second.error.message).toBe("a copy is already running");
    }
    // the refused call wrote nothing of its own
    expect(
      (
        src
          .query(
            "select count(*) as n from audit_log where op = 'instance_db_copy' and outcome = 'started'",
          )
          .get() as {
          n: number;
        }
      ).n,
    ).toBe(auditsBefore);
    release();
    const done = await first;
    expect(done.ok).toBe(true);
    // the slot is free again once the first run ended
    setCopyTargetOpener(async () => {
      lastTarget = await freshTarget();
      return { orm: lastTarget.orm, close: async () => {} };
    });
    expect((await call({ target_url_env: ENV, dry_run: true })).ok).toBe(true);
  });

  test("it is audited, and the URL is never in the output or the audit", async () => {
    const r = await call({ target_url_env: ENV, dry_run: true });
    expect(JSON.stringify(r)).not.toContain("invalid.example");
    const logged = JSON.stringify(
      src.query("select * from audit_log where op = 'instance_db_copy'").all(),
    );
    expect(logged).toContain("instance_db_copy");
    expect(logged).not.toContain("invalid.example");
  });

  test("with TURNTABLE_PG_REQUIRE_TLS and no sslmode the error names the TLS requirement", async () => {
    setCopyTargetOpener(undefined);
    process.env.TURNTABLE_PG_REQUIRE_TLS = "1";
    try {
      const r = await call({ target_url_env: ENV, dry_run: true });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).toMatch(/TURNTABLE_PG_REQUIRE_TLS=1 needs sslmode/);
    } finally {
      delete process.env.TURNTABLE_PG_REQUIRE_TLS;
    }
  });

  test("instance administrators only; the variable name is restricted", async () => {
    const member = await call({ target_url_env: ENV, dry_run: true }, "not-a-token");
    expect(member.ok).toBe(false);
    for (const name of ["TURNTABLE_DATABASE_URL", "TURNTABLE_MASTER_KEY", "HOME"]) {
      const r = await call({ target_url_env: name, dry_run: true });
      expect(r.ok).toBe(false);
    }
    const { mcpTools } = await import("../src/ops/mcp");
    expect(JSON.stringify(mcpTools(registry))).not.toContain("instance_db_copy");
  });
});

sqliteDescribe("one snapshot of the source", () => {
  let dir: string;
  let live: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tt-copy-snap-"));
    live = openDatabase(join(dir, "t.db"));
    await seedTenant(live, "org-s");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const liveSqlite = () => (live.orm as unknown as { $client: Database }).$client;

  test("a file source copies through a separate read-only connection and verifies", async () => {
    const snap = openSnapshotSource(liveSqlite());
    expect(snap.db).not.toBe(liveSqlite());
    try {
      const r = await copySqliteToPg(snap.db, await freshTarget(), { dryRun: false, exclude: [] });
      expect(r.verified).toBe(true);
    } finally {
      snap.close();
    }
  });

  test("a row updated mid-copy never gives verified: true, and the target is emptied", async () => {
    const snap = openSnapshotSource(liveSqlite());
    const target = await freshTarget();
    let updated = false;
    try {
      await expect(
        copySqliteToPg(snap.db, target, {
          dryRun: false,
          exclude: [],
          batchSize: 1,
          // runs between batches, i.e. between tables: the live handle changes a copied row
          yieldNow: async () => {
            if (updated) return;
            updated = true;
            liveSqlite().run("update orgs set name = 'changed mid-copy'");
          },
        }),
      ).rejects.toThrow(/changed in the source during the copy/);
    } finally {
      snap.close();
    }
    expect(updated).toBe(true);
    expect((await rows(target, "select count(*)::int as n from orgs"))[0]!.n).toBe(0);
  });
});

test("setCopyTargetOpener(undefined) restores the default opener", async () => {
  let calls = 0;
  setCopyTargetOpener(async () => {
    calls++;
    throw new Error("custom");
  });
  await expect(connectCopyTarget("postgres://h/db")).rejects.toThrow("custom");
  setCopyTargetOpener(undefined);
  process.env.TURNTABLE_PG_REQUIRE_TLS = "1";
  try {
    // the default opener refuses a URL without TLS before it connects anywhere
    await expect(connectCopyTarget("postgres://h/db")).rejects.toThrow(/TURNTABLE_PG_REQUIRE_TLS/);
  } finally {
    delete process.env.TURNTABLE_PG_REQUIRE_TLS;
  }
  expect(calls).toBe(1);
});

const pgUrl = /^postgres(ql)?:\/\//i.test(process.env.TURNTABLE_TEST_DB ?? "")
  ? process.env.TURNTABLE_TEST_DB!
  : undefined;
// The production path (Bun's SQL client), against the postgres job's server only.
(pgUrl ? test : test.skip)("Bun SQL target: boolean, bytea and bigint round-trip", async () => {
  const target = await connectCopyTarget(pgUrl!);
  const c = (
    target.orm as unknown as {
      $client: { unsafe(t: string, p?: unknown[]): Promise<Record<string, unknown>[]> };
    }
  ).$client;
  const schema = `tt_copy_716_${Math.random().toString(36).slice(2, 10)}`;
  try {
    await c.unsafe(`create schema ${schema}`);
    await c.unsafe(`create table ${schema}.t (b boolean, y bytea, n bigint)`);
    const bytes = new Uint8Array([0, 1, 2, 254, 255]);
    await c.unsafe(`insert into ${schema}.t values ($1, $2, $3)`, [
      toPg(1, "boolean"),
      toPg(bytes, "bytea"),
      Number.MAX_SAFE_INTEGER,
    ]);
    await c.unsafe(`insert into ${schema}.t values ($1, $2, $3)`, [
      toPg(0, "boolean"),
      toPg(null, "bytea"),
      0,
    ]);
    const out = await c.unsafe(`select b, y, n from ${schema}.t order by n desc`);
    expect(out[0]!.b).toBe(true);
    expect(Buffer.from(out[0]!.y as Uint8Array).toString("hex")).toBe("000102feff");
    expect(String(out[0]!.n)).toBe(String(Number.MAX_SAFE_INTEGER));
    expect(out[1]!.b).toBe(false);
    expect(out[1]!.y).toBeNull();
  } finally {
    await c.unsafe(`drop schema if exists ${schema} cascade`).catch(() => {});
    await target.close();
  }
});

// A full copy through Bun SQL against the postgres job's server (#772): the source is a SQLite file
// built here (this process runs on Postgres, so the suite's own database is not SQLite), the
// target a database created for the test. `overriding system value`, `setval` and the cleanup on
// failure run on the real driver, and a second run on the same target is refused by the lock.
function seedSqliteSource(dir: string): Database {
  const file = join(dir, "src.db");
  const sq = new Database(file, { strict: true });
  // Production files are WAL (db/index.ts); the default rollback journal would make a write
  // inside the copy's snapshot fail with SQLITE_BUSY instead of reaching the check under test.
  sq.run("PRAGMA journal_mode = WAL");
  applyMigrations(sq, sqliteMigrations);
  for (const o of ["o1", "o2", "o3"]) {
    sq.query("insert into orgs (id, slug, name) values (?, ?, ?)").run(o, `slug-${o}`, o);
  }
  for (const u of ["u1", "u2"]) {
    sq.query("insert into users (id, display_name) values (?, ?)").run(u, u);
  }
  sq.query("insert into org_members (org_id, user_id, role) values (?, ?, ?)").run(
    "o1",
    "u1",
    "owner",
  );
  sq.query("insert into org_members (org_id, user_id, role) values (?, ?, ?)").run(
    "o1",
    "u2",
    "member",
  );
  // explicit ids, with a gap: the copy keeps them and the sequence continues above the largest
  for (const id of [5, 17, 4000]) {
    sq.query(
      "insert into events (id, public_id, org_id, type) values (?, ?, 'o1', 'run.queued')",
    ).run(id, `evt-${id}`);
  }
  return sq;
}

describe("real Postgres through Bun SQL", () => {
  let dir: string;
  let admin: CopyTarget;
  const created: string[] = [];
  const adminSql = () =>
    (
      admin.orm as unknown as {
        $client: { unsafe(t: string, p?: unknown[]): Promise<Record<string, unknown>[]> };
      }
    ).$client;
  async function freshDatabase(): Promise<string> {
    const name = `tt_copy_772_${Math.random().toString(36).slice(2, 10)}`;
    await adminSql().unsafe(`create database ${name}`);
    created.push(name);
    const u = new URL(pgUrl!);
    u.pathname = `/${name}`;
    return u.toString();
  }
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tt-copy-pgreal-"));
    admin = await connectCopyTarget(pgUrl!);
  });
  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    for (const n of created.splice(0)) {
      await adminSql()
        .unsafe(`drop database if exists ${n} with (force)`)
        .catch(() => {});
    }
    await admin.close().catch(() => {});
  });
  const count = async (t: CopyTarget, table: string) =>
    Number(
      (
        await (
          t.orm as unknown as { $client: { unsafe(t: string): Promise<Record<string, unknown>[]> } }
        ).$client.unsafe(`select count(*)::int as n from ${table}`)
      )[0]!.n,
    );

  (pgUrl ? test : test.skip)("a full copy: ids kept, sequence continues, verified", async () => {
    const sq = seedSqliteSource(dir);
    const target = await connectCopyTarget(await freshDatabase());
    try {
      const r = await copySqliteToPg(sq, target, { dryRun: false, exclude: [], pageSize: 2 });
      expect(r.verified).toBe(true);
      expect(await count(target, "orgs")).toBe(3);
      expect(await count(target, "org_members")).toBe(2);
      const ev = r.sequences.find((x) => x.table === "events")!;
      expect(ev.next).toBe(4001);
      const c = (
        target.orm as unknown as {
          $client: { unsafe(t: string, p?: unknown[]): Promise<Record<string, unknown>[]> };
        }
      ).$client;
      const ids = (await c.unsafe("select id from events order by id")).map((x) => Number(x.id));
      expect(ids).toEqual([5, 17, 4000]);
      // setval took effect: the next generated id is above every copied one
      const [n] = await c.unsafe(
        "insert into events (public_id, org_id, type) values ('new-evt', 'o1', 'run.queued') returning id",
      );
      expect(Number(n!.id)).toBe(4001);
    } finally {
      sq.close();
      await target.close();
    }
  });

  (pgUrl ? test : test.skip)("a failed copy deletes what it wrote", async () => {
    const sq = seedSqliteSource(dir);
    const url = await freshDatabase();
    const target = await connectCopyTarget(url);
    let changed = false;
    try {
      const snap = openSnapshotSource(sq);
      await expect(
        copySqliteToPg(snap.db, target, {
          dryRun: false,
          exclude: [],
          batchSize: 1,
          yieldNow: async () => {
            if (changed) return;
            changed = true;
            sq.run("update orgs set name = 'changed mid-copy'");
          },
        }),
      ).rejects.toThrow(/changed in the source during the copy/);
      snap.close();
      expect(changed).toBe(true);
      expect(await count(target, "orgs")).toBe(0);
      expect(await count(target, "events")).toBe(0);
      expect(await count(target, "org_members")).toBe(0);
    } finally {
      sq.close();
      await target.close();
    }
  });

  (pgUrl ? test : test.skip)("a second run on the same target is refused by the lock", async () => {
    const sq = seedSqliteSource(dir);
    const url = await freshDatabase();
    const t1 = await connectCopyTarget(url);
    const t2 = await connectCopyTarget(url);
    let hold!: () => void;
    const gate = new Promise<void>((r) => (hold = r));
    let inside!: () => void;
    const started = new Promise<void>((r) => (inside = r));
    try {
      const snap = openSnapshotSource(sq);
      const first = copySqliteToPg(snap.db, t1, {
        dryRun: false,
        exclude: [],
        yieldNow: async () => {
          inside();
          await gate;
        },
      });
      await started;
      const sq2 = new Database(join(dir, "src.db"), { readonly: true, strict: true });
      await expect(copySqliteToPg(sq2, t2, { dryRun: false, exclude: [] })).rejects.toThrow(
        "a copy is already running",
      );
      sq2.close();
      hold();
      expect((await first).verified).toBe(true);
      snap.close();
      // released with the first run: the lock does not outlive it
      expect((await count(t1, "orgs")) === 3).toBe(true);
      // try and release in one statement, so a pooled connection never keeps the lock
      const [probe] = await (
        t2.orm as unknown as {
          $client: { unsafe(t: string): Promise<Record<string, unknown>[]> };
        }
      ).$client.unsafe(
        "select pg_try_advisory_lock(1280525136) as ok, pg_advisory_unlock(1280525136) as freed",
      );
      expect(probe!.ok).toBe(true);
    } finally {
      hold();
      sq.close();
      await t1.close();
      await t2.close();
    }
  });
});

describe("poolSettings", () => {
  const keys = [
    "TURNTABLE_PG_POOL_MAX",
    "TURNTABLE_PG_STATEMENT_TIMEOUT_MS",
    "TURNTABLE_PG_REQUIRE_TLS",
  ];
  afterEach(() => {
    for (const k of keys) delete process.env[k];
  });
  test("bounded pool, optional statement timeout, TLS demanded on request", async () => {
    const { poolSettings } = await import("../src/db/pg");
    expect(poolSettings("postgres://h/db")).toEqual({ max: 10 });
    process.env.TURNTABLE_PG_POOL_MAX = "5";
    process.env.TURNTABLE_PG_STATEMENT_TIMEOUT_MS = "30000";
    expect(poolSettings("postgres://h/db")).toEqual({
      max: 5,
      connection: { statement_timeout: 30000 },
    });
    process.env.TURNTABLE_PG_POOL_MAX = "0";
    expect(() => poolSettings("postgres://h/db")).toThrow(/TURNTABLE_PG_POOL_MAX/);
    process.env.TURNTABLE_PG_POOL_MAX = "5";
    process.env.TURNTABLE_PG_REQUIRE_TLS = "1";
    expect(() => poolSettings("postgres://h/db")).toThrow(/sslmode/);
    expect(() => poolSettings("postgres://h/db?sslmode=disable")).toThrow(/sslmode/);
    expect(poolSettings("postgres://h/db?sslmode=require").max).toBe(5);
  });
});
