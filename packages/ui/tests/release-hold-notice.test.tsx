import { expect, test } from "bun:test";
import { holdCopy } from "../src/features/runs/approval";

test("a release hold is named as one in the banner and the dialog", () => {
  const rel = holdCopy(true);
  expect(rel.title).toBe("Awaiting approval: release hold");
  expect(rel.dialog).toBe("Approve this release hold");
  expect(rel.body).not.toContain("author");
});

test("an untrusted author hold keeps its wording", () => {
  const a = holdCopy(false);
  expect(a.title).toBe("Awaiting approval: untrusted author");
  expect(a.dialog).toBe("Approve this run");
});
