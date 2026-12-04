// `instance_db_stats` (#1011): table and index sizes of a fixture database, on a worker thread,
// instance administrator only, REST only, audited.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAudit, openDatabase, type Db } from "../src/db";
import { systemOrgId } from "../src/audit/failures";
import { collectDbStats } from "../src/db/db-stats-collect";
import { DIALECT } from "../src/db/dialect";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";

const sqliteOnly = DIALECT === "sqlite" ? describe : describe.skip;

sqliteOnly("instance_db_stats", () => {
  let dir: string;
  let dbPath: string;
  let db: Db;
  let secret: string;
  const env = (over: Partial<DispatchEnv> = {}): DispatchEnv => ({
    registry,
    db,
    allowInstance: true,
    backup: { dialect: "sqlite", dataDir: dir, dbPath, keep: 10 },
    ...over,
  });
  const start = (input: Record<string, unknown> = {}, e: DispatchEnv = env()) =>
    dispatch(e, { kind: "bearer", token: secret }, "instance_db_stats", input);
  // Starts the job and polls the status op until it is done, as a client does.
  const call = async (input: Record<string, unknown> = {}, e: DispatchEnv = env()) => {
    const r = await start(input, e);
    if (!r.ok) return r;
    const { job_id } = r.output as { job_id: string };
    for (let i = 0; i < 200; i++) {
      const st = await dispatch(e, { kind: "bearer", token: secret }, "instance_db_job_status", {
        job_id,
      });
      if (!st.ok) return st;
      const o = st.output as { state: string; result: unknown; error: string | null };
      if (o.state === "done") return { ok: true as const, output: o.result };
      if (o.state === "failed") return { ok: false as const, error: o.error };
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error("the stats job did not finish");
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tt-dbstats-"));
    dbPath = join(dir, "turntable.db");
    db = openDatabase(dbPath);
    secret = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
    const w = new Database(dbPath);
    w.run("CREATE TABLE fat (id INTEGER PRIMARY KEY, body BLOB, tag TEXT)");
    w.run("CREATE INDEX fat_tag ON fat (tag)");
    w.run("CREATE TABLE thin (id INTEGER PRIMARY KEY, n INTEGER)");
    for (let i = 0; i < 50; i++) {
      w.run("INSERT INTO fat (body, tag) VALUES (?, ?)", [Buffer.alloc(20_000, 1), `t${i}`]);
    }
    w.run("INSERT INTO thin (n) VALUES (1)");
    w.close();
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("reports tables and indexes largest first, with rows, page facts and the WAL size", async () => {
    const r = await call();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as any;
    expect(out.source).toBe("dbstat");
    expect(out.page_size).toBeGreaterThan(0);
    expect(out.page_count).toBeGreaterThan(0);
    expect(out.db_bytes).toBeGreaterThan(0);
    expect(out.wal_bytes).toBeGreaterThanOrEqual(0);
    expect(out.freelist_bytes).toBe(out.freelist_pages * out.page_size);
    const fat = out.objects.find((o: any) => o.name === "fat");
    expect(out.objects[0].name).toBe("fat"); // the 1 MB table is the largest
    expect(fat.kind).toBe("table");
    expect(fat.rows).toBe(50);
    expect(fat.bytes).toBeGreaterThan(900_000);
    const idx = out.objects.find((o: any) => o.name === "fat_tag");
    expect(idx).toMatchObject({ kind: "index", table: "fat", rows: 50 });
    const sorted = out.objects.map((o: any) => o.bytes ?? -1);
    expect(sorted).toEqual([...sorted].sort((a: number, b: number) => b - a));
    expect(out.objects_total).toBeGreaterThanOrEqual(out.objects.length);
    expect((await call({ limit: 1 }).then((x) => (x as any).output)).objects).toHaveLength(1);
  });

  test("without dbstat it estimates tables from column lengths and leaves indexes unsized", () => {
    const s = collectDbStats({ dbPath, busyTimeoutMs: 1000, noDbstat: true });
    expect(s.source).toBe("length");
    const fat = s.objects.find((o) => o.name === "fat")!;
    expect(fat.rows).toBe(50);
    expect(fat.bytes).toBeGreaterThan(1_000_000 - 1);
    expect(s.objects.find((o) => o.name === "fat_tag")!.bytes).toBeNull();
    expect(s.objects[0]!.name).toBe("fat");
  });

  test("start returns a job id at once, status says running then returns the result", async () => {
    const r = await start();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as { job_id: string; state: string };
    expect(out.job_id).toMatch(/^job_/);
    expect(out.state).toBe("running"); // the scan has not finished when the request is answered
    const first = await dispatch(
      env(),
      { kind: "bearer", token: secret },
      "instance_db_job_status",
      {
        job_id: out.job_id,
      },
    );
    expect(first.ok).toBe(true);
    let done: any;
    for (let i = 0; i < 200 && done?.state !== "done"; i++) {
      await new Promise((res) => setTimeout(res, 25));
      done = (
        (await dispatch(env(), { kind: "bearer", token: secret }, "instance_db_job_status", {
          job_id: out.job_id,
        })) as any
      ).output;
    }
    expect(done.state).toBe("done");
    expect(done.result.objects[0].name).toBe("fat");
    expect(done.error).toBeNull();
    const unknown = await dispatch(
      env(),
      { kind: "bearer", token: secret },
      "instance_db_job_status",
      {
        job_id: "job_nope",
      },
    );
    expect(unknown.ok).toBe(false);
  });

  test("the event loop keeps turning while the stats are read", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const r = await call();
    clearInterval(timer);
    expect(r.ok).toBe(true);
    expect(ticks).toBeGreaterThan(0);
  });

  test("audited as a read in the system chain, REST only, instance admin only, refused on Postgres", async () => {
    await call();
    const rows = await listAudit(db, { orgId: await systemOrgId(db) });
    expect(rows.some((a) => a.op === "instance_db_stats" && a.effect === "read")).toBe(true);
    const op = registry.ops.find((o) => o.name === "instance_db_stats")!;
    expect(op.mcp).toBe(false);
    expect(op.http).toEqual({ method: "POST", path: "/instance/db-stats" });
    const anon = await dispatch(
      env(),
      { kind: "bearer", token: "tti_nope" },
      "instance_db_stats",
      {},
    );
    expect(anon.ok).toBe(false);
    const pg = await call({}, env({ backup: { dialect: "pg" } }));
    expect(pg.ok).toBe(false);
  });

  test("lists the autoindexes of TEXT primary keys and counts multibyte text in bytes", () => {
    const w = new Database(dbPath);
    w.run("CREATE TABLE logs (k TEXT PRIMARY KEY, v TEXT)");
    for (let i = 0; i < 200; i++)
      w.run("INSERT INTO logs VALUES (?, ?)", [`key-${i}`, "é".repeat(50)]);
    w.close();
    const s = collectDbStats({ dbPath, busyTimeoutMs: 1000 });
    expect(
      s.objects.some(
        (o) =>
          o.kind === "index" && o.table === "logs" && o.name.startsWith("sqlite_autoindex_logs"),
      ),
    ).toBe(true);
    const f = collectDbStats({ dbPath, busyTimeoutMs: 1000, noDbstat: true });
    const logs = f.objects.find((o) => o.name === "logs");
    expect(logs?.bytes).toBeGreaterThanOrEqual(200 * 100); // 2 bytes per é, not 1
  });
});
