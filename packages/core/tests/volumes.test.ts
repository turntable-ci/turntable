import { describe, expect, test } from "bun:test";
import { volumeFor } from "../src/volumes";
import type { TrustClass } from "../src/trust";

const run = { event: "pull_request", ref: "refs/pull/7/merge", prNumber: 7 };
const main = { event: "push", ref: "refs/heads/main", prNumber: null };
const a = { orgId: "org_a", projectId: "prj_1" };

describe("volumeFor", () => {
  test("each trust class gets its own volume", () => {
    const names = (["protected", "trusted_pr", "untrusted_pr"] as TrustClass[]).map(
      (k) => volumeFor(a, k, run)?.name,
    );
    expect(new Set(names).size).toBe(3);
  });
  test("release gets none", () => {
    expect(volumeFor(a, "release", main)).toBeUndefined();
  });
  test("another org, project or pull request gets another volume", () => {
    const base = volumeFor(a, "untrusted_pr", run)?.name;
    expect(volumeFor({ ...a, orgId: "org_b" }, "untrusted_pr", run)?.name).not.toBe(base);
    expect(volumeFor({ ...a, projectId: "prj_2" }, "untrusted_pr", run)?.name).not.toBe(base);
    expect(volumeFor(a, "untrusted_pr", { ...run, prNumber: 8 })?.name).not.toBe(base);
  });
  test("stable for the same namespace", () => {
    expect(volumeFor(a, "protected", main)).toEqual(volumeFor(a, "protected", main));
  });
  test("a lower class never resolves to a higher class's volume, whatever the ref", () => {
    const high = volumeFor(a, "protected", main)?.name;
    for (const r of [run, main, { event: "push", ref: "refs/heads/x", prNumber: null }]) {
      expect(volumeFor(a, "trusted_pr", r)?.name).not.toBe(high);
      expect(volumeFor(a, "untrusted_pr", r)?.name).not.toBe(high);
    }
  });
});
