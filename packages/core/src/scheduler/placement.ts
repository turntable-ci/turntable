// Placement (#744): which of the configured providers a job goes to. Hard filters first (a
// provider that fails one is never chosen, whatever it scores), then a score by the org's policy,
// then a record of every candidate and why it was kept or dropped. Pure: no clock, no database.
import {
  ISOLATION_ORDER,
  isolationAtLeast,
  type IsolationClass,
  type ProviderInfo,
} from "@turntable/provider-sdk";
import { egressDecision, type Egress } from "./egress";

/** The org's placement policy (the `placement_policy` setting). */
export const PLACEMENT_POLICIES = ["balanced", "cost", "latency", "reliability"] as const;
export type PlacementPolicy = (typeof PLACEMENT_POLICIES)[number];

/** Weights of the score terms per policy; each row sums to 1. */
const WEIGHTS: Record<PlacementPolicy, { cost: number; latency: number; reliability: number }> = {
  balanced: { cost: 1 / 3, latency: 1 / 3, reliability: 1 / 3 },
  cost: { cost: 1, latency: 0, reliability: 0 },
  latency: { cost: 0, latency: 1, reliability: 0 },
  reliability: { cost: 0, latency: 0, reliability: 1 },
};

/** A configured provider with what the scheduler knows about it right now. */
export interface PlacementCandidate {
  info: ProviderInfo;
  /** Offers GPU sandboxes. The SDK declaration has no field for it yet. */
  gpu?: boolean;
  region?: string;
  /** Price per sandbox minute, in the operator's unit. Absent: unknown (scores worst). */
  price?: number;
  /** Recent sandbox create latency in ms. Absent: unknown (scores worst). */
  latencyMs?: number;
  /** Share of recent creates that succeeded, 0 to 1. Absent: unknown (scores worst). */
  reliability?: number;
  /** Live sandboxes and the most this provider may hold; at the ceiling it is dropped. */
  live?: number;
  maxLive?: number;
  /** What is left of the provider's budget in the price unit; below the job's cost it is dropped. */
  budgetRemaining?: number;
}

/** What the job needs. `egress` and `minIsolation` are decided before placement, by trust class. */
export interface PlacementRequest {
  os: string;
  gpu?: boolean;
  minIsolation: IsolationClass;
  egress: Egress;
  /** Required: a caller that forgets it must not silently allow open egress for a secret job. */
  secretBearing: boolean;
  /** A region the job must run in (any when absent). */
  region?: string;
  /** What the job is expected to cost, to check against a provider's budget. */
  expectedCost?: number;
}

export type PlacementRejection =
  "os" | "gpu" | "isolation" | "region" | "egress" | "ceiling" | "budget";

export interface PlacementEntry {
  provider: string;
  /** Present when a hard filter dropped it. The first filter that failed. */
  rejected?: PlacementRejection;
  /** Present for a provider that passed every filter, 0 to 1, higher is better. */
  score?: number;
}

/** The record kept with the run: the policy, every candidate and the choice (null: none fit). */
export interface PlacementDecision {
  policy: PlacementPolicy;
  chosen: string | null;
  candidates: PlacementEntry[];
  /** Fixed words saying why. Never a provider's own text. */
  reason: string;
}

function rejection(c: PlacementCandidate, r: PlacementRequest): PlacementRejection | undefined {
  if (!c.info.os.includes(r.os)) return "os";
  if (r.gpu === true && c.gpu !== true) return "gpu";
  if (!ISOLATION_ORDER.includes(r.minIsolation)) return "isolation";
  if (!isolationAtLeast(c.info.isolation, r.minIsolation)) return "isolation";
  if (r.region !== undefined && c.region !== r.region) return "region";
  // Fail closed: a provider that cannot enforce the run's egress policy is never a candidate.
  const e = egressDecision({
    egress: r.egress,
    secretBearing: r.secretBearing,
    provider: c.info,
  });
  if (!e.ok) return "egress";
  // The ceiling and the budget fail closed: a non-finite number or an exhausted budget drops it.
  if (c.maxLive !== undefined) {
    const live = c.live ?? 0;
    if (!Number.isFinite(c.maxLive) || !Number.isFinite(live) || live >= c.maxLive) {
      return "ceiling";
    }
  }
  if (c.budgetRemaining !== undefined) {
    if (!Number.isFinite(c.budgetRemaining) || c.budgetRemaining <= 0) return "budget";
    if (r.expectedCost !== undefined && !(c.budgetRemaining >= r.expectedCost)) return "budget";
  }
  return undefined;
}

/** 1 for the best value, 0 for the worst; an unknown value is 0; all equal is 1. */
function normalise(values: (number | undefined)[], lowerIsBetter: boolean): number[] {
  const known = values.filter((v): v is number => v !== undefined && Number.isFinite(v));
  const lo = Math.min(...known);
  const hi = Math.max(...known);
  return values.map((v) => {
    if (v === undefined || !Number.isFinite(v)) return 0;
    if (hi === lo) return 1;
    const t = (v - lo) / (hi - lo);
    return lowerIsBetter ? 1 - t : t;
  });
}

/**
 * Chooses a provider. A provider that fails a hard filter is never chosen; among the rest the
 * highest score under `policy` wins, and a tie goes to `preferred`, else the lower provider name, so the
 * choice is the same every time. With no provider left, `chosen` is null and the job must fail, not fall
 * back to a provider that was filtered out.
 */
export function placeJob(
  candidates: readonly PlacementCandidate[],
  request: PlacementRequest,
  policy: PlacementPolicy,
  /** The provider the non-placement route would use: it wins a tie at the top score. */
  preferred?: string,
): PlacementDecision {
  // Two providers under one name cannot be told apart in the record or by a caller: refuse.
  if (new Set(candidates.map((c) => c.info.name)).size !== candidates.length) {
    return { policy, chosen: null, candidates: [], reason: "duplicate provider names" };
  }
  const entries: PlacementEntry[] = [];
  const fit: PlacementCandidate[] = [];
  for (const c of candidates) {
    const rejected = rejection(c, request);
    if (rejected) entries.push({ provider: c.info.name, rejected });
    else fit.push(c);
  }
  if (fit.length === 0) {
    return {
      policy,
      chosen: null,
      candidates: entries,
      reason: candidates.length === 0 ? "no provider configured" : "no provider passed the filters",
    };
  }
  const w = WEIGHTS[policy];
  const cost = normalise(
    fit.map((c) => c.price),
    true,
  );
  const latency = normalise(
    fit.map((c) => c.latencyMs),
    true,
  );
  const reliability = normalise(
    fit.map((c) => c.reliability),
    false,
  );
  const scored = fit.map((c, i) => ({
    name: c.info.name,
    score: w.cost * cost[i]! + w.latency * latency[i]! + w.reliability * reliability[i]!,
  }));
  // A tie at the top (including no data at all) goes to the preferred provider when it is among
  // the tied, else to the lower name, so the choice is the same every time.
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.name === preferred) - Number(a.name === preferred) ||
      (a.name < b.name ? -1 : 1),
  );
  for (const s of scored) entries.push({ provider: s.name, score: s.score });
  const top = scored[0]!;
  const tied = scored.filter((s) => s.score === top.score);
  let reason = `highest score under the ${policy} policy`;
  if (scored.length === 1) reason = "only provider that passed the filters";
  else if (tied.length > 1) {
    reason =
      top.name === preferred
        ? "tie: no score difference; the instance default was kept"
        : "tie: no score difference; the lowest name was chosen";
  }
  return { policy, chosen: top.name, candidates: entries, reason };
}
