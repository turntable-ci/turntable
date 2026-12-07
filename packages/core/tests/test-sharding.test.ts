// Test timings and sharding (#1039): the bounded JUnit reader, the split (LPT with a hash
// fallback), the ops (roles, tenant isolation, retention, a stable plan per sha) and the CLI.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db } from "../src/db";
import { TIMING_BATCHES } from "../src/db/repos";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import { createRestApi } from "../src/ops/rest";
import { handleRequest } from "../src/server";
import { expandGlobs, shardCommand } from "../src/test-timing/cli";
import { JUNIT_MAX_BYTES, JunitError, parseJunit } from "../src/test-timing/junit";
import { hashShard, planShards } from "../src/test-timing/shard";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const suite = (file: string, cases: [string, number][]): string =>
  `<testsuite name="${file}" file="${file}" tests="${cases.length}">${cases
    .map(([n, t]) => `<testcase name="${n}" classname="x" time="${t}"/>`)
    .join("")}</testsuite>`;
const junit = (...suites: string[]): string =>
  `<?xml version="1.0"?><testsuites>${suites.join("")}</testsuites>`;
const SHA = "a1b2c3d4e5f6".repeat(3) + "a1b2";

describe("parseJunit", () => {
  test("sums case times per file, in milliseconds, from bun's shape", () => {
    const r = parseJunit(
      junit(
        suite("tests/a.test.ts", [
          ["one", 0.25],
          ["two", 0.5],
        ]),
        `<testsuite name="tests/b.test.ts" file="tests/b.test.ts"><testsuite name="describe block"><testcase name="x" time="1.5"/></testsuite></testsuite>`,
      ),
    );
    expect(r.files).toEqual([
      { file: "tests/a.test.ts", durationMs: 750 },
      { file: "tests/b.test.ts", durationMs: 1500 },
    ]);
    expect(r.tests).toBe(3);
  });

  test("attributes by testcase file, then classname; counts the rest as unattributed", () => {
    const r = parseJunit(
      `<testsuites><testsuite name="suite one"><testcase file="./src\\c.spec.js" time="1"/><testcase classname="pkg/d.test.ts" time="2"/><testcase classname="com.acme.Thing" time="3"/></testsuite></testsuites>`,
    );
    expect(r.files.map((f) => f.file).sort()).toEqual(["pkg/d.test.ts", "src/c.spec.js"]);
    expect(r.unattributed).toBe(1);
  });

  test("never expands an entity: a billion-laughs DOCTYPE costs nothing and stays literal", () => {
    let lol = `<!DOCTYPE z [<!ENTITY a "ha">`;
    for (let i = 0; i < 9; i++) lol += `<!ENTITY e${i} "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">`;
    lol += `]><testsuites><testsuite file="&e8;.ts"><testcase time="1"/></testsuite></testsuites>`;
    const r = parseJunit(lol);
    expect(r.files[0]!.file).toBe("&e8;.ts");
    const ext = parseJunit(
      `<!DOCTYPE z [<!ENTITY x SYSTEM "file:///etc/passwd">]><testsuite file="a.ts"><testcase name="&x;" time="1"/></testsuite>`,
    );
    expect(ext.files).toEqual([{ file: "a.ts", durationMs: 1000 }]);
  });

  test("refuses oversized, malformed, deep and path-escaping input", () => {
    expect(() => parseJunit("x".repeat(JUNIT_MAX_BYTES + 1))).toThrow(JunitError);
    expect(() => parseJunit("<a><b></a>")).toThrow(JunitError);
    expect(() => parseJunit("<a")).toThrow(JunitError);
    expect(() => parseJunit("no markup")).toThrow(JunitError);
    expect(() => parseJunit("<a>".repeat(100) + "</a>".repeat(100))).toThrow(JunitError);
    const r = parseJunit(`<testsuite file="../../etc/x.ts"><testcase time="1"/></testsuite>`);
    expect(r.files).toEqual([]);
    expect(r.unattributed).toBe(1);
  });

  test("a negative, NaN or huge time is clamped", () => {
    const r = parseJunit(
      `<testsuite file="a.ts"><testcase time="-5"/><testcase time="NaN"/><testcase time="1e99"/></testsuite>`,
    );
    expect(r.files[0]!.durationMs).toBe(86_400_000);
  });
});

describe("planShards", () => {
  const files = Array.from({ length: 40 }, (_, i) => `t/f${i}.test.ts`);

  test("no timings: a pure hash split, the same for the same (sha, total)", () => {
    const a = planShards(files, new Map(), SHA, 4);
    const b = planShards([...files].reverse(), new Map(), SHA, 4);
    expect(a.shards).toEqual(b.shards);
    expect(a.hashed).toBe(40);
    expect(a.timed).toBe(0);
    expect(a.shards.flat().sort()).toEqual([...files].sort());
    for (const [i, s] of a.shards.entries())
      for (const f of s) expect(hashShard(SHA, 4, f)).toBe(i);
    expect(planShards(files, new Map(), "f".repeat(40), 4).shards).not.toEqual(a.shards);
  });

  test("LPT balances uneven files better than the slowest file alone", () => {
    const m = new Map<string, number>();
    [90, 80, 70, 60, 50, 40, 30, 20, 10].forEach((ms, i) => m.set(`f${i}.ts`, ms));
    const p = planShards([...m.keys()], m, SHA, 3);
    expect(p.timed).toBe(9);
    expect(p.loadMs).toEqual([160, 150, 140]);
    // The ideal is 150 each; naive round-robin would give 90+60+30 = 180 on one shard.
    expect(Math.max(...p.loadMs)).toBeLessThan(180);
  });

  test("untimed files are hashed and counted at the typical median", () => {
    const m = new Map([["a.ts", 100]]);
    const p = planShards(["a.ts", "new1.ts", "new2.ts"], m, SHA, 2);
    expect(p.timed).toBe(1);
    expect(p.hashed).toBe(2);
    expect(p.shards.flat().sort()).toEqual(["a.ts", "new1.ts", "new2.ts"]);
    expect(p.loadMs.reduce((x, y) => x + y, 0)).toBe(300);
  });

  test("one shard gets everything", () => {
    expect(planShards(files, new Map(), SHA, 1).shards[0]).toEqual([...files].sort());
  });
});

let db: Db;
let a: Tenant;
let b: Tenant;
let env: DispatchEnv;
let op: string;
let reader: string;
let bOp: string;
let clock = 1_800_000_000_000;

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  clock = 1_800_000_000_000;
  env = { registry, db, allowInstance: true, now: () => (clock += 1000) };
  op = (await mintToken(db, a.scope, "operator")).secret;
  reader = (await mintToken(db, a.scope, "reader")).secret;
  bOp = (await mintToken(db, b.scope, "operator")).secret;
});

const call = (token: string, name: string, input: Record<string, unknown>) =>
  dispatch(env, { kind: "bearer", token }, name, input);
const W = ".github/workflows/ci.yml";
const upload = (token: string, xml: string, job = "test") =>
  call(token, "upload_test_timings", { workflow: W, job, junit_xml: xml });
const shard = (token: string, files: string[], index: number, total: number, sha = SHA) =>
  call(token, "shard_test_files", { workflow: W, job: "test", sha, index, total, files });
type Shard = { files: string[]; plan_reused: boolean; timed_files: number; hashed_files: number };
const shardOut = async (files: string[], index: number, total: number, sha = SHA) => {
  const r = await shard(op, files, index, total, sha);
  if (!r.ok) throw new Error(r.error.message);
  return r.output as Shard;
};

describe("ops", () => {
  const FILES = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts"];

  test("with no timings the first run is a hash partition covering every file once", async () => {
    const parts = [await shardOut(FILES, 0, 2), await shardOut(FILES, 1, 2)];
    expect(parts.flatMap((p) => p.files).sort()).toEqual(FILES);
    expect(parts.every((p) => p.timed_files === 0 && p.hashed_files === 4)).toBe(true);
  });

  test("uploaded timings drive an LPT split, and a rerun of the sha keeps its split", async () => {
    const up = await upload(
      op,
      junit(
        suite("tests/a.test.ts", [["x", 9]]),
        suite("tests/b.test.ts", [["x", 5]]),
        suite("tests/c.test.ts", [["x", 4]]),
        suite("tests/d.test.ts", [["x", 4]]),
      ),
    );
    expect(up.ok && (up.output as { files: number }).files).toBe(4);
    const first = await shardOut(FILES, 0, 2);
    const other = await shardOut(FILES, 1, 2);
    expect(first.plan_reused).toBe(false);
    expect(first.files).toEqual(["tests/a.test.ts", "tests/d.test.ts"]);
    expect(other.files).toEqual(["tests/b.test.ts", "tests/c.test.ts"]);
    expect(other.plan_reused).toBe(true);
    // New timings arrive; the same commit still gets the same split.
    await upload(
      op,
      junit(
        suite("tests/a.test.ts", [["x", 1]]),
        suite("tests/b.test.ts", [["x", 50]]),
        suite("tests/c.test.ts", [["x", 1]]),
        suite("tests/d.test.ts", [["x", 1]]),
      ),
    );
    expect((await shardOut(FILES, 0, 2)).files).toEqual(first.files);
    // A different commit uses the new timings; a different file list remakes the plan.
    const next = await shardOut(FILES, 0, 2, "b".repeat(40));
    expect(next.plan_reused).toBe(false);
    const fewer = await shardOut(FILES.slice(0, 3), 0, 2);
    expect(fewer.plan_reused).toBe(false);
  });

  test("an absolute path in the report matches a relative file", async () => {
    await upload(op, junit(suite("/work/repo/tests/a.test.ts", [["x", 3]])));
    const r = await shardOut(["tests/a.test.ts", "tests/z.test.ts"], 0, 1);
    expect(r.timed_files).toBe(1);
    expect(r.hashed_files).toBe(1);
  });

  test("get_test_timings gives the median over the newest uploads, slowest first", async () => {
    for (const t of [1, 3, 100])
      await upload(
        op,
        junit(suite("tests/a.test.ts", [["x", t]]), suite("tests/b.ts", [["x", 2]])),
      );
    const r = await call(reader, "get_test_timings", { workflow: W, job: "test" });
    expect(r.ok && (r.output as { files: unknown[] }).files).toEqual([
      { file: "tests/a.test.ts", median_ms: 3000, samples: 3 },
      { file: "tests/b.ts", median_ms: 2000, samples: 3 },
    ]);
    const two = await call(reader, "get_test_timings", { workflow: W, job: "test", runs: 2 });
    expect(two.ok && (two.output as { files: { median_ms: number }[] }).files[0]!.median_ms).toBe(
      51_500,
    );
  });

  test("retention keeps only the newest uploads per workflow and job", async () => {
    for (let i = 0; i < TIMING_BATCHES + 5; i++)
      await upload(op, junit(suite("tests/a.test.ts", [["x", 1]])));
    const r = await call(reader, "get_test_timings", { workflow: W, job: "test", runs: 30 });
    expect(r.ok && (r.output as { files: { samples: number }[] }).files[0]!.samples).toBe(
      TIMING_BATCHES,
    );
    await upload(op, junit(suite("tests/a.test.ts", [["x", 1]])), "other");
    const kept = await call(reader, "get_test_timings", { workflow: W, job: "test", runs: 30 });
    expect(kept.ok && (kept.output as { files: { samples: number }[] }).files[0]!.samples).toBe(
      TIMING_BATCHES,
    );
  });

  test("a reader cannot upload or shard; bad input is refused", async () => {
    expect((await upload(reader, junit(suite("a.ts", [["x", 1]])))).ok).toBe(false);
    expect((await shard(reader, FILES, 0, 2)).ok).toBe(false);
    const bad = await upload(op, "<testsuites><testcase time='1'/></testsuites>");
    expect(!bad.ok && bad.error.code).toBe("invalid_input");
    const malformed = await upload(op, "<a><b></a>");
    expect(!malformed.ok && malformed.error.code).toBe("invalid_input");
    expect((await shard(op, FILES, 2, 2)).ok).toBe(false);
    expect((await shard(op, ["../x.ts"], 0, 1)).ok).toBe(false);
    expect((await shard(op, FILES, 0, 2, "not-hex")).ok).toBe(false);
  });

  test("timings and plans are per tenant", async () => {
    await upload(op, junit(suite("tests/a.test.ts", [["x", 9]])));
    const mine = await shardOut(FILES, 0, 1);
    expect(mine.timed_files).toBe(1);
    const theirs = await shard(bOp, FILES, 0, 1);
    expect(theirs.ok && (theirs.output as Shard).timed_files).toBe(0);
    const t = await call(bOp, "get_test_timings", { workflow: W, job: "test" });
    expect(t.ok && (t.output as { files: unknown[] }).files).toEqual([]);
  });

  test("the audit log never carries the report or the file list", async () => {
    const xml = junit(suite("tests/secret-name.test.ts", [["x", 1]]));
    await upload(op, xml);
    await shard(op, ["tests/secret-name.test.ts"], 0, 1);
    const { listAudit } = await import("../src/db");
    const rows = JSON.stringify(await listAudit(db, a.scope, { limit: 50 }));
    expect(rows).not.toContain("secret-name");
  });
});

describe("cli", () => {
  test("expandGlobs is relative, sorted and skips node_modules", () => {
    const d = mkdtempSync(join(tmpdir(), "shard-"));
    mkdirSync(join(d, "tests/sub"), { recursive: true });
    mkdirSync(join(d, "node_modules/p"), { recursive: true });
    for (const f of ["tests/b.test.ts", "tests/sub/a.test.ts", "node_modules/p/x.test.ts"])
      writeFileSync(join(d, f), "");
    expect(expandGlobs(["**/*.test.ts"], d)).toEqual(["tests/b.test.ts", "tests/sub/a.test.ts"]);
  });

  test("shard prints this shard's files and sends the token as a header", async () => {
    const d = mkdtempSync(join(tmpdir(), "shard-"));
    mkdirSync(join(d, "t"));
    writeFileSync(join(d, "t/a.test.ts"), "");
    const tokenFile = join(d, "token");
    writeFileSync(tokenFile, "tok-for-test", { mode: 0o600 });
    let seen: { url: string; auth: string; body: Record<string, unknown> } | undefined;
    const fetchStub = (async (url: URL, init: RequestInit) => {
      seen = {
        url: String(url),
        auth: (init.headers as Record<string, string>).authorization!,
        body: JSON.parse(String(init.body)),
      };
      return new Response(JSON.stringify({ files: ["t/a.test.ts"] }), { status: 200 });
    }) as unknown as Parameters<typeof shardCommand>[1];
    const lines: string[] = [];
    const log = console.log;
    console.log = (s: string) => lines.push(s);
    try {
      const code = await shardCommand(
        [
          "--index",
          "0",
          "--total",
          "2",
          "--glob",
          "t/*.test.ts",
          "--cwd",
          d,
          "--workflow",
          "w",
          "--job",
          "j",
          "--sha",
          SHA,
          "--url",
          "https://tt.example.com",
          "--org",
          "o",
          "--project",
          "p",
          "--token-file",
          tokenFile,
        ],
        fetchStub,
      );
      expect(code).toBe(0);
    } finally {
      console.log = log;
    }
    expect(lines).toEqual(["t/a.test.ts"]);
    expect(seen!.url).toBe("https://tt.example.com/api/v1/test-shards");
    expect(seen!.auth).toBe("Bearer tok-for-test");
    expect(seen!.body.files).toEqual(["t/a.test.ts"]);
    expect(await shardCommand(["--index", "5", "--total", "2"])).toBe(1);
  });
});

describe("rest body cap", () => {
  const post = (path: string, body: string) =>
    handleRequest(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${op}`, "content-type": "application/json" },
        body,
      }),
      createRestApi({ registry, db }),
    ) as Promise<Response>;

  test("a report over the 64 KiB default but within its own cap is accepted", async () => {
    const cases = Array.from(
      { length: 2500 },
      (_, i) => [`case number ${i}`, 0.01] as [string, number],
    );
    const xml = junit(suite("tests/big.test.ts", cases));
    expect(xml.length).toBeGreaterThan(64 * 1024);
    const res = await post(
      "/api/v1/test-timings",
      JSON.stringify({ workflow: W, job: "j", junit_xml: xml }),
    );
    expect(res.status).toBe(200);
  });

  test("a body over the op's cap is refused, and other ops keep the 64 KiB default", async () => {
    const huge = JSON.stringify({ workflow: W, job: "j", junit_xml: "x".repeat(2_100_000) });
    expect((await post("/api/v1/test-timings", huge)).status).toBe(413);
    const mid = JSON.stringify({
      workflow: W,
      job: "j",
      sha: SHA,
      index: 0,
      total: 1,
      files: ["a/".repeat(40_000)],
    });
    expect((await post("/api/v1/test-shards", mid)).status).toBe(413);
  });
});
