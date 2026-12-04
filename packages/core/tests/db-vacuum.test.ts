// `instance_db_vacuum` (#1018): a background job on a worker thread that returns the SQLite file's
// free pages to the disk. Refusals leave the file untouched.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { listAudit, openDatabase, type Db } from "../src/db";
import { systemOrgId } from "../src/audit/failures";
import { resetAdminJobs, startAdminJob } from "../src/db/admin-jobs";
import { runVacuum } from "../src/db/db-vacuum-collect";
import { setFreeSpaceProbe } from "../src/db/db-vacuum";
import { DIALECT } from "../src/db/dialect";
import * as s from "../src/db/schema";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { instanceDbVacuumOp } from "../src/ops/definitions/instance-db-vacuum";
import { seedTenant } from "./ops-helpers";

const sqliteOnly = DIALECT === "sqlite" ? describe : describe.skip;

sqliteOnly("instance_db_vacuum", () => {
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
  const as = { kind: "bearer", token: "" } as const;
  const call = (op: string, input: Record<string, unknown> = {}, e: DispatchEnv = env()) =>
    dispatch(e, { ...as, token: secret }, op, input);
  // The dispatcher answers a refusal with its code only; the handler's message is what a log shows.
  const direct = (input: Record<string, unknown> = {}, backup: unknown = env().backup) =>
    instanceDbVacuumOp.handler({ db, backup, now: () => Date.now() } as never, input as never);
  async function finish(jobId: string): Promise<any> {
    for (let i = 0; i < 400; i++) {
      const r: any = await call("instance_db_job_status", { job_id: jobId });
      if (r.output.state !== "running") return r.output;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error("the vacuum job did not finish");
  }
  /** A file with a big table, then most of it deleted: lots of free pages. */
  function fragment(autoVacuum?: "incremental") {
    const w = new Database(dbPath);
    if (autoVacuum) w.run("PRAGMA auto_vacuum = INCREMENTAL");
    w.run("CREATE TABLE fat (id INTEGER PRIMARY KEY, body BLOB)");
    if (autoVacuum) w.run("VACUUM");
    for (let i = 0; i < 100; i++)
      w.run("INSERT INTO fat (body) VALUES (?)", [Buffer.alloc(20_000, 1)]);
    w.run("DELETE FROM fat WHERE id > 5");
    w.run("PRAGMA wal_checkpoint(TRUNCATE)");
    w.close();
  }

  beforeEach(async () => {
    resetAdminJobs();
    dir = mkdtempSync(join(tmpdir(), "tt-vacuum-"));
    dbPath = join(dir, "turntable.db");
    db = openDatabase(dbPath);
    secret = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
  });
  afterEach(() => {
    setFreeSpaceProbe(undefined);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns a job id at once; the status reports bytes before and after and the file shrinks", async () => {
    fragment();
    const before = statSync(dbPath).size;
    const r: any = await call("instance_db_vacuum");
    expect(r.ok).toBe(true);
    expect(r.output.job_id).toMatch(/^job_/);
    expect(r.output.state).toBe("running");
    const st = await finish(r.output.job_id);
    expect(st.state).toBe("done");
    expect(st.kind).toBe("db_vacuum");
    expect(st.result.mode).toBe("vacuum");
    expect(st.result.db_bytes_before).toBeGreaterThanOrEqual(before);
    expect(st.result.db_bytes_after).toBeLessThan(st.result.db_bytes_before / 2);
    expect(st.result.bytes_freed).toBeGreaterThan(0);
    expect(statSync(dbPath).size).toBe(st.result.db_bytes_after);
    expect(st.result.freelist_pages_after).toBe(0);
  });

  test("with incremental auto_vacuum it returns the free pages in slices", () => {
    fragment("incremental");
    const r = runVacuum({ dbPath, busyTimeoutMs: 1000 });
    expect(r.mode).toBe("incremental");
    expect(r.freelistPagesBefore).toBeGreaterThan(0);
    expect(r.freelistPagesAfter).toBe(0);
    expect(r.dbBytesAfter).toBeLessThan(r.dbBytesBefore / 2);
  });

  test("the data survives: rows that were not deleted are still there and the file is sound", async () => {
    fragment();
    const r: any = await call("instance_db_vacuum");
    await finish(r.output.job_id);
    const w = new Database(dbPath, { readonly: true });
    expect(w.query("SELECT count(*) AS n FROM fat").get()).toEqual({ n: 5 });
    expect(w.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    w.close();
  });

  test("refused while attempts are running unless force; nothing starts", async () => {
    fragment();
    const t = await seedTenant(db, "org-a");
    await db.orm
      .update(s.jobAttempts)
      .set({ state: "running" })
      .where(eq(s.jobAttempts.id, t.attemptId));
    const size = statSync(dbPath).size;
    const refused: any = await call("instance_db_vacuum");
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe("conflict");
    await expect(direct()).rejects.toThrow(/attempt\(s\) are running/);
    expect(statSync(dbPath).size).toBeGreaterThanOrEqual(size);
    const forced: any = await call("instance_db_vacuum", { force: true });
    expect(forced.ok).toBe(true);
    expect((await finish(forced.output.job_id)).state).toBe("done");
  });

  test("refused without free disk of 1.1 times the database size; at the limit it runs", async () => {
    fragment();
    const size = statSync(dbPath).size;
    setFreeSpaceProbe(() => Math.floor(size * 1.1) - 1);
    const refused: any = await call("instance_db_vacuum");
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe("conflict");
    await expect(direct()).rejects.toThrow(/not enough free disk/);
    setFreeSpaceProbe(() => Math.ceil(size * 1.1));
    const ok: any = await call("instance_db_vacuum");
    expect(ok.ok).toBe(true);
    await finish(ok.output.job_id);
  });

  test("one vacuum at a time", async () => {
    fragment();
    let release!: () => void;
    startAdminJob("db_vacuum", () => new Promise((res) => (release = () => res({}))));
    const b: any = await call("instance_db_vacuum");
    expect(b.ok).toBe(false);
    expect(b.error.code).toBe("conflict");
    await expect(direct()).rejects.toThrow(/already running/);
    release();
  });

  test("Postgres is refused with a clear message", async () => {
    const r: any = await call("instance_db_vacuum", {}, env({ backup: { dialect: "pg" } }));
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("invalid_input");
    await expect(direct({}, { dialect: "pg" })).rejects.toThrow(/only supports SQLite/);
  });

  test("audited in the system chain, REST only, instance admin only", async () => {
    fragment();
    const r: any = await call("instance_db_vacuum");
    await finish(r.output.job_id);
    const rows = await listAudit(db, { orgId: await systemOrgId(db) });
    expect(rows.some((a) => a.op === "instance_db_vacuum" && a.effect === "write")).toBe(true);
    for (const n of ["instance_db_vacuum", "instance_db_job_status", "log_store_reclaim"]) {
      const op = registry.ops.find((o) => o.name === n)!;
      expect(op.mcp).toBe(false);
      expect(op.auth).toEqual({ type: "instance", minRole: "admin" });
    }
    const anon: any = await dispatch(
      env(),
      { kind: "bearer", token: "tti_nope" },
      "instance_db_vacuum",
      {},
    );
    expect(anon.ok).toBe(false);
  });
});
