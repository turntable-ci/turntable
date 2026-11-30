// The checkout tarball lives on disk: scanned as a stream, uploaded as a stream, the same bytes
// (hash recorded at scan, checked at upload), and server memory does not grow with its size.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  putChunked,
  readTarballFile,
  streamTarballFile,
  tarGzDirectoryToFile,
  type TarballFile,
} from "@turntable/act-runner";
import type { Provider } from "@turntable/provider-sdk";
import { tarballFileReader } from "../src/run/tarball-reader";
import { checkCheckoutTmp } from "../src/doctor/checks";
import { sweepOldCheckouts } from "../src/run/checkout-child";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tt-stream-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A repository of `mib` MiB of incompressible data, as a tarball file. */
async function makeTarball(mib: number): Promise<TarballFile> {
  const tree = join(root, "tree");
  mkdirSync(tree);
  writeFileSync(join(tree, "ci.yml"), "name: x\n");
  const big = join(tree, "blob.bin");
  writeFileSync(big, "");
  for (let i = 0; i < mib; i++) appendFileSync(big, randomBytes(1024 * 1024));
  const out = join(root, "repo.tgz");
  const w = await tarGzDirectoryToFile(tree, out, { maxBytes: 4 * 1024 ** 3 });
  const r = await tarballFileReader(out, { maxUnpackedBytes: 8 * 1024 ** 3 });
  expect(r.bytes).toBe(w.bytes);
  return { path: out, bytes: r.bytes, sha256: r.sha256 };
}

function fakeProvider(cap: number | undefined, sink: (path: string, n: number) => void): Provider {
  const parts = new Map<string, Uint8Array>();
  let want = "";
  return {
    info: { files: { maxBytes: cap } },
    files: {
      put: async (_id: string, path: string, bytes: Uint8Array) => {
        sink(path, bytes.length);
        parts.set(path, bytes.length > 4096 ? new Uint8Array(0) : bytes);
      },
    },
    exec: {
      start: async (_id: string, s: { argv: string[] }) => {
        want = s.argv[s.argv.length - 1]!;
        return { execId: "e" };
      },
      status: async () => ({ state: "exited", exitCode: 0 }),
      logs: async () => ({ bytes: new Uint8Array(0), nextOffset: 0, eof: true }),
    },
    seenSha: () => want,
  } as unknown as Provider;
}

describe("checkout tarball on disk", () => {
  test("scan records the hash and length of the bytes it read", async () => {
    const t = await makeTarball(2);
    const whole = new Uint8Array(await Bun.file(t.path).arrayBuffer());
    expect(t.sha256).toBe(createHash("sha256").update(whole).digest("hex"));
    expect(Buffer.from(await readTarballFile(t)).equals(Buffer.from(whole))).toBe(true);
  });

  test("a file changed after the scan is refused at upload (same length too)", async () => {
    const t = await makeTarball(1);
    const f = Bun.file(t.path);
    const bytes = Buffer.from(await f.arrayBuffer());
    bytes[bytes.length - 20] = bytes[bytes.length - 20]! ^ 0xff;
    writeFileSync(t.path, bytes);
    await expect(readTarballFile(t)).rejects.toThrow(/changed after it was scanned/);
    await expect(streamTarballFile(t, 64 * 1024, async () => {})).rejects.toThrow(
      /changed after it was scanned/,
    );
    appendFileSync(t.path, "x");
    await expect(readTarballFile(t)).rejects.toThrow(/changed after it was scanned/);
  });

  test("putChunked streams parts of half the cap and assembles against the scan's hash", async () => {
    const t = await makeTarball(3);
    const seen: Array<[string, number]> = [];
    const p = fakeProvider(1024 * 1024, (path, n) => seen.push([path, n]));
    expect(await putChunked(p, "sb", "/w/repo.tgz", t, { max: 1, pollMs: 1 })).toBeUndefined();
    const sizes = seen.map(([, n]) => n);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(512 * 1024);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(t.bytes);
    expect((p as unknown as { seenSha(): string }).seenSha()).toBe(t.sha256);
  });

  test("RSS stays within a small constant of the baseline for a large tarball", async () => {
    const mib = Number(process.env.TT_STREAM_TEST_MIB ?? 384);
    const t = await makeTarball(mib);
    expect(t.bytes).toBeGreaterThan(mib * 1024 * 1024 * 0.9);
    Bun.gc(true);
    const base = process.memoryUsage().rss;
    let peak = base;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
    try {
      await tarballFileReader(t.path, { maxUnpackedBytes: 8 * 1024 ** 3 });
      const p = fakeProvider(undefined, () => {});
      expect(await putChunked(p, "sb", "/w/repo.tgz", t, { max: 1, pollMs: 1 })).toBeUndefined();
    } finally {
      clearInterval(timer);
    }
    const grew = (peak - base) / 1024 / 1024;
    console.log(
      `tarball ${(t.bytes / 1024 / 1024).toFixed(0)} MiB, RSS grew ${grew.toFixed(0)} MiB`,
    );
    expect(grew).toBeLessThan(120);
  }, 170_000);

  test("sweep clears leftovers and the doctor reports the tmp size", async () => {
    const data = join(root, "data");
    const tmp = join(data, "tmp");
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "tt-src-a.tgz"), "x".repeat(2048));
    // Pin the mtime well before now: the sweep keeps anything at or after its clock read, so a
    // file written in the same millisecond as the sweep would otherwise survive it.
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(tmp, "tt-src-a.tgz"), past, past);
    const i = {
      dataDir: data,
      fs: {
        stat: (p: string) => {
          try {
            const s = require("node:fs").statSync(p);
            return { isDirectory: s.isDirectory(), size: s.size };
          } catch {
            return undefined;
          }
        },
        list: (p: string) => require("node:fs").readdirSync(p) as string[],
      },
    } as never;
    expect(checkCheckoutTmp(i)).toMatchObject({ id: "checkout_tmp", status: "pass" });
    expect(checkCheckoutTmp(i).summary).toMatch(/1 entry/);
    expect(await sweepOldCheckouts(tmp, 0)).toBe(1);
  });
});
