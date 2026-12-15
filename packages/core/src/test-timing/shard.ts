// The split (#1039): which test files run in shard `index` of `total`. Pure and deterministic.
//
// Files with a recorded median are placed longest first onto the shard with the least load (LPT).
// Files with no timing are hash-partitioned by (sha, total, file), and each counts as the median
// of the known medians on its shard, so the known files balance around them. With no timings at
// all, every file is hash-partitioned. Ties break by shard index, then file name.
import { createHash } from "node:crypto";

export type ShardPlan = {
  /** One sorted file list per shard. */
  shards: string[][];
  /** Files placed by a timing. */
  timed: number;
  /** Files placed by hash. */
  hashed: number;
  /** Estimated milliseconds per shard (timings plus the estimate for hashed files). */
  loadMs: number[];
};

export function hashShard(sha: string, total: number, file: string): number {
  const d = createHash("sha256").update(`${sha}\0${total}\0${file}`).digest();
  return d.readUInt32BE(0) % total;
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

export { median };

export function planShards(
  files: readonly string[],
  medians: ReadonlyMap<string, number>,
  sha: string,
  total: number,
): ShardPlan {
  const unique = [...new Set(files)].sort();
  const load = new Array<number>(total).fill(0);
  const shards: string[][] = Array.from({ length: total }, () => []);
  const known = unique.filter((f) => medians.has(f));
  const unknown = unique.filter((f) => !medians.has(f));
  const estimate = known.length > 0 ? median(known.map((f) => medians.get(f)!)) : 0;
  for (const f of unknown) {
    const s = hashShard(sha, total, f);
    shards[s]!.push(f);
    load[s]! += estimate;
  }
  const order = [...known].sort((a, b) => medians.get(b)! - medians.get(a)! || (a < b ? -1 : 1));
  for (const f of order) {
    let best = 0;
    for (let s = 1; s < total; s++) if (load[s]! < load[best]!) best = s;
    shards[best]!.push(f);
    load[best]! += medians.get(f)!;
  }
  for (const s of shards) s.sort();
  return { shards, timed: known.length, hashed: unknown.length, loadMs: load };
}
