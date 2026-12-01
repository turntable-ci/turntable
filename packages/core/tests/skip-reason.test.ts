import { describe, expect, test } from "bun:test";
import { skipReasonOf } from "../src/checks/skip-reason";
import { SUPERSEDED_BY_RUN } from "../src/db/repos";

describe("skipReasonOf (#669)", () => {
  test("a false if: is if_false", () => {
    expect(skipReasonOf("skipped", "skipped: if: github.ref == 'x' is false")).toBe("if_false");
  });
  test("a path filter is path_filter", () => {
    expect(skipReasonOf("skipped", "skipped: no shard paths changed: a (b)")).toBe("path_filter");
  });
  test("a dependent of a failed or infra_error job is needs_failed", () => {
    expect(skipReasonOf("skipped", "dependency:failure")).toBe("needs_failed");
    expect(skipReasonOf("skipped", "dependency:infra_error")).toBe("needs_failed");
  });
  test("needs skipped and cancelled", () => {
    expect(skipReasonOf("skipped", "dependency:skipped")).toBe("needs_skipped");
    expect(skipReasonOf("skipped", "dependency:cancelled")).toBe("needs_cancelled");
  });
  test("cancelled and superseded", () => {
    expect(skipReasonOf("cancelled", "cancelled by token:x")).toBe("cancelled");
    expect(skipReasonOf("cancelled", `${SUPERSEDED_BY_RUN} r1 (concurrency group "g")`)).toBe(
      "superseded",
    );
  });
  test("a job that ran has none", () => {
    expect(skipReasonOf("success", null)).toBeNull();
    expect(skipReasonOf("failure", "dependency:failure")).toBeNull();
  });
});
