// #1060: the TTL ceiling is operator config (default 1800), validated at construction, and a size
// class may ask for a longer TTL up to it.
import { describe, expect, test } from "bun:test";
import { SpecError, type SandboxSpec } from "@turntable/provider-sdk";
import { DaytonaProvider, type DaytonaProviderOptions } from "../src/index";

const make = (o: Partial<DaytonaProviderOptions> = {}) =>
  new DaytonaProvider({ apiKey: () => "k", baseUrl: "http://127.0.0.1:1", ...o });
const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  name: "j",
  labels: {},
  ttlSeconds: 600,
  network: { egress: "open" },
  ...over,
});

describe("the TTL ceiling", () => {
  test("defaults to 1800 and the default cap follows it", () => {
    const p = make();
    expect(p.info.ttlCeilingSeconds).toBe(1800);
    expect(p.info.ttlSeconds).toBe(1800);
    expect(() => p.buildCreateBody(spec({ ttlSeconds: 1801 }))).toThrow(SpecError);
  });

  test("raising it does not raise the default cap, only what a class may ask", () => {
    const p = make({ ttlCeilingSeconds: 7200 });
    expect(p.info.ttlCeilingSeconds).toBe(7200);
    expect(p.info.ttlSeconds).toBe(1800);
    expect(() => p.buildCreateBody(spec({ ttlSeconds: 3600 }))).toThrow(SpecError);
    expect(p.buildCreateBody(spec({ ttlSeconds: 3600, maxTtlSeconds: 3600 })).ttlMinutes).toBe(60);
    // A class asking past the ceiling is clamped to it, never past.
    const clamped = make({ ttlCeilingSeconds: 7200, clampTtl: true });
    expect(
      clamped.buildCreateBody(spec({ ttlSeconds: 9000, maxTtlSeconds: 9000 })).ttlMinutes,
    ).toBe(120);
  });

  test("is validated at construction", () => {
    expect(() => make({ ttlCeilingSeconds: 59 })).toThrow(RangeError);
    expect(() => make({ ttlCeilingSeconds: 100_000 })).toThrow(RangeError);
    expect(() => make({ ttlCeilingSeconds: 1.5 })).toThrow(RangeError);
    expect(() => make({ ttlCeilingSeconds: 3600, maxTtlSeconds: 3601 })).toThrow(RangeError);
    expect(() => make({ maxTtlSeconds: 1801 })).toThrow(RangeError);
  });

  test("a class's ttlSeconds is realised, refused above the ceiling", () => {
    const p = make({ ttlCeilingSeconds: 3600 });
    expect(p.realiseClass({}, { snapshot: "s", ttlSeconds: 3000 })).toMatchObject({
      ok: true,
      maxTtlSeconds: 3000,
    });
    const over = p.realiseClass({}, { ttlSeconds: 3601 });
    expect(over.ok).toBe(false);
    expect(p.realiseClass({}, { ttlSeconds: 10 }).ok).toBe(false);
  });
});
