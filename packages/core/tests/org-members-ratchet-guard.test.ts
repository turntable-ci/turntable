import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Guard for the solo-to-strict approval ratchet (#701). Every write that can add or change an
 * org member must call `ratchetApprovalDefault` in the same top-level function (and so the same
 * transaction). Otherwise an org could gain a second owner or admin with no strict marker and
 * fall back to solo self-approval when one leaves.
 */

const SRC = join(import.meta.dir, "..", "src");

/** `file::function` entries that write org_members without the ratchet, each with a reason. */
const ALLOWLIST: Record<string, string> = {};

const WRITE =
  /\.(insert|update)\(\s*(?:\w+\.)?orgMembers\b|\b(?:INSERT\s+INTO|UPDATE|INSERT\s+OR\s+\w+\s+INTO)\s+"?org_members\b/i;
const TOP_LEVEL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|class)\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".generated.ts")) out.push(p);
  }
  return out;
}

/** Returns `name` of each top-level chunk that writes org_members without calling the ratchet. */
export function findUnguardedWrites(source: string): string[] {
  const lines = source.split("\n");
  const starts: number[] = [];
  lines.forEach((l, i) => {
    if (TOP_LEVEL.test(l)) starts.push(i);
  });
  const bad: string[] = [];
  const chunks = starts.length > 0 ? starts : [0];
  chunks.forEach((start, k) => {
    const end = chunks[k + 1] ?? lines.length;
    const body = lines.slice(start, end).join("\n");
    if (!WRITE.test(body) || body.includes("ratchetApprovalDefault(")) return;
    const m = /(?:function|const|let|class)\s+(\w+)/.exec(lines[start] ?? "");
    bad.push(m?.[1] ?? `line ${start + 1}`);
  });
  return bad;
}

describe("org_members writes call the approval ratchet", () => {
  test("every org_members insert or update is guarded or allowlisted", () => {
    const failures: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file);
      for (const fn of findUnguardedWrites(readFileSync(file, "utf8"))) {
        if (!ALLOWLIST[`${rel}::${fn}`]) failures.push(`${rel}::${fn}`);
      }
    }
    expect(failures).toEqual([]);
  });

  test("positive control: an unguarded insert is flagged", () => {
    const fixture = [
      "export async function sneakyAdd(db: Db) {",
      "  await db.insert(s.orgMembers).values({ orgId: 'o', userId: 'u', role: 'admin' });",
      "}",
    ].join("\n");
    expect(findUnguardedWrites(fixture)).toEqual(["sneakyAdd"]);
    const raw = "export function rawAdd() { return `INSERT INTO org_members (a) VALUES (1)`; }";
    expect(findUnguardedWrites(raw)).toEqual(["rawAdd"]);
    const upd = "export function promote(db: Db) {\n  return db.update(s.orgMembers).set({});\n}";
    expect(findUnguardedWrites(upd)).toEqual(["promote"]);
  });

  test("a guarded write passes, and the real writers are seen", () => {
    const ok = [
      "export async function add(db: Db) {",
      "  await db.insert(s.orgMembers).values({});",
      "  await ratchetApprovalDefault(db, 'o');",
      "}",
    ].join("\n");
    expect(findUnguardedWrites(ok)).toEqual([]);
    const seen = walk(SRC).filter((f) => WRITE.test(readFileSync(f, "utf8")));
    expect(seen.length).toBeGreaterThanOrEqual(2);
  });
});
