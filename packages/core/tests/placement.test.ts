import { expect, test } from "bun:test";
import type { ProviderInfo } from "@turntable/provider-sdk";
import {
  placeJob,
  type PlacementCandidate,
  type PlacementRequest,
} from "../src/scheduler/placement";
import { placementPolicySetting } from "../src/settings/definitions";

const cand = (
  name: string,
  o: Partial<PlacementCandidate> & { egress?: string[]; isolation?: string } = {},
): PlacementCandidate => ({
  info: {
    name,
    isolation: o.isolation ?? "gvisor",
    os: ["linux"],
    network: { egressPolicy: o.egress ?? ["none", "open", "allowlist"] },
  } as unknown as ProviderInfo,
  ...(o.price !== undefined ? { price: o.price } : {}),
  ...(o.latencyMs !== undefined ? { latencyMs: o.latencyMs } : {}),
  ...(o.reliability !== undefined ? { reliability: o.reliability } : {}),
  ...(o.region !== undefined ? { region: o.region } : {}),
  ...(o.gpu !== undefined ? { gpu: o.gpu } : {}),
  ...(o.live !== undefined ? { live: o.live } : {}),
  ...(o.maxLive !== undefined ? { maxLive: o.maxLive } : {}),
  ...(o.budgetRemaining !== undefined ? { budgetRemaining: o.budgetRemaining } : {}),
});
const req: PlacementRequest = { os: "linux", minIsolation: "container", egress: "none" };

test("the decision records every candidate, its score, and why one was chosen", () => {
  const d = placeJob(
    [
      cand("a", { price: 1, latencyMs: 900, reliability: 0.9 }),
      cand("b", { price: 2, latencyMs: 100, reliability: 0.99 }),
    ],
    req,
    "cost",
  );
  expect(d.chosen).toBe("a");
  expect(d.policy).toBe("cost");
  expect(d.reason).toBe("highest score under the cost policy");
  expect(d.candidates.map((c) => c.provider).sort()).toEqual(["a", "b"]);
  expect(d.candidates.every((c) => typeof c.score === "number")).toBe(true);
});

test("each policy ranks by its own term", () => {
  const set = [
    cand("cheap", { price: 1, latencyMs: 900, reliability: 0.8 }),
    cand("fast", { price: 5, latencyMs: 50, reliability: 0.8 }),
    cand("steady", { price: 5, latencyMs: 900, reliability: 0.999 }),
  ];
  expect(placeJob(set, req, "cost").chosen).toBe("cheap");
  expect(placeJob(set, req, "latency").chosen).toBe("fast");
  expect(placeJob(set, req, "reliability").chosen).toBe("steady");
});

test("a provider that cannot enforce the egress policy is never chosen, however well it scores", () => {
  const best = cand("best", { price: 0.1, latencyMs: 1, reliability: 1, egress: ["open"] });
  const worse = cand("worse", { price: 9, latencyMs: 900, reliability: 0.5 });
  for (const policy of ["balanced", "cost", "latency", "reliability"] as const) {
    const d = placeJob([best, worse], { ...req, egress: "none" }, policy);
    expect(d.chosen).toBe("worse");
    expect(d.candidates.find((c) => c.provider === "best")).toEqual({
      provider: "best",
      rejected: "egress",
    });
  }
  const only = placeJob([best], { ...req, egress: "allowlist" }, "cost");
  expect(only.chosen).toBeNull();
  expect(only.reason).toBe("no provider passed the filters");
});

test("hard filters: os, gpu, isolation, region, ceiling, budget", () => {
  const d = placeJob(
    [
      cand("weak", { isolation: "container", gpu: true }),
      cand("nogpu"),
      cand("far", { region: "eu", gpu: true }),
      cand("full", { region: "us", gpu: true, live: 2, maxLive: 2 }),
      cand("poor", { region: "us", gpu: true, budgetRemaining: 1 }),
      cand("ok", { region: "us", gpu: true, budgetRemaining: 10 }),
    ],
    {
      os: "linux",
      gpu: true,
      minIsolation: "gvisor",
      egress: "none",
      region: "us",
      expectedCost: 5,
    },
    "balanced",
  );
  const why = Object.fromEntries(d.candidates.map((c) => [c.provider, c.rejected]));
  expect(why).toMatchObject({
    weak: "isolation",
    nogpu: "gpu",
    far: "region",
    full: "ceiling",
    poor: "budget",
  });
  expect(d.chosen).toBe("ok");
  expect(placeJob([cand("x")], { ...req, os: "windows" }, "cost").candidates[0]?.rejected).toBe(
    "os",
  );
});

test("ties go to the lower name; no providers means no choice", () => {
  expect(placeJob([cand("b"), cand("a")], req, "balanced").chosen).toBe("a");
  const none = placeJob([], req, "balanced");
  expect(none).toMatchObject({ chosen: null, reason: "no provider configured" });
});

test("org policy is a setting, default balanced, restricted to the known values", () => {
  expect(placementPolicySetting.scope).toBe("org");
  expect(placementPolicySetting.default).toBe("balanced");
  expect(placementPolicySetting.type.safeParse("cost").success).toBe(true);
  expect(placementPolicySetting.type.safeParse("cheapest-anywhere").success).toBe(false);
});
