import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRootBootEntries } from "../src/doctor/checks";
import type { DoctorInputs } from "../src/doctor/types";
import {
  chownData,
  refusedDataEntries,
  RootRefused,
  SERVER_DATA_ENTRIES,
  SERVER_FLAT_DIRS,
  SERVER_TOP_ONLY_DIRS,
} from "../src/privileges";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

test("every join(dataDir, <name>) in src is on SERVER_DATA_ENTRIES", () => {
  const re = /join\(\s*[\w.]*[dD]ataDir\s*,\s*"([^"]+)"/g;
  const seen = new Set<string>();
  for (const f of sources(join(import.meta.dir, "..", "src"))) {
    for (const m of readFileSync(f, "utf8")
      .replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")
      .matchAll(re))
      seen.add(m[1]!);
  }
  expect(seen.size).toBeGreaterThan(5);
  for (const name of seen) expect(SERVER_DATA_ENTRIES as readonly string[]).toContain(name);
});

test("the six server-created directories are each handled, not refused", () => {
  for (const n of ["tmp", "cache", "status", "log-spool", "logs", "keys"]) {
    expect(SERVER_TOP_ONLY_DIRS.has(n) || SERVER_FLAT_DIRS.has(n)).toBe(true);
  }
});

test("chownData owns them private, without walking cache or logs, and still refuses strangers", () => {
  const d = mkdtempSync(join(tmpdir(), "tt-entries-"));
  try {
    for (const n of ["tmp", "cache", "status", "log-spool", "logs", "keys"]) {
      mkdirSync(join(d, n), { mode: 0o755 });
    }
    writeFileSync(join(d, "status", "record.json"), "{}", { mode: 0o644 });
    writeFileSync(join(d, "keys", "a.pem"), "k", { mode: 0o644 });
    mkdirSync(join(d, "cache", "deep"));
    writeFileSync(join(d, "cache", "deep", "f"), "x", { mode: 0o644 });
    const owned: string[] = [];
    for (const shared of [false, true]) {
      owned.length = 0;
      chownData(d, 0, 0, {}, (fd) => void owned.push(String(fd)), {
        shared,
      });
    }
    const mode = (p: string): number => statSync(join(d, p)).mode & 0o777;
    for (const n of ["tmp", "cache", "status", "log-spool", "logs", "keys"])
      expect(mode(n)).toBe(0o700);
    expect(mode("status/record.json")).toBe(0o600);
    expect(mode("keys/a.pem")).toBe(0o600);
    expect(mode("cache/deep")).toBe(0o755); // contents of a top-only dir are not touched
    writeFileSync(join(d, "surprise.txt"), "x");
    expect(() => chownData(d, 0, 0, {}, () => {})).toThrow(RootRefused);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("refusedDataEntries names what a root start would refuse", () => {
  const names = ["turntable.db", "tmp", "cache", "keys", "backups", "stray", "artifacts", "db"];
  expect(refusedDataEntries(names, "/d", {}, true)).toEqual(["stray"]);
  expect(refusedDataEntries(names, "/d", {}, false)).toEqual(["stray", "artifacts", "db"]);
});

test("doctor reports the entries a root start would refuse", () => {
  const at = (names: string[]) =>
    checkRootBootEntries({
      dataDir: "/d",
      env: {},
      fs: { list: () => names },
    } as unknown as DoctorInputs);
  expect(at(["tmp", "cache", "status", "turntable.db"]).status).toBe("pass");
  const r = at(["tmp", "surprise.txt"]);
  expect(r.status).toBe("warn");
  expect(r.summary ?? JSON.stringify(r)).toContain("surprise.txt");
});
