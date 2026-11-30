import { expect, test } from "bun:test";
import { parsePgPart, selectPart } from "./pg-part";

test("unset or empty means the whole suite", () => {
  expect(parsePgPart(undefined)).toEqual({ part: 1, parts: 1 });
  expect(parsePgPart("  ")).toEqual({ part: 1, parts: 1 });
});

test("parses part/parts and refuses anything else", () => {
  expect(parsePgPart("2/3")).toEqual({ part: 2, parts: 3 });
  for (const bad of ["0/2", "3/2", "1", "a/b", "1/10", "1/2/3"]) {
    expect(() => parsePgPart(bad)).toThrow("TURNTABLE_PG_TEST_PART");
  }
});

test("the parts partition the chunks: none dropped, none run twice", () => {
  const chunks = Array.from({ length: 77 }, (_, i) => i);
  for (const parts of [1, 2, 3, 4]) {
    const all = Array.from({ length: parts }, (_, p) => selectPart(chunks, p + 1, parts)).flat();
    expect(all.toSorted((a, b) => a - b)).toEqual(chunks);
  }
});
