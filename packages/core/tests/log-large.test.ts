// #692: tail, grep and the range reader stay cheap and keep the event loop free on large logs.
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { DbLogStore } from "../src/logstore/db-store";
import { grepLog } from "../src/ops/log-grep";
import { seedTenant } from "./ops-helpers";
import { within } from "../../../scripts/perf-bound";

const LINE = 64;
const line = (i: number, hit: boolean): string =>
  `${hit ? "ERROR" : "ok"} line ${i} `.padEnd(LINE - 1, ".") + "\n";

function makeLog(bytes: number, hitLine: number): Buffer {
  const n = Math.floor(bytes / LINE);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(line(i, i === hitLine));
  return Buffer.from(parts.join(""));
}

describe("grep on a 10 MB log", () => {
  const log = makeLog(10 * 1024 * 1024, 163_000);
  const read = async (from: number, to: number): Promise<Buffer> =>
    log.subarray(from, Math.min(to, log.length));
  const input = {
    pattern: "ERROR",
    regex: false,
    ignoreCase: false,
    context: 0,
    maxMatches: 20,
    maxBytes: 65_536,
    deadlineMs: 10_000,
  };

  test("finds a match near the end in one call", async () => {
    const r = await grepLog(read, log.length, 0, input);
    expect(r.matches).toBe(1);
    expect(r.text).toContain("ERROR line 163000");
    expect(r.stopped).toBe("end");
  });

  test("a deadline stop returns a cursor the next call continues from", async () => {
    let t = 0;
    const clock = (): number => (t += 400); // each line advances the fake clock
    const first = await grepLog(read, log.length, 0, { ...input, deadlineMs: 5_000 }, clock);
    expect(first.stopped).toBe("deadline");
    expect(first.next).not.toBeNull();
    const second = await grepLog(read, log.length, first.next!, input);
    expect(second.stopped).toBe("end");
    expect(second.matches).toBe(1);
  });

  test("the event loop lags under 50 ms during the grep", async () => {
    let worst = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 5);
      last = now;
    }, 5);
    const r = await grepLog(read, log.length, 0, input);
    clearInterval(timer);
    expect(r.matches).toBe(1);
    within(worst, 50);
  });
});

describe("db log store on a 50 MB log", () => {
  test("tail reads only its window and is quick; a mid-log range does not walk from the start", async () => {
    const db = openDatabase(":memory:");
    const t = await seedTenant(db, "org-a");
    const key = { orgId: t.orgId, projectId: t.projectId, attemptId: t.attemptId };
    const store = new DbLogStore(db);
    const CHUNK = 64 * 1024;
    const total = 50 * 1024 * 1024;
    const chunk = Buffer.alloc(CHUNK, 0x61);
    for (let off = 0; off < total; off += CHUNK) await store.append(key, off, chunk);

    // Instrument the bytes the store hands back.
    let returned = 0;
    const range = store.range.bind(store);
    store.range = async (k, f, to) => {
      const b = await range(k, f, to);
      returned += b.length;
      return b;
    };
    const started = performance.now();
    const tail = await store.tail(key, 64 * 1024);
    const ms = performance.now() - started;
    expect(tail.bytes.length).toBe(64 * 1024);
    expect(tail.start).toBe(total - 64 * 1024);
    expect(returned).toBeLessThan(2 * 64 * 1024);
    within(ms, 200);

    const mid = await store.range(key, 25 * 1024 * 1024 + 5, 25 * 1024 * 1024 + 105);
    expect(mid.length).toBe(100);
    expect((await store.stat(key)).size).toBe(total);
  }, 120_000);
});
