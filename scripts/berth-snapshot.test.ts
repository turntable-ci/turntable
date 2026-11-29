import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BERTH_IDS, BERTH_SHA, sorted } from "./berth-snapshot";

const root = join(import.meta.dir, "..");
const catalog = JSON.parse(
  readFileSync(join(root, "packages/core/src/berth-catalog.json"), "utf8"),
);

test("sorted orders keys at every depth and drops undefined", () => {
  const out = JSON.stringify(sorted({ b: 1, a: { d: undefined, c: [{ z: 1, y: 2 }] } }));
  expect(out).toBe('{"a":{"c":[{"y":2,"z":1}]},"b":1}');
});

test("the committed snapshot is at the pinned full sha and holds only the listed providers", () => {
  expect(BERTH_SHA).toMatch(/^[0-9a-f]{40}$/);
  expect(catalog.berthSha).toBe(BERTH_SHA);
  expect(Object.keys(catalog.providers)).toEqual([...BERTH_IDS]);
  expect(JSON.stringify(catalog)).not.toMatch(/\d{4}-\d\d-\d\dT/);
});

test("every logo the snapshot names exists, and the generated index imports it", () => {
  const index = readFileSync(
    join(root, "packages/ui/src/features/instance/berth-logos.generated.ts"),
    "utf8",
  );
  for (const p of Object.values<{ id: string; logo: Record<string, string> }>(catalog.providers))
    for (const [mode, file] of Object.entries(p.logo)) {
      expect(file.startsWith(`${p.id}-${mode}.`)).toBe(true);
      expect(existsSync(join(root, "packages/ui/assets/berth", file))).toBe(true);
      expect(index).toContain(`assets/berth/${file}`);
    }
});

test("auth methods carry no value, only names and flags", () => {
  for (const p of Object.values<{ auth: { fields: Record<string, unknown>[] }[] }>(
    catalog.providers,
  ))
    for (const f of p.auth.flatMap((m) => m.fields))
      expect(
        Object.keys(f).every((k) =>
          ["default", "description", "env", "example", "name", "required", "secret"].includes(k),
        ),
      ).toBe(true);
});
