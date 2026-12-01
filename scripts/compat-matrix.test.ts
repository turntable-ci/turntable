import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMatrix,
  BEGIN,
  currentStamp,
  END,
  missingEvidence,
  renderTable,
  ROWS,
  STAMP_RE,
  unprovenRows,
} from "./compat-matrix";

const root = join(import.meta.dir, "..");
const doc = readFileSync(join(root, "docs/compatibility.mdx"), "utf8");

describe("compat matrix", () => {
  test("every evidence file exists", () => {
    expect(missingEvidence(root)).toEqual([]);
  });
  test("a missing evidence file is reported", () => {
    expect(
      missingEvidence(root, [
        { area: "x", feature: "y", status: "supported", evidence: ["nope.ts"] },
      ]),
    ).toEqual(["nope.ts"]);
  });
  test("every row's evidence names the feature it backs", () => {
    expect(unprovenRows(root)).toEqual([]);
  });
  test("a cited test that never mentions the feature is reported", () => {
    const row = {
      area: "x",
      feature: "y",
      status: "supported" as const,
      evidence: ["scripts/compat-matrix.test.ts"],
    };
    expect(
      unprovenRows(root, [{ ...row, proof: "zzz-not-in-this-file".replace("-", "_") + "q" }]),
    ).toEqual(["y"]);
    expect(unprovenRows(root, [{ ...row, proof: "unprovenRows" }])).toEqual([]);
  });
  test("a supported row has evidence", () => {
    expect(ROWS.filter((r) => r.status !== "unverified" && r.evidence.length === 0)).toEqual([]);
  });
  test("the doc carries the generated date and commit and a current table", () => {
    const stamp = currentStamp(doc);
    expect(stamp).toMatch(STAMP_RE);
    expect(applyMatrix(doc, stamp as string)).toBe(doc);
    expect(doc).toContain(renderTable());
  });
  test("markers are required", () => {
    expect(() => applyMatrix("no markers", "s")).toThrow(BEGIN);
    expect(doc.indexOf(END)).toBeGreaterThan(doc.indexOf(BEGIN));
  });
});
