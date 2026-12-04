// Table and index sizes of a SQLite file (#1011), read through a read-only connection. The image
// is distroless, so there is no `sqlite3_analyzer` to ask. Uses the `dbstat` virtual table when
// the build has it; otherwise estimates a table's bytes from `sum(length(col))` over its columns
// (indexes then have no size). Synchronous: run it on a worker thread (db-stats-worker.ts).
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";

export type DbObjectStat = {
  name: string;
  kind: "table" | "index";
  /** The table an index belongs to (the table itself for a table). */
  table: string;
  /** Bytes on disk (`dbstat`), or an estimate from column lengths (`length`). Null: unknown. */
  bytes: number | null;
  /** Rows in the table; for an index, the table's row count (a partial index may hold fewer). */
  rows: number;
};

export type DbStats = {
  source: "dbstat" | "length";
  dbBytes: number;
  walBytes: number;
  pageSize: number;
  pageCount: number;
  freelistPages: number;
  objects: DbObjectStat[];
};

export type DbStatsRequest = {
  dbPath: string;
  busyTimeoutMs: number;
  /** TEST ONLY: skip `dbstat` to exercise the fallback. */
  noDbstat?: boolean | undefined;
};

const ident = (id: string): string => `"${id.replaceAll('"', '""')}"`;
const literal = (s: string): string => `'${s.replaceAll("'", "''")}'`;

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function collectDbStats(req: DbStatsRequest): DbStats {
  const db = new Database(req.dbPath, { readonly: true, strict: true });
  try {
    db.run(`PRAGMA busy_timeout = ${req.busyTimeoutMs}`);
    const pragma = (name: string): number =>
      Object.values(db.query<Record<string, number>, []>(`PRAGMA ${name}`).get() ?? {})[0] ?? 0;
    const master = db
      .query<{ name: string; type: string; tbl_name: string }, []>(
        "SELECT name, type, tbl_name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_autoindex%'",
      )
      .all();
    const tables = master.filter((m) => m.type === "table");
    const rows = new Map<string, number>();
    for (const t of tables) {
      rows.set(
        t.name,
        db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${ident(t.name)}`).get()?.n ?? 0,
      );
    }
    const bytes = new Map<string, number>();
    let source: DbStats["source"] = "length";
    if (!req.noDbstat) {
      try {
        for (const r of db
          .query<{ name: string; b: number }, []>(
            "SELECT name, sum(pgsize) AS b FROM dbstat GROUP BY name",
          )
          .all()) {
          bytes.set(r.name, r.b);
        }
        source = "dbstat";
      } catch {
        bytes.clear(); // no dbstat in this build
      }
    }
    if (source === "length") {
      for (const t of tables) {
        const cols = db
          .query<{ name: string }, []>(`SELECT name FROM pragma_table_info(${literal(t.name)})`)
          .all();
        if (cols.length === 0) continue;
        const sum = cols.map((c) => `coalesce(sum(length(${ident(c.name)})), 0)`).join(" + ");
        bytes.set(
          t.name,
          db.query<{ b: number }, []>(`SELECT ${sum} AS b FROM ${ident(t.name)}`).get()?.b ?? 0,
        );
      }
    }
    const objects: DbObjectStat[] = master.map((m) => ({
      name: m.name,
      kind: m.type as "table" | "index",
      table: m.tbl_name,
      bytes: bytes.get(m.name) ?? (source === "dbstat" ? 0 : null),
      rows: rows.get(m.tbl_name) ?? 0,
    }));
    objects.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.name.localeCompare(b.name));
    return {
      source,
      dbBytes: fileBytes(req.dbPath),
      walBytes: fileBytes(`${req.dbPath}-wal`),
      pageSize: pragma("page_size"),
      pageCount: pragma("page_count"),
      freelistPages: pragma("freelist_count"),
      objects,
    };
  } finally {
    db.close();
  }
}
