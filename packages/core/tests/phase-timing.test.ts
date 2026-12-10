import { describe, expect, test } from "bun:test";
import { phasesOf, slowestPhase } from "../src/scheduler/phase-timing";

const cols = {
  checkoutMs: 212_000,
  resolveMs: 900,
  providerCreateMs: 2400,
  uploadMs: null,
  setupMs: 31_000,
};

describe("phase timing (#1032)", () => {
  test("maps the columns to the wire names", () => {
    expect(phasesOf(cols)).toEqual({
      checkout_ms: 212_000,
      resolve_ms: 900,
      provider_create_ms: 2400,
      upload_ms: null,
      setup_ms: 31_000,
    });
  });
  test("names the slowest phase over the threshold, not the provider", () => {
    expect(slowestPhase(phasesOf(cols), 30_000)).toEqual({ phase: "checkout", ms: 212_000 });
  });
  test("nothing under the threshold, and 0 turns it off", () => {
    expect(slowestPhase(phasesOf({ ...cols, checkoutMs: 1, setupMs: 1 }), 30_000)).toBeNull();
    expect(slowestPhase(phasesOf(cols), 0)).toBeNull();
  });
});
