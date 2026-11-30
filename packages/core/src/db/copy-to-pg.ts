// Copies a SQLite instance database into Postgres (#716), for the hosted move off SQLite.
//
// It runs inside a server that started on SQLite, so the schema modules and repos are the SQLite
// ones and cannot talk to the target. Everything here is raw SQL: the source is read through its
// bun:sqlite handle (read-only statements, the file is never written), the target through the
// driver behind a drizzle pg handle (Bun's SQL client, or PGlite in tests).
//
// Shape of a run:
//  1. refuse a target that already holds rows in any table this copy writes, before it is touched;
//  2. migrate the target (idempotent, under the same advisory lock a booting server uses);
//  3. copy table by table in foreign-key order, in batches, yielding between them;
//  4. reset identity sequences so the next generated id is above every copied one;
//  5. verify per-table counts and an order-independent checksum over primary keys, and walk
//     every audit chain on the target (links, hashes, checkpoint positions, head equal to source).
// The whole run reads the source inside ONE read transaction, so every table comes from one
// snapshot (the caller passes a separate read-only connection, see `openSnapshotSource`). A
// checksum over the full content of every copied row is kept, and once the copy is checked the
// snapshot is renewed and the source re-read: a row that changed meanwhile fails the run (the
// target is emptied) instead of giving `verified: true` with stale contents.
// Only one real copy runs at a time: the op holds an in-process mutex (`acquireCopySlot`), and a
// real run also takes a session advisory lock on the target, so a second process pointed at the
// same database is refused with "a copy is already running" instead of failing on its rows.
// Every pass over a table (the stats on both sides and the final re-read) works in pages and
// yields to the event loop between them, so no stretch of synchronous work is longer than one
// page. The target is read by keyset on the primary key, never by OFFSET.
// A failed copy empties what it wrote, which is safe because step 1 proved the target was empty.
// A target is never judged "identical": a key checksum cannot see changed contents, so a target
// that holds anything is refused and must be emptied first.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { walkChainPages } from "../audit/verify";
import { applyPgMigrations, poolSettings } from "./pg";
import { migrations } from "./migrations.pg.generated";
import type { AuditRow } from "./repos";

type PgOrm = PgDatabase<never, Record<string, unknown>>;
type Row = Record<string, unknown>;

/** A target: a drizzle pg handle and a way to close it. */
export type CopyTarget = { orm: PgOrm; close(): Promise<void> };

/** Test hook: how a URL becomes a target. The default connects with Bun's SQL client. */
let openTarget: (url: string) => Promise<CopyTarget> = async (url) => {
  const { drizzle } = await import("drizzle-orm/bun-sql");
  // the same TLS requirement as the server's own pool, since this target receives the whole database
  const orm = drizzle({ connection: { url, ...poolSettings(url), max: 3 } } as never);
  return {
    orm: orm as unknown as PgOrm,
    close: async () =>
      void (await (orm as unknown as { $client: { close(): Promise<void> } }).$client.close()),
  };
};
const defaultOpener = openTarget;
export function setCopyTargetOpener(fn: ((url: string) => Promise<CopyTarget>) | undefined): void {
  openTarget = fn ?? defaultOpener;
}

/**
 * A separate read-only connection to the SQLite file, for the one-snapshot read. An in-memory
 * database has no second connection (tests only): the handle itself is used.
 */
export function openSnapshotSource(live: Database): { db: Database; close(): void } {
  const file = live.filename;
  if (!file || file === ":memory:") return { db: live, close: () => {} };
  const db = new Database(file, { readonly: true, strict: true });
  db.run("PRAGMA busy_timeout = 5000");
  return { db, close: () => db.close() };
}
export const connectCopyTarget = (url: string): Promise<CopyTarget> => openTarget(url);

/** Runs one parameterised statement on the target's driver and returns its rows. */
async function query(orm: PgOrm, text: string, params: unknown[] = []): Promise<Row[]> {
  const c = (orm as unknown as { $client: Record<string, unknown> }).$client;
  if (typeof c.unsafe === "function") {
    return (await (c.unsafe as (t: string, p: unknown[]) => Promise<Row[]>)(text, params)) as Row[];
  }
  const r = await (c.query as (t: string, p: unknown[]) => Promise<{ rows: Row[] }>)(text, params);
  return r.rows;
}

const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export type TableReport = {
  table: string;
  source_rows: number;
  /** Rows the target held before this run. */
  target_rows: number;
  copied: number;
  checksum: string | null;
};

export type CopyOptions = {
  dryRun: boolean;
  /** Tables left out, e.g. the log tables once they live in the log store. */
  exclude: readonly string[];
  batchSize?: number;
  /** Rows per page while checking and re-reading (default 5000); a test uses a small one. */
  pageSize?: number;
  /** Called between batches; a real server yields to its event loop. */
  yieldNow?: () => Promise<void>;
};

export type CopyReport = {
  dry_run: boolean;
  /** The target held no rows in any copied table (anything else is refused). */
  target_state: "empty";
  migrations_applied: string[];
  excluded: string[];
  tables: TableReport[];
  sequences: { table: string; column: string; next: number }[];
  audit: { orgs: number; entries: number } | null;
  verified: boolean;
};

export class CopyRefused extends Error {}

const ALREADY_RUNNING = "a copy is already running";

let slotTaken = false;

/**
 * The in-process mutex of real runs. Throws `CopyRefused` while another run holds it; the caller
 * releases it when its run ends. It is taken before anything is written, so a refused second run
 * leaves no trace.
 */
export function acquireCopySlot(): () => void {
  if (slotTaken) throw new CopyRefused(ALREADY_RUNNING);
  slotTaken = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slotTaken = false;
  };
}

/** A key for the target-side advisory lock that only this program uses. */
const COPY_LOCK = 0x4c53_4350; // "LSCP"

type Conn = { unsafe(t: string, p?: unknown[]): Promise<Row[]>; release(): void };

/**
 * A session advisory lock on the target, so a run in another process against the same database is
 * refused. Bun's client holds it on a reserved connection (a pooled one would drop it); the
 * server drops it if this process dies. PGlite has one connection, so the lock sits on it.
 */
async function lockTarget(orm: PgOrm): Promise<() => Promise<void>> {
  const c = (orm as unknown as { $client: { reserve?: () => Promise<Conn> } }).$client;
  const conn = typeof c.reserve === "function" ? await c.reserve() : undefined;
  const run = (text: string): Promise<Row[]> =>
    conn ? conn.unsafe(text, [COPY_LOCK]) : query(orm, text, [COPY_LOCK]);
  try {
    const [r] = await run("select pg_try_advisory_lock($1) as ok");
    if (r?.ok !== true) throw new CopyRefused(ALREADY_RUNNING);
  } catch (err) {
    conn?.release();
    throw err;
  }
  return async () => {
    await run("select pg_advisory_unlock($1)").catch(() => {});
    conn?.release();
  };
}

const NOT_EMPTY = "the target already holds rows: use an empty database";

/** Refuses a target that has rows in any of these tables (a table it lacks yet counts as empty). */
async function refuseNonEmpty(orm: PgOrm, names: readonly string[]): Promise<void> {
  const present = await query(
    orm,
    "select table_name from information_schema.tables where table_schema = current_schema()",
  );
  const have = new Set(present.map((r) => String(r.table_name)));
  for (const t of names) {
    if (!have.has(t)) continue;
    const [r] = await query(orm, `select 1 as x from ${q(t)} limit 1`);
    if (r) throw new CopyRefused(NOT_EMPTY);
  }
}

type Col = { name: string; pg: string };
type TableInfo = {
  name: string;
  pk: string[];
  /** The primary key is declared, so it can be paged by keyset (else the pk is every column). */
  keyed: boolean;
  cols: Col[];
  identity: string | null;
};

/** Rows read per page while checking. */
const PAGE = 5000;

/** Tables of the SQLite file that carry data (not migration bookkeeping, not SQLite's own). */
function sourceTables(src: Database): string[] {
  return src
    .query<{ name: string }, []>(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '\\_\\_%' escape '\\' order by name",
    )
    .all()
    .map((r) => r.name);
}

/** Parents before children, from the SQLite foreign keys; ties by name so the order is stable. */
export function fkOrder(src: Database, tables: readonly string[]): string[] {
  const set = new Set(tables);
  const deps = new Map<string, Set<string>>();
  for (const t of tables) {
    const parents = src
      .query<{ table: string }, []>(`pragma foreign_key_list(${q(t)})`)
      .all()
      .map((f) => f.table)
      .filter((p) => p !== t);
    // a parent that is excluded cannot be satisfied by this copy: the child's rows would dangle
    for (const p of parents) {
      if (!set.has(p)) {
        throw new CopyRefused(`table ${t} references excluded table ${p}; exclude both or neither`);
      }
    }
    deps.set(t, new Set(parents));
  }
  const out: string[] = [];
  const left = new Set(tables);
  while (left.size > 0) {
    const ready = [...left].filter((t) => [...(deps.get(t) ?? [])].every((p) => !left.has(p)));
    if (ready.length === 0) throw new CopyRefused("the foreign keys form a cycle");
    ready.sort();
    for (const t of ready) {
      out.push(t);
      left.delete(t);
    }
  }
  return out;
}

async function describeTables(src: Database, orm: PgOrm, tables: string[]): Promise<TableInfo[]> {
  const out: TableInfo[] = [];
  for (const t of tables) {
    const info = src.query<{ name: string; pk: number }, []>(`pragma table_info(${q(t)})`).all();
    const target = await query(
      orm,
      "select column_name, data_type, is_identity, is_nullable, column_default from information_schema.columns where table_schema = current_schema() and table_name = $1",
      [t],
    );
    if (target.length === 0) throw new CopyRefused(`the target has no table ${t}`);
    const byName = new Map(target.map((r) => [String(r.column_name), r] as const));
    const cols: Col[] = [];
    for (const c of info) {
      const m = byName.get(c.name);
      if (!m) throw new CopyRefused(`the target table ${t} has no column ${c.name}`);
      cols.push({ name: c.name, pg: String(m.data_type) });
    }
    // The dialects number their migrations differently, so the schemas are compared by shape: a
    // target column the source lacks must be fillable by the database itself.
    const have = new Set(cols.map((c) => c.name));
    for (const r of target) {
      if (
        !have.has(String(r.column_name)) &&
        r.is_nullable === "NO" &&
        r.column_default === null &&
        r.is_identity !== "YES"
      ) {
        throw new CopyRefused(
          `the target table ${t} has a required column ${String(r.column_name)} the source lacks: start the source on this build first`,
        );
      }
    }
    const pk = info
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const id = target.find((r) => r.is_identity === "YES");
    out.push({
      name: t,
      pk: pk.length > 0 ? pk : cols.map((c) => c.name),
      keyed: pk.length > 0,
      cols,
      identity: id ? String(id.column_name) : null,
    });
  }
  return out;
}

/** One stored value, as the target's column type wants it. */
export function toPg(v: unknown, pgType: string): unknown {
  if (v === null || v === undefined) return null;
  if (pgType === "boolean") return v === 1 || v === true || v === "1";
  if (pgType === "bytea") return v instanceof Uint8Array ? v : Buffer.from(String(v));
  return v;
}

const rowKey = (t: TableInfo, r: Row): string => t.pk.map((c) => String(r[c])).join("\u0000");

/** Order-independent: the sum of the rows' sha256 as 256-bit numbers. */
class Checksum {
  #sum = 0n;
  add(key: string): void {
    const h = createHash("sha256").update(key).digest("hex");
    this.#sum = (this.#sum + BigInt(`0x${h}`)) % (1n << 256n);
  }
  hex(): string {
    return this.#sum.toString(16).padStart(64, "0");
  }
}

/** A stable text for every column of one source row, typed so 1 and "1" differ. */
function contentKey(t: TableInfo, r: Row): string {
  return t.cols
    .map((c) => {
      const v = r[c.name];
      if (v === null || v === undefined) return "n";
      if (v instanceof Uint8Array) return `b${Buffer.from(v).toString("hex")}`;
      return `${typeof v === "bigint" ? "i" : typeof v === "number" ? "d" : "s"}${String(v)}`;
    })
    .join("\u0001");
}

type Yield = () => Promise<void>;

/** Digest of the full content of every row of one source table, as the open snapshot sees it. */
async function sourceContent(
  src: Database,
  t: TableInfo,
  yieldNow: Yield,
  page: number,
): Promise<string> {
  const cs = new Checksum();
  let last = 0;
  for (;;) {
    const rows = batchRows(src, t, last, page);
    if (rows.length === 0) break;
    for (const r of rows) cs.add(contentKey(t, r));
    last = rows.at(-1)!.__rowid as number;
    // between pages, so the longest synchronous stretch is one page
    await yieldNow();
  }
  return cs.hex();
}

async function sourceStats(
  src: Database,
  t: TableInfo,
  yieldNow: Yield,
  page: number,
): Promise<{ rows: number; checksum: string }> {
  const cs = new Checksum();
  let rows = 0;
  let last = 0;
  const cols = t.pk.map(q).join(", ");
  for (;;) {
    const got = src
      .query<Row, [number]>(
        `select rowid as __rowid, ${cols} from ${q(t.name)} where rowid > ? order by rowid limit ${page}`,
      )
      .all(last);
    if (got.length === 0) break;
    for (const r of got) cs.add(rowKey(t, r));
    rows += got.length;
    last = got.at(-1)!.__rowid as number;
    await yieldNow();
  }
  return { rows, checksum: cs.hex() };
}

/**
 * Count and key checksum of one target table, paged by keyset: each page starts after the last
 * key of the previous one, so a page costs the same at any depth (OFFSET rescans every earlier
 * row, so a large table would grow with the square of its size and reach the statement timeout).
 * A table without a declared primary key is paged on the physical row id instead; the checksum
 * does not depend on order.
 */
async function targetStats(
  orm: PgOrm,
  t: TableInfo,
  yieldNow: Yield,
  page: number,
): Promise<{ rows: number; checksum: string }> {
  const cs = new Checksum();
  let rows = 0;
  const cols = t.pk.map(q).join(", ");
  // The ctid path is a fallback for a table without a primary key. Every table in the current
  // schema has one, so no real-Postgres test reaches it.
  const order = t.keyed ? cols : "ctid";
  const select = t.keyed ? cols : `${cols}, ctid::text as __ctid`;
  let after: unknown[] | undefined;
  for (;;) {
    const where = after
      ? t.keyed
        ? `where (${cols}) > (${after.map((_, i) => `$${i + 1}`).join(", ")})`
        : "where ctid > $1::tid"
      : "";
    const got = await query(
      orm,
      `select ${select} from ${q(t.name)} ${where} order by ${order} limit ${page}`,
      after ?? [],
    );
    if (got.length === 0) break;
    for (const r of got) cs.add(rowKey(t, r));
    rows += got.length;
    const lastRow = got.at(-1)!;
    // a short page is the last one: no further query to learn that
    if (got.length < page) break;
    after = t.keyed ? t.pk.map((c) => lastRow[c]) : [lastRow.__ctid];
    await yieldNow();
  }
  return { rows, checksum: cs.hex() };
}

const auditRowOf = (r: Row): AuditRow =>
  ({
    id: r.id,
    orgId: r.org_id,
    projectId: r.project_id ?? null,
    principalKind: r.principal_kind,
    principalId: r.principal_id,
    op: r.op,
    effect: r.effect,
    outcome: r.outcome,
    input: r.input,
    createdAt: Number(r.created_at),
    seq: r.seq === null ? null : Number(r.seq),
    prevHash: r.prev_hash ?? null,
    hash: r.hash ?? null,
  }) as AuditRow;

/** Walks every org's audit chain on the target and compares each head with the source's. */
async function verifyAuditOnTarget(
  src: Database,
  orm: PgOrm,
): Promise<{ orgs: number; entries: number }> {
  const orgs = src
    .query<{ org_id: string }, []>("select distinct org_id from audit_log where seq is not null")
    .all()
    .map((r) => r.org_id);
  let entries = 0;
  for (const orgId of orgs) {
    const walk = await walkChainPages(async (after, limit) =>
      (
        await query(
          orm,
          "select * from audit_log where org_id = $1 and seq > $2 order by seq asc limit $3",
          [orgId, after, limit],
        )
      ).map(auditRowOf),
    );
    if (walk.problems.length > 0) {
      throw new CopyRefused(
        `audit chain of org ${orgId} does not verify on the target: ${walk.problems[0]}`,
      );
    }
    const head = src
      .query<{ seq: number; hash: string }, [string]>(
        "select seq, hash from audit_log where org_id = ? and seq is not null order by seq desc limit 1",
      )
      .get(orgId);
    if (!head || walk.headSeq !== head.seq || walk.hashes.get(head.seq) !== head.hash) {
      throw new CopyRefused(`audit chain head of org ${orgId} differs between source and target`);
    }
    // each checkpoint must sit on the entry it signed
    const cps = await query(orm, "select seq, hash from audit_checkpoints where org_id = $1", [
      orgId,
    ]);
    for (const cp of cps) {
      if (walk.hashes.get(Number(cp.seq)) !== cp.hash) {
        throw new CopyRefused(
          `a checkpoint of org ${orgId} does not match its entry on the target`,
        );
      }
    }
    entries += walk.entries;
  }
  return { orgs: orgs.length, entries };
}

function batchRows(src: Database, t: TableInfo, after: number, limit: number): Row[] {
  return src
    .query<Row, [number]>(
      `select rowid as __rowid, * from ${q(t.name)} where rowid > ? order by rowid limit ${limit}`,
    )
    .all(after);
}

/**
 * Copies `src` into the target. `src` is only ever read. With `dryRun` the target is migrated and
 * checked, and nothing is copied. Throws `CopyRefused` with a fixed sentence for every refusal.
 */
export async function copySqliteToPg(
  src: Database,
  target: CopyTarget,
  opts: CopyOptions,
): Promise<CopyReport> {
  // A real run holds the target's advisory lock for its whole length.
  const unlock = opts.dryRun ? undefined : await lockTarget(target.orm);
  // One read transaction for the whole run (the first read below pins the snapshot). A handle
  // already inside a transaction is the caller's to manage, and then cannot be renewed.
  const owns = !src.inTransaction;
  if (owns) src.run("BEGIN");
  try {
    return await copyFromSnapshot(src, target, opts, owns);
  } finally {
    if (owns && src.inTransaction) src.run("ROLLBACK");
    await unlock?.();
  }
}

async function copyFromSnapshot(
  src: Database,
  target: CopyTarget,
  opts: CopyOptions,
  owns: boolean,
): Promise<CopyReport> {
  const { orm } = target;
  // a timer, not setImmediate: it also lets timers and I/O run, and it does not stall when a
  // previous client was just closed (seen under Bun with PGlite)
  const yieldNow = opts.yieldNow ?? (() => new Promise<void>((r) => setTimeout(r, 0)));
  const page = opts.pageSize ?? PAGE;
  const exclude = new Set(opts.exclude);
  const all = sourceTables(src);
  for (const e of exclude) {
    if (!all.includes(e)) throw new CopyRefused(`exclude_tables names an unknown table: ${e}`);
  }
  const names = fkOrder(
    src,
    all.filter((t) => !exclude.has(t)),
  );

  // Check before migrating: a wrong or older database that holds rows is refused untouched.
  await refuseNonEmpty(orm, names);
  const applied = await applyPgMigrations(orm as never, migrations);
  const infos = await describeTables(src, orm, names);
  const reports: TableReport[] = [];
  for (const t of infos) {
    const s = await sourceStats(src, t, yieldNow, page);
    const d = await targetStats(orm, t, yieldNow, page);
    // the migrations may have seeded rows: they would collide with the copy, so refuse them too
    if (d.rows > 0) throw new CopyRefused(NOT_EMPTY);
    reports.push({
      table: t.name,
      source_rows: s.rows,
      target_rows: 0,
      copied: 0,
      checksum: s.checksum,
    });
  }
  const report: CopyReport = {
    dry_run: opts.dryRun,
    target_state: "empty",
    migrations_applied: applied,
    excluded: [...exclude].sort(),
    tables: reports,
    sequences: [],
    audit: null,
    verified: false,
  };
  if (opts.dryRun) return report;

  const size = opts.batchSize ?? 500;
  const content = new Map<string, Checksum>();
  try {
    {
      for (const [i, t] of infos.entries()) {
        const per = Math.max(1, Math.min(size, Math.floor(30_000 / t.cols.length)));
        let after = 0;
        for (;;) {
          const rows = batchRows(src, t, after, per);
          if (rows.length === 0) break;
          const params: unknown[] = [];
          const tuples = rows.map((r) => {
            const ph = t.cols.map((c) => {
              params.push(toPg(r[c.name], c.pg));
              return `$${params.length}`;
            });
            return `(${ph.join(", ")})`;
          });
          await query(
            orm,
            `insert into ${q(t.name)} (${t.cols.map((c) => q(c.name)).join(", ")}) ${t.identity ? "overriding system value " : ""}values ${tuples.join(", ")}`,
            params,
          );
          const cs = content.get(t.name) ?? new Checksum();
          for (const r of rows) cs.add(contentKey(t, r));
          content.set(t.name, cs);
          reports[i]!.copied += rows.length;
          after = rows.at(-1)!.__rowid as number;
          await yieldNow();
        }
      }
    }
    for (const t of infos) {
      if (!t.identity) continue;
      const [m] = await query(
        orm,
        `select coalesce(max(${q(t.identity)}), 0) as m from ${q(t.name)}`,
      );
      const max = Number(m?.m ?? 0);
      await query(orm, `select setval(pg_get_serial_sequence($1, $2), $3, $4)`, [
        q(t.name),
        t.identity,
        Math.max(max, 1),
        max > 0,
      ]);
      report.sequences.push({ table: t.name, column: t.identity, next: max + 1 });
    }

    for (const [i, t] of infos.entries()) {
      const s = await sourceStats(src, t, yieldNow, page);
      const d = await targetStats(orm, t, yieldNow, page);
      if (d.rows !== s.rows || d.checksum !== s.checksum) {
        throw new CopyRefused(
          `table ${t.name} does not match after the copy (counts or key checksum)`,
        );
      }
      reports[i]!.checksum = d.checksum;
    }
    if (owns) {
      // Renew the snapshot and re-read the source: what was copied must still be what is there.
      src.run("ROLLBACK");
      src.run("BEGIN");
      for (const t of infos) {
        if (
          (await sourceContent(src, t, yieldNow, page)) !==
          (content.get(t.name) ?? new Checksum()).hex()
        ) {
          throw new CopyRefused(
            `table ${t.name} changed in the source during the copy: drain the instance and run again`,
          );
        }
      }
    }
    if (names.includes("audit_log")) report.audit = await verifyAuditOnTarget(src, orm);
  } catch (err) {
    // a failed copy or check: the target was empty when this began, so emptying it restores that
    for (const t of infos.toReversed()) {
      await query(orm, `delete from ${q(t.name)}`).catch(() => {});
    }
    throw err;
  }
  report.verified = true;
  return report;
}
