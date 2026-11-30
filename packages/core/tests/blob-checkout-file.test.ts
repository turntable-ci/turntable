// A file-backed checkout tarball goes to the bucket as an S3 multipart upload (#932): the scan's
// hash is checked across the parts, a mismatch aborts the upload and falls back to the server, and
// server memory does not grow with the tarball.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putChunked, type TarballFile } from "@turntable/act-runner";
import { createHttpClient } from "@turntable/net";
import type { Provider } from "@turntable/provider-sdk";
import { withBlobCheckout } from "../src/blob/checkout";
import { createBucket, PART_BYTES } from "../src/blob/s3";
import { gitRepoSource, type Checkout } from "../src/scheduler/act-runner";
import { FAKE_CREDS, startFakeS3 } from "./fake-s3";

const MIB = 1024 * 1024;
let dir: string;
beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "tt-blob-file-"))));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const mkBucket = (s3: ReturnType<typeof startFakeS3>, partBytes?: number) =>
  createBucket(
    { endpoint: s3.endpoint, bucket: s3.bucket, region: "auto", ...FAKE_CREDS },
    {
      fetch: createHttpClient({ allowHosts: [s3.host] }).fetch,
      ...(partBytes ? { partBytes } : {}),
    },
  );

/** A file of `mib` MiB of random data, as the scan would record it. */
async function makeFile(name: string, mib: number): Promise<TarballFile> {
  const path = join(dir, name);
  writeFileSync(path, "");
  const hash = createHash("sha256");
  const chunk = randomBytes(MIB);
  for (let i = 0; i < mib; i++) {
    chunk[0] = i & 0xff; // not one repeated block
    appendFileSync(path, chunk);
    hash.update(chunk);
  }
  return { path, bytes: mib * MIB, sha256: hash.digest("hex") };
}

function checkoutOf(tarball: TarballFile, onDispose: () => void): Checkout {
  return {
    tarball,
    treeSha: "c".repeat(40),
    readFile: () => undefined,
    dispose: () => {
      onDispose();
      rmSync(tarball.path, { force: true });
    },
  } as unknown as Checkout;
}
const run = { id: "run1", sha: "c".repeat(40), local: false } as never;
const bound = { owner: "o", repo: "r" } as never;

describe("file-backed checkout through the bucket", () => {
  test("multipart upload: sha in the key, bytes, parts, file kept until dispose", async () => {
    const s3 = startFakeS3();
    try {
      const file = await makeFile("a.tgz", 5);
      let disposed = 0;
      const w = withBlobCheckout(
        async () => checkoutOf(file, () => disposed++),
        mkBucket(s3, 2 * MIB),
      );
      const co = await w(run, bound, {} as never);
      const [key] = [...s3.objects.keys()];
      expect(key).toContain(`checkout/run1/${"c".repeat(40)}-${file.sha256.slice(0, 16)}-`);
      expect(s3.multipart.get(key!)).toEqual({ bytes: 5 * MIB, sha256: file.sha256, parts: 3 });
      expect(s3.uploads.size).toBe(0);
      const r = co.remote!();
      expect(r.bytes).toBe(5 * MIB);
      expect(r.sha256).toBe(file.sha256);
      expect(r.fallback).toBe(file);
      expect(new URL((r.url as () => string)()).pathname).toContain(key!);
      // alive while the checkout is held, gone at dispose (with the bucket object)
      expect(existsSync(file.path)).toBe(true);
      co.dispose!();
      expect(disposed).toBe(1);
      expect(existsSync(file.path)).toBe(false);
      await Bun.sleep(50);
      expect(s3.objects.size).toBe(0);
    } finally {
      s3.stop();
    }
  });

  test("a file changed after the scan aborts the upload and falls back to the server", async () => {
    const s3 = startFakeS3();
    try {
      const file = await makeFile("b.tgz", 3);
      const bytes = Buffer.from(await Bun.file(file.path).arrayBuffer());
      bytes[bytes.length - 5] = bytes[bytes.length - 5]! ^ 0xff;
      writeFileSync(file.path, bytes);
      const w = withBlobCheckout(async () => checkoutOf(file, () => {}), mkBucket(s3, 2 * MIB));
      const co = await w(run, bound, {} as never);
      expect(co.remote).toBeUndefined();
      expect(s3.aborted()).toBe(1);
      expect(s3.objects.size).toBe(0);
      expect(s3.uploads.size).toBe(0);
      expect(co.tarball).toBe(file);
    } finally {
      s3.stop();
    }
  });

  test("a failed part aborts the upload", async () => {
    const s3 = startFakeS3({ failPart: 2 });
    try {
      const file = await makeFile("c.tgz", 5);
      const co = await withBlobCheckout(
        async () => checkoutOf(file, () => {}),
        mkBucket(s3, 2 * MIB),
      )(run, bound, {} as never);
      expect(co.remote).toBeUndefined();
      expect(s3.aborted()).toBe(1);
      expect(s3.objects.size).toBe(0);
    } finally {
      s3.stop();
    }
  });

  test("the fallback delivers the file through putChunked", async () => {
    const s3 = startFakeS3();
    try {
      const file = await makeFile("d.tgz", 3);
      const co = await withBlobCheckout(
        async () => checkoutOf(file, () => {}),
        mkBucket(s3, 2 * MIB),
      )(run, bound, {} as never);
      const fallback = co.remote!().fallback!;
      const hash = createHash("sha256");
      let total = 0;
      const provider = {
        info: { files: { maxBytes: 2 * MIB } },
        files: {
          put: async (_id: string, path: string, bytes: Uint8Array) => {
            if (path.includes(".part")) {
              hash.update(bytes);
              total += bytes.length;
            }
          },
        },
        exec: {
          start: async () => ({ execId: "e" }),
          status: async () => ({ state: "exited", exitCode: 0 }),
          logs: async () => ({ bytes: new Uint8Array(0), nextOffset: 0, eof: true }),
        },
      } as unknown as Provider;
      expect(await putChunked(provider, "sb", "/w/repo.tgz", fallback, { max: 1, pollMs: 1 })).toBe(
        undefined,
      );
      expect(total).toBe(file.bytes);
      expect(hash.digest("hex")).toBe(file.sha256);
    } finally {
      s3.stop();
    }
  });

  test("a 512 MiB tarball uploads in 64 MiB parts and server RSS grows by under 120 MiB", async () => {
    // The bucket is its own process: the measured RSS is the uploader's.
    const child = Bun.spawn(["bun", join(import.meta.dir, "fake-s3-child.ts")], {
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const lines = (async function* () {
        let buf = "";
        for await (const c of child.stdout) {
          buf += new TextDecoder().decode(c);
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            yield JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
            buf = buf.slice(nl + 1);
          }
        }
      })();
      const hello = (await lines.next()).value as {
        endpoint: string;
        host: string;
        bucket: string;
      };
      const bucket = createBucket(
        { endpoint: hello.endpoint, bucket: hello.bucket, region: "auto", ...FAKE_CREDS },
        { fetch: createHttpClient({ allowHosts: [hello.host] }).fetch },
      );
      const file = await makeFile("big.tgz", 512);
      const w = withBlobCheckout(async () => checkoutOf(file, () => {}), bucket);
      Bun.gc(true);
      const base = process.memoryUsage().rss;
      let peak = base;
      const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
      let co: Checkout;
      try {
        co = await w(run, bound, {} as never);
      } finally {
        clearInterval(timer);
      }
      const grew = (peak - base) / MIB;
      console.log(`512 MiB checkout to the bucket, RSS grew ${grew.toFixed(0)} MiB`);
      expect(co.remote).toBeDefined();
      const done = (await lines.next()).value as Record<string, unknown>;
      expect(done).toMatchObject({
        bytes: 512 * MIB,
        sha256: file.sha256,
        parts: 512 / (PART_BYTES / MIB),
      });
      expect(grew).toBeLessThan(120);
      co.dispose!();
    } finally {
      child.kill();
    }
  }, 170_000);
});

describe("upgrade sweep of the system temporary directory", () => {
  test("a boot with tmpDir set removes tt-src-* older than 1 h from the system tmpdir, once", async () => {
    const sys = mkdtempSync(join(dir, "sys-"));
    const own = mkdtempSync(join(dir, "own-"));
    const old = join(sys, "tt-src-old");
    const oldFile = join(sys, "tt-src-old.tgz");
    const young = join(sys, "tt-src-young");
    const other = join(sys, "someone-else");
    for (const p of [old, young, other]) mkdirSync(p);
    writeFileSync(oldFile, "x");
    const ago = new Date(Date.now() - 2 * 3600_000);
    for (const p of [old, oldFile, other]) utimesSync(p, ago, ago);
    const prev = process.env.TMPDIR;
    process.env.TMPDIR = sys;
    try {
      const source = gitRepoSource({ tmpDir: join(own, "tmp") });
      // The first checkout waits for the sweeps; it then refuses a run with no binding.
      await expect(
        source.checkout({ id: "r", sha: null } as never, undefined, {} as never),
      ).rejects.toThrow();
    } finally {
      if (prev === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prev;
    }
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});
