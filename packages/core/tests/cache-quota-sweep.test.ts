// The cache quota sweep and its directory (#858): a lowered quota evicts at boot and on the timer,
// oldest access first, never under a live upload or download; TURNTABLE_CACHE_DIR is created 0700
// and refused inside a workspace; the instance read op reports bytes per org and class.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheGrants } from "../src/cache/grants";
import { prepareCacheDir } from "../src/cache/dir";
import { createCacheService, type CacheService } from "../src/cache/service";
import { FsCacheStore } from "../src/cache/store";
import { createOrg, createProject, type Db, openDatabase } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";

let dir: string;
let db: Db;
let orgId: string;
let projectId: string;
let clock: number;
let store: FsCacheStore;
let grants: CacheGrants;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tt-cache-sweep-"));
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "acme", name: "Acme" });
  orgId = org.id;
  projectId = (await createProject(db, { orgId }, { slug: "app", name: "App" })).id;
  clock = 1_000_000;
  quota.bytes = 400_000;
  store = new FsCacheStore(join(dir, "blobs"));
  grants = new CacheGrants();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// One service per test, as in the server; `quota.bytes` is what an operator lowers between boots.
const quota = { bytes: 400_000 };
const service = (): CacheService =>
  createCacheService({
    db,
    store,
    grants,
    get orgQuotaBytes() {
      return quota.bytes;
    },
    maxEntryBytes: 50_000,
    baseUrl: "http://x",
    now: () => ++clock,
  });

// A valid archive of about `n` bytes.
function archive(name: string, n: number): Buffer {
  const data = Buffer.from("z".repeat(n));
  const h = Buffer.alloc(512);
  h.write(`node_modules/${name}`, 0, 100);
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${n.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write("0", 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (n % 512)) % 512), Buffer.alloc(1024)]);
}

const api = (token: string) => `http://x/_cache/${token}/_apis/artifactcache`;
const grant = (svc: CacheService, attempt = "a1") =>
  svc.grants.issue({
    attemptId: attempt,
    own: { orgId, projectId, klass: "protected", refScope: "-" },
    releaseRestore: false,
  });

async function save(svc: CacheService, token: string, key: string, bytes: Buffer): Promise<number> {
  const r = await svc.handle(
    new Request(`${api(token)}/caches`, {
      method: "POST",
      body: JSON.stringify({ key, version: "v", cacheSize: bytes.length }),
    }),
  );
  expect(r?.status).toBe(200);
  const { cacheId } = (await r!.json()) as { cacheId: number };
  const p = await svc.handle(
    new Request(`${api(token)}/caches/${cacheId}`, {
      method: "PATCH",
      headers: { "content-range": `bytes 0-${bytes.length - 1}/*` },
      body: bytes,
    }),
  );
  expect(p?.status).toBe(200);
  const c = await svc.handle(
    new Request(`${api(token)}/caches/${cacheId}`, {
      method: "POST",
      body: JSON.stringify({ size: bytes.length }),
    }),
  );
  expect(c?.status).toBe(200);
  return cacheId;
}

const hasBlob = async (id: number): Promise<boolean> => (await store.listIds()).includes(id);

describe("quota sweep", () => {
  test("a lowered quota evicts the least recently used entries down to it, and drops their blobs", async () => {
    // protected share is 40% of the org quota: 400k quota gives 160k.
    const big = service();
    const token = grant(big);
    const ids: number[] = [];
    for (const k of ["a", "b", "c", "d"]) ids.push(await save(big, token, k, archive(k, 10_000)));
    // Touch the first so the second is now the oldest.
    const hit = await big.handle(new Request(`${api(token)}/artifacts/${ids[0]}`));
    expect(hit?.status).toBe(200);
    await hit!.arrayBuffer();
    await big.enforceQuota();
    expect(await Promise.all(ids.map(hasBlob))).toEqual([true, true, true, true]);
    // The operator lowers the quota: 100k gives the class 40k, so room for 3 of these 10k entries.
    quota.bytes = 100_000;
    const small = big;
    await small.enforceQuota();
    expect(await Promise.all(ids.map(hasBlob))).toEqual([true, false, true, true]);
    // Running again changes nothing.
    await small.sweep();
    expect(await Promise.all(ids.map(hasBlob))).toEqual([true, false, true, true]);
  });

  test("an entry a download is still streaming is not evicted; once it ends it is", async () => {
    const big = service();
    const token = grant(big);
    const id = await save(big, token, "a", archive("a", 10_000));
    await save(big, token, "b", archive("b", 10_000));
    const dl = await big.handle(new Request(`${api(token)}/artifacts/${id}`));
    expect(dl?.status).toBe(200);
    const reader = dl!.body!.getReader();
    await reader.read(); // started, not finished
    quota.bytes = 1_000; // 400 bytes for the class: everything must go
    const tiny = big;
    await tiny.enforceQuota();
    expect(await hasBlob(id)).toBe(true);
    while (!(await reader.read()).done);
    await tiny.enforceQuota();
    expect(await hasBlob(id)).toBe(false);
    expect((await store.listIds()).length).toBe(0);
  });

  test("a download that is cancelled releases its hold", async () => {
    const big = service();
    const token = grant(big);
    const id = await save(big, token, "a", archive("a", 10_000));
    const dl = await big.handle(new Request(`${api(token)}/artifacts/${id}`));
    await dl!.body!.cancel();
    quota.bytes = 1_000;
    await big.enforceQuota();
    expect(await hasBlob(id)).toBe(false);
  });

  test("an upload that is writing is not evicted even when its reservation is stale", async () => {
    const svc = service();
    const token = grant(svc);
    const bytes = archive("a", 10_000);
    const r = await svc.handle(
      new Request(`${api(token)}/caches`, {
        method: "POST",
        body: JSON.stringify({ key: "a", version: "v", cacheSize: bytes.length }),
      }),
    );
    const { cacheId } = (await r!.json()) as { cacheId: number };
    let push!: (c: Uint8Array) => void;
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (b) => c.enqueue(b);
        end = () => c.close();
      },
    });
    const up = svc.handle(
      new Request(`${api(token)}/caches/${cacheId}`, {
        method: "PATCH",
        headers: { "content-range": `bytes 0-${bytes.length - 1}/*` },
        body,
        duplex: "half",
      }),
    );
    push(bytes.subarray(0, 1000));
    while ((await store.stagedSize(cacheId)) === null) await Bun.sleep(5);
    // Past the upload window the reservation is stale and would normally be fair game.
    clock += 11 * 60_000;
    quota.bytes = 1_000;
    await svc.enforceQuota();
    expect(await store.stagedSize(cacheId)).not.toBeNull();
    end();
    await up.catch(() => {});
  });
});

describe("cache dir", () => {
  test("is created 0700 and an existing wider directory is tightened", async () => {
    const d = join(dir, "vol", "cache");
    expect(await prepareCacheDir(d, { cwd: join(dir, "elsewhere"), home: dir })).toBe(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    mkdirSync(join(dir, "wide"), { mode: 0o755 });
    await prepareCacheDir(join(dir, "wide"), { cwd: join(dir, "elsewhere"), home: dir });
    expect(statSync(join(dir, "wide")).mode & 0o777).toBe(0o700);
  });

  test("a missing top-level directory is not mangled (the refusal sees the real path)", async () => {
    const top = `/ttr-missing-${crypto.randomUUID().slice(0, 8)}`;
    await expect(prepareCacheDir(`${top}/blobs`, { cwd: top, home: dir })).rejects.toThrow(
      /workspace/,
    );
  });

  test("is refused inside the working directory, a workspace root or the sandbox mount, also through a symlink", async () => {
    const cwd = join(dir, "repo");
    mkdirSync(cwd);
    const opts = { cwd, home: dir };
    await expect(prepareCacheDir(join(cwd, "cache"), opts)).rejects.toThrow(/workspace/);
    await expect(prepareCacheDir(cwd, opts)).rejects.toThrow(/workspace/);
    await expect(prepareCacheDir("/workspace/cache", opts)).rejects.toThrow(/workspace/);
    await expect(prepareCacheDir("/github/workspace/cache", opts)).rejects.toThrow(/workspace/);
    await expect(prepareCacheDir("/mnt/sandbox/x", opts)).rejects.toThrow(/sandbox mount/);
    await expect(prepareCacheDir(join(dir, ".cache", "act", "x"), opts)).rejects.toThrow(
      /workspace/,
    );
    symlinkSync(cwd, join(dir, "link"));
    await expect(prepareCacheDir(join(dir, "link", "c"), opts)).rejects.toThrow(/workspace/);
    expect(existsSync(join(cwd, "cache"))).toBe(false);
    await expect(prepareCacheDir("relative/cache", opts)).rejects.toThrow(/absolute/);
  });
});

describe("instance_cache_usage", () => {
  test("reports committed and pending bytes per org and class, for the instance token only", async () => {
    const svc = service();
    const token = grant(svc);
    await save(svc, token, "a", archive("a", 10_000));
    await save(svc, token, "b", archive("b", 5_000));
    await svc.handle(
      new Request(`${api(token)}/caches`, {
        method: "POST",
        body: JSON.stringify({ key: "p", version: "v", cacheSize: 7_000 }),
      }),
    );
    const env: DispatchEnv = { registry, db, allowInstance: true, instanceOrgCap: 4 };
    const secret = (await createInstanceTokenFromCli(db, { name: "ops" })).secret;
    const r = await dispatch(env, { kind: "bearer", token: secret }, "instance_cache_usage", {});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.untrusted).toBe(true);
    const out = r.output as any;
    expect(out.total_pending_bytes).toBe(7_000);
    expect(out.orgs).toHaveLength(1);
    expect(out.orgs[0].org).toBe("acme");
    const cls = out.orgs[0].classes[0];
    expect(cls.class).toBe("protected");
    expect(cls.committed_entries).toBe(2);
    expect(cls.pending_entries).toBe(1);
    expect(cls.pending_bytes).toBe(7_000);
    expect(out.total_committed_bytes).toBe(cls.committed_bytes);
    expect(cls.committed_bytes).toBeGreaterThan(15_000);
    // REST only, never an MCP tool.
    const op = registry.ops.find((o) => o.name === "instance_cache_usage")!;
    expect(op.mcp).toBe(false);
    expect(op.http.path).toBe("/instance/cache-usage");
  });
});

describe("lost blobs", () => {
  test("a lost blob dir is a miss that can be saved again, not a ghost entry", async () => {
    const svc = service();
    const t = grant(svc);
    const id = await save(svc, t, "k1", archive("a", 1000));
    rmSync(join(dir, "blobs"), { recursive: true, force: true });
    const dl = await svc.handle(new Request(`${api(t)}/artifacts/${id}`));
    expect(dl?.status).toBe(404);
    const find = await svc.handle(new Request(`${api(t)}/cache?keys=k1&version=v`));
    expect(find?.status).toBe(204);
    await save(svc, t, "k1", archive("a", 1000));
  });

  test("the boot sweep drops complete rows whose blob is gone", async () => {
    const t0 = grant(service());
    const id = await save(service(), t0, "k2", archive("b", 1000));
    rmSync(join(dir, "blobs"), { recursive: true, force: true });
    const svc = service();
    await svc.sweep();
    const t = grant(svc, "a2");
    const find = await svc.handle(new Request(`${api(t)}/cache?keys=k2&version=v`));
    expect(find?.status).toBe(204);
    expect(id).toBeGreaterThan(0);
    await save(svc, t, "k2", archive("b", 1000));
  });
});
