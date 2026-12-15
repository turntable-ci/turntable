import { describe, expect, test } from "bun:test";
import { buildRunArgs, volumeArgs } from "../src/commands";

describe("docker volume args", () => {
  const spec = {
    name: "tt-run-x",
    labels: {},
    image: "img:1",
    ttlSeconds: 60,
    network: { egress: "none" as const },
  };
  test("mounts a named volume, not a bind", () => {
    const v = { name: "tt-vol-abc123", labels: {} };
    const args = buildRunArgs({ ...spec, volume: v }, 0);
    const i = args.indexOf("--mount");
    expect(args[i + 1]).toContain(`type=volume,src=${v.name},dst=/tt-volume`);
    expect(args).not.toContain("-v");
  });
  test("no volume, no mount", () => {
    expect(buildRunArgs(spec, 0)).not.toContain("--mount");
  });
  test("rejects a hostile name or label", () => {
    expect(() => volumeArgs({ name: "../etc", labels: {} })).toThrow();
    expect(() => volumeArgs({ name: "ok", labels: { "a,b": "x" } })).toThrow();
    expect(() => volumeArgs({ name: "ok", labels: { a: "x,dst=/" } })).toThrow();
  });
});
