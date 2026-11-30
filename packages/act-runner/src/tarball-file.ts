// A repository tarball held on disk, not in memory. The server plans from it with a streaming scan
// and delivers it with a streaming read, so its memory does not grow with the repository. The
// sha-256 is taken at the scan; delivery hashes what it reads and refuses if it differs, so the
// bytes planned are exactly the bytes delivered.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { constants } from "node:fs";

export interface TarballFile {
  readonly path: string;
  readonly bytes: number;
  /** Hex sha-256 recorded when the file was scanned. */
  readonly sha256: string;
}

export type RepoTarball = Uint8Array | TarballFile;

export function isTarballFile(t: RepoTarball): t is TarballFile {
  return !(t instanceof Uint8Array);
}

export function repoTarballBytes(t: RepoTarball): number {
  return isTarballFile(t) ? t.bytes : t.byteLength;
}

/**
 * Reads the file in `chunk`-sized pieces and hands each to `sink`; at the end the hash of the whole
 * must equal the recorded one, and the length too, else it throws. Never holds more than one chunk.
 */
export async function streamTarballFile(
  t: TarballFile,
  chunk: number,
  sink: (part: Uint8Array, index: number) => Promise<void>,
): Promise<void> {
  const fh = await open(t.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size !== t.bytes)
      throw new Error("the checkout's tarball changed after it was scanned");
    const hash = createHash("sha256");
    let off = 0;
    let index = 0;
    // One buffer for every part: `sink` has finished with a part when it resolves, so memory holds
    // one part however large the file, and the allocator and GC are not churned.
    const whole = Buffer.allocUnsafe(Math.min(chunk, t.bytes));
    while (off < t.bytes) {
      const buf = whole.subarray(0, Math.min(chunk, t.bytes - off));
      let got = 0;
      while (got < buf.length) {
        const { bytesRead } = await fh.read(buf, got, buf.length - got, off + got);
        if (bytesRead === 0) throw new Error("the checkout's tarball was cut short");
        got += bytesRead;
      }
      hash.update(buf);
      off += buf.length;
      await sink(buf, index++);
    }
    if (hash.digest("hex") !== t.sha256)
      throw new Error("the checkout's tarball changed after it was scanned");
  } finally {
    await fh.close();
  }
}

/** Reads a whole tarball file into memory after checking it against the recorded hash. */
export async function readTarballFile(t: TarballFile): Promise<Uint8Array> {
  const out = Buffer.allocUnsafe(t.bytes);
  let at = 0;
  await streamTarballFile(t, 8 * 1024 * 1024, async (p) => {
    out.set(p, at);
    at += p.length;
  });
  return out;
}

/** The tarball's bytes in memory: as given, or read from the file (tests and small tools). */
export async function repoTarballContents(t: RepoTarball): Promise<Uint8Array> {
  return isTarballFile(t) ? readTarballFile(t) : t;
}
