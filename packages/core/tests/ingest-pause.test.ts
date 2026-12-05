// Ingest pause (#1023): a paused instance's webhook endpoint writes nothing, the copy completes
// with the source unchanged, and a resume redelivers what GitHub recorded as failed, ingested once.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, getDelivery, openDatabase } from "../src/db";
import { type CopyTarget, setCopyTargetOpener } from "../src/db/copy-to-pg";
import type { AppAuth } from "../src/github/app-auth";
import { redeliverSince } from "../src/github/redeliver";
import { Poller } from "../src/poll/poller";
import { pollConfigSchema } from "../src/poll/config";
import { startExporter, type AuditSink } from "../src/audit/export";
import { WEBHOOK_PATH, createWebhookHandler } from "../src/github/webhook";
import { INGEST_PAUSE_TTL_MS, processIngest } from "../src/ingest/pause";
import { dispatch, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { processDrain, resetProcessDrain } from "../src/scheduler/drain";
import { onPostgres } from "./pg-mode";
import { WEBHOOK_SECRET, fakeFacts, inst, repo, setup, sign } from "./github-helpers";

const require_ = createRequire(import.meta.url);
const pglite = "@electric-sql/pglite";
const drv = "drizzle-orm/pglite";
const dirs: string[] = [];
const targets: CopyTarget[] = [];

afterEach(async () => {
  processIngest.reset();
  resetProcessDrain();
  setCopyTargetOpener(undefined);
  for (const t of targets.splice(0)) await t.close().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sqliteDescribe = onPostgres ? describe.skip : describe;

function counts(db: Db): string {
  const src = (db.orm as unknown as { $client: Database }).$client;
  const names = src
    .query("select name from sqlite_master where type = 'table' order by name")
    .all() as { name: string }[];
  return JSON.stringify(
    names.map((t) => [
      t.name,
      (src.query(`select count(*) as n from "${t.name}"`).get() as { n: number }).n,
    ]),
  );
}

async function world() {
  const dir = mkdtempSync(join(tmpdir(), "tt-ingest-"));
  dirs.push(dir);
  const s = await setup("42", () => openDatabase(join(dir, "db.sqlite")));
  const f = fakeFacts();
  f.installations.set("100", inst("100"));
  f.repos.set("100", [repo("1", "api")]);
  const handler = createWebhookHandler({ db: s.db, store: s.store, facts: f.facts, log: () => {} });
  const post = (guid: string, secret = WEBHOOK_SECRET) => {
    const body = JSON.stringify({ action: "created", installation: { id: 100 } });
    return handler.handle(
      new Request(`http://x${WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "x-github-event": "installation",
          "x-github-delivery": guid,
          "x-hub-signature-256": sign(secret, body),
        },
        body,
      }),
    );
  };
  const token = (await createInstanceTokenFromCli(s.db, { name: "ops" })).secret;
  const call = (op: string, input: Record<string, unknown> = {}) =>
    dispatch({ registry, db: s.db, allowInstance: true }, { kind: "bearer", token }, op, input);
  return { ...s, handler, post, call };
}

sqliteDescribe("ingest pause", () => {
  test("paused: a signed webhook gets 503 with Retry-After and writes no row anywhere", async () => {
    const w = await world();
    expect((await w.call("instance_ingest_pause", { reason: "copy" })).ok).toBe(true);
    const before = counts(w.db);
    const res = await w.post("paused-guid-0001");
    expect(res?.status).toBe(503);
    expect(res?.headers.get("retry-after")).toBe("60");
    // a forged signature is still 401, and writes no failure audit row either
    expect((await w.post("paused-guid-0002", "wrong-secret"))?.status).toBe(401);
    expect(counts(w.db)).toBe(before);
    expect(await getDelivery(w.db, "paused-guid-0001")).toBeUndefined();
  });

  test("the pause is persisted: a fresh process state still reads it", async () => {
    const w = await world();
    await w.call("instance_ingest_pause", { reason: "copy" });
    processIngest.reset(); // a restart forgets memory, not the stored row
    expect(await processIngest.paused(w.db)).toBe(true);
    const st = await w.call("instance_ingest_pause_status");
    expect(st.ok && (st.output as { paused: boolean }).paused).toBe(true);
    if (st.ok)
      expect((st.output as { still_active: string[] }).still_active.length).toBeGreaterThan(0);
  });

  test("an instance_db_copy started while paused completes with the source unchanged", async () => {
    const w = await world();
    await w.call("instance_ingest_pause", { reason: "copy" });
    processDrain.set(true, "copy", Date.now());
    process.env.TURNTABLE_COPY_TARGET_URL = "postgres://invalid.example/db";
    try {
      setCopyTargetOpener(async () => {
        const { PGlite } = require_(pglite) as { PGlite: new () => { close(): Promise<void> } };
        const { drizzle } = require_(drv) as { drizzle: (c: unknown) => unknown };
        const client = new PGlite();
        const t = { orm: drizzle(client), close: () => client.close() } as unknown as CopyTarget;
        targets.push(t);
        return { orm: t.orm, close: async () => {} } as CopyTarget;
      });
      const started = w.call("instance_db_copy", {
        target_url_env: "TURNTABLE_COPY_TARGET_URL",
        dry_run: false,
      });
      // webhooks arriving during the copy are refused
      expect((await w.post("during-copy-0001"))?.status).toBe(503);
      const r = await started;
      expect(r.ok).toBe(true);
      if (r.ok) expect((r.output as { verified: boolean }).verified).toBe(true);
    } finally {
      delete process.env.TURNTABLE_COPY_TARGET_URL;
    }
    expect(await getDelivery(w.db, "during-copy-0001")).toBeUndefined();
  });

  test("resume redelivers deliveries that failed since the pause, and they ingest once", async () => {
    const w = await world();
    const pausedAt = Date.parse("2026-12-01T10:00:00Z");
    await processIngest.pause(w.db, "copy", "test", pausedAt);
    expect((await w.post("redeliver-0001"))?.status).toBe(503);
    const was = await processIngest.resume(w.db, "test", pausedAt + 60_000);
    expect(was.paused).toBe(true);

    const calls: string[] = [];
    const list = [
      { id: 11, guid: "redeliver-0001", delivered_at: "2026-12-01T10:05:00Z", status_code: 503 },
      { id: 12, guid: "already-ok-0001", delivered_at: "2026-12-01T10:06:00Z", status_code: 202 },
      { id: 13, guid: "already-ok-0001", delivered_at: "2026-12-01T10:04:00Z", status_code: 503 },
      { id: 14, guid: "before-pause-01", delivered_at: "2026-12-01T09:00:00Z", status_code: 500 },
    ];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url.replace("https://api.test", "")}`);
      if (init?.method === "POST") {
        // GitHub re-sends the same GUID to the endpoint
        const r = await w.post("redeliver-0001");
        expect(r?.status).toBe(202);
        return new Response("{}", { status: 202 });
      }
      return Response.json(list);
    }) as never;
    const auth = { apiBase: "https://api.test", appJwt: async () => "jwt" } as unknown as AppAuth;
    const res = await redeliverSince(auth, pausedAt, { fetch: fetcher, sleep: async () => {} });
    expect(res).toMatchObject({ failed_found: 1, redelivered: 1, errors: 0, truncated: false });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([
      "POST /app/hook/deliveries/11/attempts",
    ]);
    expect((await getDelivery(w.db, "redeliver-0001"))?.id).toBe("redeliver-0001");
    // the same GUID again is a duplicate: ingested once
    const again = await w.post("redeliver-0001");
    expect(await again?.json()).toEqual({ status: "duplicate" });
  });

  test("redelivery is bounded", async () => {
    const list = Array.from({ length: 5 }, (_, i) => ({
      id: i + 1,
      guid: `g-${i}-00000000`,
      delivered_at: "2026-12-01T10:05:00Z",
      status_code: 503,
    }));
    let posts = 0;
    const fetcher = (async (_u: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        return new Response("{}", { status: 202 });
      }
      return Response.json(list);
    }) as never;
    const auth = { apiBase: "https://api.test", appJwt: async () => "jwt" } as unknown as AppAuth;
    const res = await redeliverSince(auth, 0, { fetch: fetcher, sleep: async () => {}, max: 2 });
    expect(posts).toBe(2);
    expect(res).toMatchObject({ failed_found: 5, redelivered: 2, truncated: true });
  });

  test("redelivery goes oldest first, opens a margin before the pause, and a second resume continues", async () => {
    const w = await world();
    const pausedAt = Date.parse("2026-12-01T10:00:00Z");
    await processIngest.pause(w.db, "copy", "test", pausedAt);
    expect(await processIngest.lastPauseSince(w.db)).toBeNull();
    await processIngest.resume(w.db, "test", pausedAt + 60_000);
    // the window outlives the resume
    expect(await processIngest.lastPauseSince(w.db)).toBe(pausedAt);
    const list = [
      { id: 3, guid: "newest-000001", delivered_at: "2026-12-01T10:05:00Z", status_code: 503 },
      { id: 2, guid: "oldest-000001", delivered_at: "2026-12-01T10:01:00Z", status_code: 503 },
      // GitHub's clock ran 2 minutes behind: inside the margin
      { id: 1, guid: "skewed-000001", delivered_at: "2026-12-01T09:58:00Z", status_code: 503 },
      { id: 0, guid: "too-old-00001", delivered_at: "2026-12-01T09:00:00Z", status_code: 503 },
    ];
    const posts: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(url.replace("https://api.test/app/hook/deliveries/", ""));
        return new Response("{}", { status: 202 });
      }
      return Response.json(list);
    }) as never;
    const auth = { apiBase: "https://api.test", appJwt: async () => "jwt" } as unknown as AppAuth;
    const res = await redeliverSince(auth, pausedAt, {
      fetch: fetcher,
      sleep: async () => {},
      max: 2,
    });
    expect(posts).toEqual(["1/attempts", "2/attempts"]);
    expect(res).toMatchObject({ failed_found: 3, redelivered: 2, truncated: true });
  });

  test("a resume call after the pause ended redelivers for the stored window", async () => {
    const w = await world();
    await processIngest.pause(w.db, "copy", "test", Date.parse("2026-12-01T10:00:00Z"));
    await processIngest.resume(w.db, "test", Date.now());
    const r = (await w.call("instance_ingest_resume")) as { ok: boolean; value?: unknown };
    expect(JSON.stringify(r)).toContain("no GitHub App configured");
    expect(JSON.stringify(r)).not.toContain("not paused");
  });

  test("the audit exporter does not export while paused, and does after resume", async () => {
    const w = await world();
    // the pause op writes its own audit row, which an unpaused exporter would send
    await w.call("instance_ingest_pause", { reason: "copy" });
    const sent: number[] = [];
    const sink: AuditSink = {
      name: "spy",
      async write(_slug, lines) {
        sent.push(lines.length);
      },
    };
    const before = counts(w.db);
    const stop = startExporter(w.db, [sink], { intervalMs: 15, log: () => {} });
    await Bun.sleep(150);
    expect(sent).toEqual([]);
    expect(counts(w.db)).toBe(before);
    processIngest.reset();
    await w.call("instance_ingest_resume");
    await Bun.sleep(200);
    stop();
    expect(sent.length).toBeGreaterThan(0);
  });

  test("a paused poller makes no GitHub call; after resume catchUp polls", async () => {
    const w = await world();
    let fetches = 0;
    const cfg = pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        {
          repo: "acme/web",
          workflow: ".github/workflows/ci.yml",
          defaultBranch: "main",
          prMode: "allowlist",
          authors: ["octocat"],
        },
      ],
    });
    await processIngest.pause(w.db, "copy", "test", Date.now());
    const poller = new Poller({
      db: w.db,
      config: cfg,
      fetch: (async () => {
        fetches++;
        return new Response("[]", { status: 200 });
      }) as never,
      log: () => {},
    });
    poller.start();
    await Bun.sleep(150);
    expect(fetches).toBe(0);
    await processIngest.resume(w.db, "test", Date.now());
    expect(poller.catchUp()).toBe(1);
    await Bun.sleep(300);
    expect(fetches).toBeGreaterThan(0);
    poller.stop();
  });

  test("the cache is short, so another process's change shows up", () => {
    expect(INGEST_PAUSE_TTL_MS).toBeLessThanOrEqual(5_000);
  });
});
