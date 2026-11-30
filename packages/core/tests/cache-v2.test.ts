import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheGrants } from "../src/cache/grants";
import { jobCacheProvider } from "../src/cache/job";
import { createCacheService, type CacheService } from "../src/cache/service";
import { FsCacheStore } from "../src/cache/store";
import { createOrg, createProject, openDatabase, type Run } from "../src/db";

// A client that follows the actions/cache v2 flow: three twirp calls with the runtime token as a
// bearer, and Azure block-blob requests to the signed URLs.
const tmp = mkdtempSync(join(tmpdir(), "tt-cache-v2-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function tarOf(name: string, data: string): Buffer {
  const d = Buffer.from(data);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${d.length.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write("0", 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, d, Buffer.alloc((512 - (d.length % 512)) % 512), Buffer.alloc(1024)]);
}

async function world(
  o: {
    v2?: boolean;
    runtime?: Map<string, string>;
    now?: () => number;
    quota?: number;
    maxEntry?: number;
  } = {},
) {
  const db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "acme", name: "Acme" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  const svc = createCacheService({
    db,
    store: new FsCacheStore(join(tmp, `blobs-${Math.random().toString(36).slice(2)}`)),
    grants: new CacheGrants(),
    orgQuotaBytes: o.quota ?? 10 * 1024 ** 2,
    maxEntryBytes: o.maxEntry ?? 4 * 1024 ** 2,
    baseUrl: "http://cache.test",
    v2: o.v2 ?? true,
    ...(o.now ? { now: o.now } : {}),
    ...(o.runtime ? { attemptOfRuntimeToken: (t: string) => o.runtime!.get(t) } : {}),
  });
  const grant = (attempt: string, klass: "protected" | "untrusted_pr" = "protected") =>
    svc.grants.issue({
      attemptId: attempt,
      own: {
        orgId: org.id,
        projectId: project.id,
        klass,
        refScope: klass === "protected" ? "-" : "pr-1",
      },
      releaseRestore: false,
      egress: "open",
    });
  return { svc, grant, org, project, db };
}

const P = "http://cache.test/twirp/github.actions.results.api.v1.CacheService/";
const rpc = (svc: CacheService, token: string, method: string, body: unknown) =>
  svc.handle(
    new Request(`${P}${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  ) as Promise<Response>;

/** Saves like the client: create, Put Blob (or blocks), finalize. */
async function save(
  svc: CacheService,
  token: string,
  key: string,
  bytes: Buffer,
  blocks = 0,
): Promise<Response> {
  const c = await rpc(svc, token, "CreateCacheEntry", { key, version: "v1" });
  const created = (await c.json()) as { ok: boolean; signed_upload_url: string };
  if (!created.ok) throw new Error("not created");
  const url = created.signed_upload_url;
  if (blocks === 0) {
    const p = await svc.handle(
      new Request(url, {
        method: "PUT",
        headers: { "content-length": String(bytes.length) },
        body: bytes,
      }),
    );
    expect(p?.status).toBe(201);
  } else {
    const size = Math.ceil(bytes.length / blocks);
    const ids: string[] = [];
    // Sent out of order, as the concurrent client does.
    for (const i of [...Array(blocks).keys()].reverse()) {
      const id = Buffer.from(`block-${i}`).toString("base64");
      ids[i] = id;
      const r = await svc.handle(
        new Request(`${url}&comp=block&blockid=${encodeURIComponent(id)}`, {
          method: "PUT",
          body: bytes.subarray(i * size, (i + 1) * size),
        }),
      );
      expect(r?.status).toBe(201);
    }
    const list = `<BlockList>${ids.map((i) => `<Latest>${i}</Latest>`).join("")}</BlockList>`;
    const r = await svc.handle(new Request(`${url}&comp=blocklist`, { method: "PUT", body: list }));
    expect(r?.status).toBe(201);
  }
  return rpc(svc, token, "FinalizeCacheEntryUpload", {
    key,
    version: "v1",
    size_bytes: String(bytes.length),
  });
}

async function restore(svc: CacheService, token: string, key: string, restoreKeys: string[] = []) {
  const r = await rpc(svc, token, "GetCacheEntryDownloadURL", {
    key,
    version: "v1",
    restore_keys: restoreKeys,
  });
  const d = (await r.json()) as { ok: boolean; signed_download_url: string; matched_key: string };
  if (!d.ok) return undefined;
  const got = await svc.handle(new Request(d.signed_download_url));
  return {
    matched: d.matched_key,
    status: got?.status,
    body: Buffer.from(await got!.arrayBuffer()),
  };
}

describe("cache v2 twirp service", () => {
  test("saves and restores one archive", async () => {
    const w = await world();
    const t = w.grant("a1");
    const bytes = tarOf("node_modules/a.js", "hello");
    const f = await save(w.svc, t, "Key-One", bytes);
    expect(f.status).toBe(200);
    expect(((await f.json()) as { ok: boolean }).ok).toBe(true);
    const r = await restore(w.svc, w.grant("a2"), "key-one");
    expect(r?.status).toBe(200);
    expect(r?.matched).toBe("key-one");
    // What is served is the canonical re-emission, with the file inside.
    expect(r!.body.includes(Buffer.from("hello"))).toBe(true);
  });

  test("a block upload sent out of order assembles in block list order", async () => {
    const w = await world();
    const t = w.grant("a1");
    const bytes = tarOf("node_modules/b.js", "z".repeat(5000));
    const f = await save(w.svc, t, "blocks", bytes, 4);
    expect(f.status).toBe(200);
    const r = await restore(w.svc, t, "blocks");
    expect(r?.body.includes(Buffer.from("z".repeat(5000)))).toBe(true);
  });

  test("restore keys match by prefix and report the matched key", async () => {
    const w = await world();
    const t = w.grant("a1");
    await save(w.svc, t, "npm-abc", tarOf("node_modules/x", "x"));
    const r = await restore(w.svc, t, "npm-zzz", ["npm-"]);
    expect(r?.matched).toBe("npm-abc");
    expect(await restore(w.svc, t, "other")).toBeUndefined();
  });

  test("creating an existing entry answers ok false", async () => {
    const w = await world();
    const t = w.grant("a1");
    await save(w.svc, t, "dup", tarOf("node_modules/x", "x"));
    const c = await rpc(w.svc, t, "CreateCacheEntry", { key: "dup", version: "v1" });
    expect(((await c.json()) as { ok: boolean }).ok).toBe(false);
  });

  test("an untrusted job never reads a protected entry, and the namespaces stay apart", async () => {
    const w = await world();
    await save(w.svc, w.grant("prot"), "secret", tarOf("node_modules/x", "protected"));
    expect(await restore(w.svc, w.grant("pr", "untrusted_pr"), "secret")).toBeUndefined();
  });

  test("a refused archive fails Finalize and stores nothing", async () => {
    const w = await world();
    const t = w.grant("a1");
    const bad = tarOf("/etc/cron.d/x", "boom");
    const f = await save(w.svc, t, "bad", bad);
    expect(f.status).toBe(400);
    expect(await restore(w.svc, t, "bad")).toBeUndefined();
  });

  test("a size that does not match is refused", async () => {
    const w = await world();
    const t = w.grant("a1");
    const bytes = tarOf("node_modules/a.js", "hello");
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "k", version: "v1" })
    ).json()) as {
      signed_upload_url: string;
    };
    await w.svc.handle(new Request(c.signed_upload_url, { method: "PUT", body: bytes }));
    const f = await rpc(w.svc, t, "FinalizeCacheEntryUpload", {
      key: "k",
      version: "v1",
      size_bytes: String(bytes.length + 1),
    });
    expect(f.status).toBe(400);
  });

  test("an upload larger than the entry limit is refused", async () => {
    const w = await world();
    const t = w.grant("a1");
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "big", version: "v1" })
    ).json()) as {
      signed_upload_url: string;
    };
    const r = await w.svc.handle(
      new Request(c.signed_upload_url, { method: "PUT", body: Buffer.alloc(5 * 1024 ** 2) }),
    );
    expect(r?.status).toBe(413);
  });

  test("a bad token, an ended job and a signed URL of an ended job all get 401", async () => {
    const w = await world();
    const t = w.grant("a1");
    expect(
      (await rpc(w.svc, "nope-nope-nope-nope", "CreateCacheEntry", { key: "k", version: "v" }))
        .status,
    ).toBe(401);
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "k", version: "v1" })
    ).json()) as {
      signed_upload_url: string;
    };
    w.svc.grants.revoke("a1");
    expect((await rpc(w.svc, t, "CreateCacheEntry", { key: "k2", version: "v" })).status).toBe(401);
    const r = await w.svc.handle(new Request(c.signed_upload_url, { method: "PUT", body: "x" }));
    expect(r?.status).toBe(401);
  });

  test("the artifact runtime token of the same attempt is accepted as the bearer", async () => {
    const runtime = new Map<string, string>();
    const w = await world({ runtime });
    w.grant("a1");
    runtime.set("a.b.c-runtime-token", "a1");
    const c = await rpc(w.svc, "a.b.c-runtime-token", "CreateCacheEntry", {
      key: "k",
      version: "v1",
    });
    expect(((await c.json()) as { ok: boolean }).ok).toBe(true);
    // A runtime token for an attempt with no cache grant gets nothing.
    runtime.set("x.y.z-other-token", "ghost");
    expect(
      (await rpc(w.svc, "x.y.z-other-token", "CreateCacheEntry", { key: "k", version: "v1" }))
        .status,
    ).toBe(401);
  });

  test("a signed URL does not work for a different capability or after a commit", async () => {
    const w = await world();
    const t = w.grant("a1");
    expect(
      (
        await w.svc.handle(
          new Request("http://cache.test/_cache/v2/blob?sig=guess", { method: "PUT", body: "x" }),
        )
      )?.status,
    ).toBe(401);
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "k", version: "v1" })
    ).json()) as {
      signed_upload_url: string;
    };
    const bytes = tarOf("node_modules/a.js", "hello");
    await w.svc.handle(new Request(c.signed_upload_url, { method: "PUT", body: bytes }));
    await rpc(w.svc, t, "FinalizeCacheEntryUpload", {
      key: "k",
      version: "v1",
      size_bytes: String(bytes.length),
    });
    const again = await w.svc.handle(
      new Request(c.signed_upload_url, { method: "PUT", body: bytes }),
    );
    expect(again?.status).toBe(401);
  });

  test("v1 keeps working next to v2", async () => {
    const w = await world();
    const t = w.grant("a1");
    const api = `http://cache.test/_cache/${t}/_apis/artifactcache`;
    const bytes = tarOf("node_modules/v1.js", "v1");
    const r = await w.svc.handle(
      new Request(`${api}/caches`, {
        method: "POST",
        body: JSON.stringify({ key: "one", version: "v", cacheSize: bytes.length }),
      }),
    );
    const { cacheId } = (await r!.json()) as { cacheId: number };
    await w.svc.handle(
      new Request(`${api}/caches/${cacheId}`, {
        method: "PATCH",
        headers: { "content-range": `bytes 0-${bytes.length - 1}/*` },
        body: bytes,
      }),
    );
    const c = await w.svc.handle(
      new Request(`${api}/caches/${cacheId}`, {
        method: "POST",
        body: JSON.stringify({ size: bytes.length }),
      }),
    );
    expect(c?.status).toBe(200);
    const hit = await w.svc.handle(new Request(`${api}/cache?keys=one&version=v`));
    expect(hit?.status).toBe(200);
  });

  test("with v2 off the twirp service and signed URLs are not served", async () => {
    const w = await world({ v2: false });
    const t = w.grant("a1");
    expect(
      await w.svc.handle(
        new Request(`${P}CreateCacheEntry`, {
          method: "POST",
          headers: { authorization: `Bearer ${t}` },
          body: "{}",
        }),
      ),
    ).toBeUndefined();
    expect(w.svc.v2).toBe(false);
  });

  test("blocks staged together all succeed, and the block list assembles them", async () => {
    const w = await world();
    const t = w.grant("a1");
    const bytes = tarOf("node_modules/c.js", "k".repeat(6000));
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "par", version: "v1" })
    ).json()) as { signed_upload_url: string };
    const n = 4;
    const size = Math.ceil(bytes.length / n);
    const ids = [...Array(n).keys()].map((i) => Buffer.from(`b-${i}`).toString("base64"));
    const rs = await Promise.all(
      ids.map((id, i) =>
        w.svc.handle(
          new Request(`${c.signed_upload_url}&comp=block&blockid=${encodeURIComponent(id)}`, {
            method: "PUT",
            body: bytes.subarray(i * size, (i + 1) * size),
          }),
        ),
      ),
    );
    expect(rs.map((r) => r?.status)).toEqual([201, 201, 201, 201]);
    const list = `<BlockList>${ids.map((i) => `<Latest>${i}</Latest>`).join("")}</BlockList>`;
    expect(
      (
        await w.svc.handle(
          new Request(`${c.signed_upload_url}&comp=blocklist`, { method: "PUT", body: list }),
        )
      )?.status,
    ).toBe(201);
    const f = await rpc(w.svc, t, "FinalizeCacheEntryUpload", {
      key: "par",
      version: "v1",
      size_bytes: String(bytes.length),
    });
    expect(f.status).toBe(200);
  });

  test("the signed URL carries the capability as sig, so the client masks it", async () => {
    const w = await world();
    const t = w.grant("a1");
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "m", version: "v1" })
    ).json()) as { signed_upload_url: string };
    const u = new URL(c.signed_upload_url);
    expect(u.pathname).toBe("/_cache/v2/blob");
    expect((u.searchParams.get("sig") ?? "").length).toBeGreaterThan(20);
  });

  test("a staged block id is not replaced by a second PUT", async () => {
    const w = await world();
    const t = w.grant("a1");
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "dup", version: "v1" })
    ).json()) as { signed_upload_url: string };
    const put = (body: string) =>
      w.svc.handle(
        new Request(`${c.signed_upload_url}&comp=block&blockid=YQ`, { method: "PUT", body }),
      );
    expect((await put("one"))?.status).toBe(201);
    expect((await put("two"))?.status).toBe(409);
    const list = "<BlockList><Latest>YQ</Latest><Latest>YQ</Latest></BlockList>";
    expect(
      (
        await w.svc.handle(
          new Request(`${c.signed_upload_url}&comp=blocklist`, { method: "PUT", body: list }),
        )
      )?.status,
    ).toBe(400);
  });

  test("the upload window counts from the last request, not from create", async () => {
    let clock = 1_000_000;
    const w = await world({ now: () => clock });
    const t = w.grant("a1");
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "slow", version: "v1" })
    ).json()) as { signed_upload_url: string };
    const block = (id: string) =>
      w.svc.handle(
        new Request(`${c.signed_upload_url}&comp=block&blockid=${id}`, {
          method: "PUT",
          body: "x",
        }),
      );
    for (const id of ["YQ", "Yg", "Yw"]) {
      expect((await block(id))?.status).toBe(201);
      clock += 6 * 60_000;
      // Another twirp call runs the expiry sweep.
      await rpc(w.svc, t, "GetCacheEntryDownloadURL", { key: "none", version: "v1" });
    }
    // 18 minutes after create, still alive; idle for over ten minutes, gone.
    expect((await block("ZA"))?.status).toBe(201);
    clock += 10 * 60_000 + 1;
    expect((await block("ZQ"))?.status).toBe(401);
  });

  test("no spooled block files are left behind", async () => {
    const before = new Set(readdirSync(tmp));
    const w = await world();
    const t = w.grant("a1");
    await save(w.svc, t, "blocks2", tarOf("node_modules/b.js", "q".repeat(3000)), 3);
    const dirs = readdirSync(tmp).filter((d) => d.startsWith("blobs-") && !before.has(d));
    const left = dirs.flatMap((d) => readdirSync(join(tmp, d))).filter((f) => /\.b\d+$/.test(f));
    expect(left).toEqual([]);
  });
});

describe("cache v2 spool files", () => {
  const spooled = (): string[] =>
    (readdirSync(tmp, { recursive: true }) as string[]).filter(
      (f) => /\.b\d+$/.test(f) && !before.has(f),
    );
  // Files other tests left behind are not this test's to judge.
  const before = new Set<string>();
  beforeAll(() => {
    for (const f of readdirSync(tmp, { recursive: true }) as string[]) before.add(f);
  });

  test("a Put Blob after staged blocks is refused and leaves no spool file", async () => {
    const w = await world();
    const t = w.grant("sp1");
    const bytes = tarOf("a.js", "hi");
    const c = (await (
      await rpc(w.svc, t, "CreateCacheEntry", { key: "mix", version: "v1" })
    ).json()) as { signed_upload_url: string };
    const block = await w.svc.handle(
      new Request(`${c.signed_upload_url}&comp=block&blockid=YQ`, {
        method: "PUT",
        body: bytes,
      }),
    );
    expect(block?.status).toBe(201);
    const put = await w.svc.handle(
      new Request(c.signed_upload_url, {
        method: "PUT",
        headers: { "content-length": String(bytes.length) },
        body: bytes,
      }),
    );
    expect(put?.status).toBe(409);
    const fin = await rpc(w.svc, t, "FinalizeCacheEntryUpload", {
      key: "mix",
      version: "v1",
      size_bytes: String(bytes.length),
    });
    expect(fin.status).toBe(400);
    // The staged block still completes the upload, and nothing is left on disk.
    const list = await w.svc.handle(
      new Request(`${c.signed_upload_url}&comp=blocklist`, {
        method: "PUT",
        body: "<BlockList><Latest>YQ</Latest></BlockList>",
      }),
    );
    expect(list?.status).toBe(201);
    const done = await rpc(w.svc, t, "FinalizeCacheEntryUpload", {
      key: "mix",
      version: "v1",
      size_bytes: String(bytes.length),
    });
    expect(done.status).toBe(200);
    expect(spooled()).toEqual([]);
  });

  test("a finalized block upload leaves no spool file", async () => {
    const w = await world();
    const f = await save(w.svc, w.grant("sp2"), "blocks", tarOf("b.js", "y".repeat(2000)), 3);
    expect(f.status).toBe(200);
    expect(spooled()).toEqual([]);
  });
});

describe("job wiring", () => {
  test("a job gets the v2 results URL and its cache token only when v2 is on", async () => {
    for (const v2 of [true, false]) {
      const w = await world({ v2 });
      const job = await jobCacheProvider(
        w.db,
        w.svc,
      )({
        run: { local: false, event: "push", ref: "refs/heads/main", prNumber: null } as Run,
        attemptId: "a1",
        scope: { orgId: w.org.id, projectId: w.project.id },
        klass: "protected",
        egress: "open",
      });
      expect(job?.v2).toEqual(
        v2 ? { resultsUrl: "http://cache.test/", token: job!.secret } : undefined,
      );
      // The token that goes in ACTIONS_RUNTIME_TOKEN is a working bearer for the v2 service.
      if (v2) {
        const r = await rpc(w.svc, job!.v2!.token, "CreateCacheEntry", { key: "k", version: "v" });
        expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
      }
    }
  });
  test("a block upload reserves what it stages: a small one evicts nothing, a large one is not capped at half the class", async () => {
    const mb = 1024 ** 2;
    // The protected share is 40% of 10 MiB. Three 1 MiB entries leave 0.19 MiB free, which is
    // enough for a few staged blocks but not for the old half-class (2 MiB) reservation.
    const w = await world({ quota: 10 * mb, maxEntry: 4 * mb });
    const t = w.grant("a1");
    for (const k of ["e1", "e2", "e3"]) {
      expect(
        (await save(w.svc, t, k, tarOf(`node_modules/${k}.js`, "x".repeat(mb - 2048)))).status,
      ).toBe(200);
    }
    const small = tarOf("node_modules/s.js", "s".repeat(4000));
    expect((await save(w.svc, t, "small", small, 2)).status).toBe(200);
    for (const k of ["e1", "e2", "e3", "small"])
      expect((await restore(w.svc, t, k))?.status).toBe(200);
    // An archive over half the class still saves in blocks: the class holds it once the others go.
    const big = tarOf("node_modules/b.js", "b".repeat(3 * mb));
    expect((await save(w.svc, t, "big", big, 3)).status).toBe(200);
    expect((await restore(w.svc, t, "big"))?.body.length).toBe(big.length);
  });
});
