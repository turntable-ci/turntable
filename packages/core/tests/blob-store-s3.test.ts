// blob_store=s3 (#911): cache archives and run checkouts through a fake S3 bucket (path-style,
// presigned requests only, checked with the SigV4 code). No live cloud call is made.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpClient } from "@turntable/net";
import { drain, planJob, sha256Hex, tarDirectory, type RunEvent } from "@turntable/act-runner";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import { withBlobCheckout } from "../src/blob/checkout";
import { bucketFromEnv, createBucket } from "../src/blob/s3";
import { CacheGrants } from "../src/cache/grants";
import { createCacheService } from "../src/cache/service";
import { S3CacheStore } from "../src/cache/s3-store";
import { FsCacheStore } from "../src/cache/store";
import { createOrg, createProject, openDatabase } from "../src/db";
import type { Checkout, RepoSource } from "../src/scheduler/act-runner";
import { runJob } from "@turntable/act-runner";
import { FAKE_CREDS, startFakeS3 } from "./fake-s3";

let dir: string;
beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "tt-blob-"))));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const tfetch = createHttpClient({ allowHosts: ["127.0.0.1"] }).fetch;

const mkBucket = (s3: ReturnType<typeof startFakeS3>, now?: () => Date) =>
  createBucket(
    { endpoint: s3.endpoint, bucket: s3.bucket, region: "auto", ...FAKE_CREDS },
    {
      fetch: createHttpClient({ allowHosts: [s3.host] }).fetch,
      ...(now ? { now } : {}),
    },
  );

// A one-file tar, enough for the cache's archive checks.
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

describe("cache archives on the bucket", () => {
  async function setup(s3: ReturnType<typeof startFakeS3>, egress?: "none" | "open") {
    const db = openDatabase(":memory:");
    const org = await createOrg(db, { slug: "acme", name: "Acme" });
    const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
    const store = new S3CacheStore(new FsCacheStore(mkdtempSync(join(dir, "c-"))), mkBucket(s3));
    const service = createCacheService({
      db,
      store,
      grants: new CacheGrants(),
      orgQuotaBytes: 10 * 1024 ** 2,
      maxEntryBytes: 4 * 1024 ** 2,
      baseUrl: "http://control.invalid",
    });
    const token = service.grants.issue({
      attemptId: "a1",
      own: { orgId: org.id, projectId: project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
      ...(egress ? { egress } : {}),
    });
    const api = `http://control.invalid/_cache/${token}/_apis/artifactcache`;
    const calls: string[] = [];
    const call = async (path: string, init?: RequestInit): Promise<Response> => {
      calls.push(path);
      return (await service.handle(new Request(`${api}${path}`, init)))!;
    };
    return { service, call, calls, org };
  }

  async function save(call: Awaited<ReturnType<typeof setup>>["call"], archive: Buffer) {
    const r = await call("/caches", {
      method: "POST",
      body: JSON.stringify({ key: "npm-1", version: "v1", cacheSize: archive.length }),
    });
    const { cacheId } = (await r.json()) as { cacheId: number };
    const p = await call(`/caches/${cacheId}`, {
      method: "PATCH",
      headers: { "content-range": `bytes 0-${archive.length - 1}/*` },
      body: archive,
    });
    expect(p.status).toBe(200);
    const c = await call(`/caches/${cacheId}`, { method: "POST", body: JSON.stringify({}) });
    expect(c.status).toBe(200);
    return cacheId;
  }

  test("a hit returns a presigned bucket URL and the server sends no archive bytes", async () => {
    const s3 = startFakeS3();
    try {
      const { call, calls } = await setup(s3, "open");
      const archive = tarOf("a.txt", "x".repeat(2000));
      const id = await save(call, archive);
      // The served blob is in the bucket, under cache/<org>/<id>, and not on the server.
      expect([...s3.objects.keys()]).toEqual([
        expect.stringMatching(new RegExp(`^cache/[^/]+/${id}$`)),
      ]);
      const find = await call("/cache?keys=npm-1&version=v1");
      const text = await find.text();
      expect(text.length).toBeLessThan(2000); // a JSON hit, never the archive
      const hit = JSON.parse(text) as { archiveLocation: string };
      expect(hit.archiveLocation.startsWith(s3.endpoint)).toBe(true);
      expect(calls.some((c) => c.includes("/artifacts/"))).toBe(false);
      const u = new URL(hit.archiveLocation);
      expect(Number(u.searchParams.get("X-Amz-Expires"))).toBeLessThanOrEqual(600);
      const got = await tfetch(hit.archiveLocation);
      expect(got.status).toBe(200);
      expect((await got.arrayBuffer()).byteLength).toBeGreaterThan(0);
      expect(s3.stats.getBytes).toBeGreaterThan(0);
    } finally {
      s3.stop();
    }
  });

  test("a grant whose egress is not open, or unrecorded, gets the server URL, never the bucket's", async () => {
    // `none` is a sandbox with no network; a proxied job (deny all but the proxy) is recorded as
    // `none` too. Neither reaches the bucket host, so a bucket URL would fail and read as a miss.
    for (const egress of ["none", undefined] as const) {
      const s3 = startFakeS3();
      try {
        const { call } = await setup(s3, egress);
        const id = await save(call, tarOf("a.txt", "hello"));
        const hit = (await (await call("/cache?keys=npm-1&version=v1")).json()) as {
          archiveLocation: string;
        };
        expect(hit.archiveLocation.startsWith(s3.endpoint)).toBe(false);
        expect(hit.archiveLocation).toContain(`/_apis/artifactcache/artifacts/${id}`);
        expect(hit.archiveLocation.startsWith("http://control.invalid/_cache/")).toBe(true);
        // The server URL serves the bytes.
        const got = await call(`/artifacts/${id}`);
        expect(got.status).toBe(200);
      } finally {
        s3.stop();
      }
    }
  });

  test("the URL is for one object: a tampered path, signature or an expired URL is refused", async () => {
    const s3 = startFakeS3();
    try {
      const { call } = await setup(s3, "open");
      await save(call, tarOf("a.txt", "hello"));
      const hit = (await (await call("/cache?keys=npm-1&version=v1")).json()) as {
        archiveLocation: string;
      };
      const u = new URL(hit.archiveLocation);
      const other = new URL(u);
      other.pathname = `${u.pathname}0`;
      expect((await tfetch(other)).status).toBe(403);
      const bad = new URL(u);
      bad.searchParams.set("X-Amz-Signature", "0".repeat(64));
      expect((await tfetch(bad)).status).toBe(403);
      const longer = new URL(u);
      longer.searchParams.set("X-Amz-Expires", "86400");
      expect((await tfetch(longer)).status).toBe(403);
      expect(s3.stats.refused).toBe(3);
    } finally {
      s3.stop();
    }
  });

  test("an expired URL is refused by the bucket", async () => {
    let clock = Date.now();
    const s3 = startFakeS3({ now: () => new Date(clock) });
    try {
      const url = mkBucket(s3, () => new Date(clock)).presignGet("cache/o/1");
      s3.objects.set("cache/o/1", new Uint8Array([1]));
      expect((await tfetch(url)).status).toBe(200);
      clock += 601_000;
      expect((await tfetch(url)).status).toBe(403);
    } finally {
      s3.stop();
    }
  });

  test("delete removes the object, and a listing sees what is there", async () => {
    const s3 = startFakeS3();
    try {
      const store = new S3CacheStore(new FsCacheStore(mkdtempSync(join(dir, "c-"))), mkBucket(s3));
      s3.objects.set("cache/orgA/7", new Uint8Array([1]));
      expect(await store.listServedIds()).toEqual([7]);
      await store.delete(7);
      expect(s3.objects.size).toBe(0);
    } finally {
      s3.stop();
    }
  });
});

describe("settings", () => {
  const env = {
    TURNTABLE_BLOB_STORE: "s3",
    TURNTABLE_BLOB_S3_ENDPOINT: "https://acct.r2.example",
    TURNTABLE_BLOB_S3_BUCKET: "b",
    TURNTABLE_BLOB_S3_ACCESS_KEY_ID: "id",
    TURNTABLE_BLOB_S3_SECRET_ACCESS_KEY: "secret",
  };
  test("local is the default and needs nothing", () => {
    expect(bucketFromEnv({})).toBeUndefined();
    expect(bucketFromEnv({ TURNTABLE_BLOB_STORE: "local" })).toBeUndefined();
  });
  test("s3 reads the endpoint, bucket and credentials, region defaults to auto", () => {
    expect(bucketFromEnv(env)).toMatchObject({ bucket: "b", region: "auto" });
    expect(() => bucketFromEnv({ ...env, TURNTABLE_BLOB_S3_BUCKET: "" })).toThrow();
    expect(() => bucketFromEnv({ ...env, TURNTABLE_BLOB_STORE: "gcs" })).toThrow();
    expect(() =>
      bucketFromEnv({ ...env, TURNTABLE_BLOB_S3_ENDPOINT: "http://x.example" }),
    ).toThrow();
  });
});

describe("checkout tarball on the bucket", () => {
  const world = new FakeWorld({ exec: { tickSeconds: 1 } });
  afterAll(() => world.dispose());
  const WF =
    "name: t\non: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";

  async function tarball(): Promise<Uint8Array> {
    const d = mkdtempSync(join(dir, "t-"));
    writeFileSync(d + "/README.md", "hello\n".repeat(1000));
    return tarDirectory(d, ["README.md"]);
  }
  async function fakeAct() {
    const d = mkdtempSync(join(dir, "a-"));
    writeFileSync(d + "/act", "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const bytes = await tarDirectory(d, ["act"]);
    return { bytes, sha256: sha256Hex(bytes) };
  }

  test("uploaded once for N jobs; each job downloads by presigned URL; the server sends 0 tarball bytes", async () => {
    const s3 = startFakeS3();
    try {
      const tar = await tarball();
      let fetched = 0;
      const inner: RepoSource["checkout"] = async () => {
        fetched++;
        return { tarball: tar, treeSha: "ab12", readFile: () => undefined, dispose: () => {} };
      };
      const wrapped = withBlobCheckout(inner, mkBucket(s3));
      const run = { id: "run1", sha: "cd34", local: false } as never;
      const co = (await wrapped(run, { owner: "o", repo: "r" })) as Checkout;
      expect(fetched).toBe(1);
      expect(s3.log.filter((l) => l.method === "PUT")).toHaveLength(1);
      expect([...s3.objects.keys()][0]).toMatch(
        /^checkout\/run1\/ab12-[0-9a-f]{16}-[0-9a-f]{12}\.tar\.gz$/,
      );

      let tarballBytesFromServer = 0;
      const act = await fakeAct();
      const N = 3;
      for (let i = 0; i < N; i++) {
        const p = world.provider();
        const { id } = await p.create({
          name: "act",
          labels: { t: "act" },
          ttlSeconds: 300,
          network: { egress: "open" },
        });
        const plan = planJob(WF, "hello", {
          workflowPath: ".github/workflows/ci.yml",
          readFile: () => undefined,
          root: `${world.sandboxDir(id)}/tt`,
        });
        const put = p.files.put.bind(p.files);
        p.files.put = (sid, path, bytes) => {
          if (
            path === plan.layout.repoTarball ||
            path.startsWith(`${plan.layout.repoTarball}.part`)
          )
            tarballBytesFromServer += bytes.length;
          return put(sid, path, bytes);
        };
        const files: { path: string; text: string }[] = [];
        const put2 = p.files.put.bind(p.files);
        p.files.put = (sid, path, bytes) => {
          files.push({ path, text: new TextDecoder().decode(bytes.subarray(0, 4096)) });
          return put2(sid, path, bytes);
        };
        const argvs: string[] = [];
        const start = p.exec.start.bind(p.exec);
        const envs: string[] = [];
        p.exec.start = (sid, o) => {
          // ExecOptions has no env field by design; serialise every option so an env would show.
          envs.push(JSON.stringify(o));
          argvs.push(o.argv.join(" "));
          return start(sid, o);
        };
        const events: RunEvent[] = [];
        const result = await drain(
          runJob(p, id, plan, { repoTarball: co.remote!(), act }, { pollMs: 50 }),
          (e) => void events.push(e),
        );
        expect(result.state).not.toBe("infra_error");
        // The credential never reaches the sandbox (argv, files); neither does the URL in an argv.
        const all = JSON.stringify([argvs, files, envs]);
        expect(all).not.toContain(FAKE_CREDS.secretAccessKey);
        expect(envs.length).toBeGreaterThan(0);
        expect(argvs.join("\n")).not.toContain("X-Amz-Signature");
        const logs = events
          .filter((e) => e.kind === "log")
          .map((e) => new TextDecoder().decode(e.bytes))
          .join("");
        expect(logs).not.toContain(FAKE_CREDS.secretAccessKey);
      }
      expect(tarballBytesFromServer).toBe(0);
      expect(s3.log.filter((l) => l.method === "GET")).toHaveLength(N);
      expect(s3.stats.getBytes).toBe(N * tar.length);
      // Disposing the checkout deletes the object.
      co.dispose?.();
      await Bun.sleep(50);
      expect(s3.objects.size).toBe(0);
    } finally {
      s3.stop();
    }
  }, 60_000);

  test("a failed download falls back to the server sending the bytes", async () => {
    const s3 = startFakeS3();
    try {
      const tar = await tarball();
      const p = world.provider();
      const { id } = await p.create({
        name: "act",
        labels: { t: "act" },
        ttlSeconds: 300,
        network: { egress: "open" },
      });
      const plan = planJob(WF, "hello", {
        workflowPath: ".github/workflows/ci.yml",
        readFile: () => undefined,
        root: `${world.sandboxDir(id)}/tt`,
      });
      const bucket = mkBucket(s3);
      const url = new URL(bucket.presignGet("checkout/none")); // no such object: 404
      const result = await drain(
        runJob(
          p,
          id,
          plan,
          {
            repoTarball: {
              url: url.href,
              sha256: sha256Hex(tar),
              bytes: tar.length,
              fallback: tar,
            },
            act: await fakeAct(),
          },
          { pollMs: 50 },
        ),
        () => {},
      );
      expect(result.state).not.toBe("infra_error");
    } finally {
      s3.stop();
    }
  }, 60_000);

  test("a stalled or killed fetch step falls back to the server; the URL is minted just before it", async () => {
    const s3 = startFakeS3();
    try {
      const tar = await tarball();
      const p = world.provider();
      const { id } = await p.create({
        name: "act",
        labels: { t: "act" },
        ttlSeconds: 300,
        network: { egress: "open" },
      });
      const plan = planJob(WF, "hello", {
        workflowPath: ".github/workflows/ci.yml",
        readFile: () => undefined,
        root: `${world.sandboxDir(id)}/tt`,
      });
      // The provider kills the fetch step (what a stalled bucket ends in once the exec deadline hits).
      const start = p.exec.start.bind(p.exec);
      const status = p.exec.status.bind(p.exec);
      const fetchExecs = new Set<string>();
      p.exec.start = async (sid, o) => {
        const r = await start(sid, o);
        if (o.argv.join(" ").includes("--speed-limit")) fetchExecs.add(r.execId);
        return r;
      };
      p.exec.status = async (sid, eid) =>
        fetchExecs.has(eid) ? ({ state: "killed", exitCode: null } as never) : status(sid, eid);
      const bucket = mkBucket(s3);
      const order: string[] = [];
      const put = p.files.put.bind(p.files);
      p.files.put = (sid, path, bytes) => {
        order.push(`put ${path.split("/").pop()}`);
        return put(sid, path, bytes);
      };
      const reasons: string[] = [];
      const result = await drain(
        runJob(
          p,
          id,
          plan,
          {
            repoTarball: {
              url: () => (order.push("mint"), bucket.presignGet("checkout/none")),
              sha256: sha256Hex(tar),
              bytes: tar.length,
              fallback: tar,
              onFallback: (w) => void reasons.push(w),
            },
            act: await fakeAct(),
          },
          { pollMs: 50 },
        ),
        () => {},
      );
      expect(result.state).not.toBe("infra_error");
      expect(reasons).toHaveLength(1);
      // Minted after the act tarball was delivered, right before the curl config was written.
      expect(order.indexOf("mint")).toBeGreaterThan(order.indexOf("put act.tgz"));
      expect(order.filter((x) => x === "mint")).toHaveLength(1);
    } finally {
      s3.stop();
    }
  }, 60_000);

  test("each upload has its own object: a dispose never deletes another entry's object", async () => {
    const s3 = startFakeS3();
    try {
      const tar = await tarball();
      const inner: RepoSource["checkout"] = async () => ({
        tarball: tar,
        treeSha: "ab12",
        readFile: () => undefined,
        dispose: () => {},
      });
      const w = withBlobCheckout(inner, mkBucket(s3));
      const run = { id: "run1", sha: "cd34", local: false } as never;
      const a = (await w(run, { owner: "o", repo: "r" })) as Checkout;
      const b = (await w(run, { owner: "o", repo: "r" })) as Checkout;
      expect(s3.objects.size).toBe(2);
      a.dispose?.();
      await Bun.sleep(50);
      expect(s3.objects.size).toBe(1);
      const res = await tfetch((b.remote!().url as () => string)());
      expect(res.status).toBe(200);
    } finally {
      s3.stop();
    }
  }, 60_000);

  test("an upload failure leaves the checkout as it was (bytes from the server)", async () => {
    const s3 = startFakeS3();
    s3.stop();
    const tar = await tarball();
    const inner: RepoSource["checkout"] = async () => ({
      tarball: tar,
      readFile: () => undefined,
    });
    const co = await withBlobCheckout(inner, mkBucket(s3))(
      { id: "r", sha: "ab", local: false } as never,
      { owner: "o", repo: "r" },
    );
    expect(co.remote).toBeUndefined();
  });
});

describe("credential redaction", () => {
  test("the runner registers the bucket credential and a presigned URL; the log redactor masks them", async () => {
    const { SecretRegistry, redactString } = await import("@turntable/redact");
    const { registerBlobSecrets } = await import("../src/scheduler/act-runner");
    const reg = new SecretRegistry();
    const url = `https://b.example/bkt/k?X-Amz-Signature=${"c".repeat(64)}`;
    registerBlobSecrets(
      reg,
      { url, sha256: "x", bytes: 1 },
      {
        TURNTABLE_BLOB_S3_ACCESS_KEY_ID: FAKE_CREDS.accessKeyId,
        TURNTABLE_BLOB_S3_SECRET_ACCESS_KEY: FAKE_CREDS.secretAccessKey,
      },
    );
    const out = redactString(
      `a ${FAKE_CREDS.secretAccessKey} b ${FAKE_CREDS.accessKeyId} c ${url} d ${"c".repeat(64)}`,
      reg,
    );
    for (const v of [FAKE_CREDS.secretAccessKey, FAKE_CREDS.accessKeyId, url, "c".repeat(64)])
      expect(out).not.toContain(v);
  });
});
