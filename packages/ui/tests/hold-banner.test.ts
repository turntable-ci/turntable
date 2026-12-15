// The held-run banner names the real hold reason (#1048): a release ref is not an untrusted author.
import { describe, expect, test } from "bun:test";
import { holdBanner } from "../src/features/runs/approval";

describe("holdBanner", () => {
  test("a release ref hold is not called an untrusted author", () => {
    const b = holdBanner({ trustClass: "release", ref: "refs/tags/v1.2.3" });
    expect(b.title).toBe("Awaiting approval: release ref");
    expect(b.text).not.toContain("outside the project");
  });
  test("an untrusted pull request names the author", () => {
    const b = holdBanner({ trustClass: "untrusted_pr", ref: "refs/pull/7/head" });
    expect(b.title).toBe("Awaiting approval: untrusted author");
  });
  test("any other hold gets the neutral text", () => {
    expect(holdBanner({ trustClass: "protected", ref: "refs/heads/main" }).title).toBe(
      "Awaiting approval",
    );
  });
});
