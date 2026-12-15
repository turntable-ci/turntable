// Which jobs may take part in the result cache, and why a lookup missed (#870). Pure.
import { decideConsumption } from "../artifacts/consume";
import type { ResultCachePolicy } from "./policy";

/** Why a job is not eligible. Recorded as the shadow record's reason. */
export const INELIGIBLE_REASONS = [
  "opt_out",
  "rerun",
  "dispatch_force",
  "environment",
  "release",
  "secrets",
  "token_write",
  "no_image_digest",
  "no_tree",
  "key_error",
] as const;
export type IneligibleReason = (typeof INELIGIBLE_REASONS)[number];

/** Why an eligible job's lookup did not hit. */
export const MISS_REASONS = ["no_entry", "expired", "class", "scope", "too_old"] as const;
export type MissReason = (typeof MISS_REASONS)[number];

export type EligibilityFacts = {
  /** `TURNTABLE_RESULT_CACHE: off` in the job's or the workflow's env. */
  optOut: boolean;
  /** A manual re-run (attempt above 1, or asked for by a person). */
  rerun: boolean;
  /** `workflow_dispatch` with a truthy `force` input. */
  dispatchForce: boolean;
  /** The job has an `environment:`. */
  environment: boolean;
  /** The job runs as the release class. */
  release: boolean;
  /** The job receives secrets: vault rules through the proxy, or a `secrets` expression. */
  secrets: boolean;
  /** The job holds a token with a write scope, or an OIDC identity token. */
  tokenWrite: boolean;
  /** The registered digest of the sandbox image, when there is one. */
  imageDigest: string | undefined;
  /** The sandbox snapshot or image name, the weaker identity shadow mode accepts. */
  imageName?: string | undefined;
  /** The commit tree sha, when the checkout reported one. */
  tree: string | undefined;
};

/** How strongly the key pins the sandbox image. */
export type ImageIdentity = "digest" | "name";

/** The image part of a key and how strong it is: the registered digest, else `name:<name>`. */
export function imageIdentity(
  f: Pick<EligibilityFacts, "imageDigest" | "imageName">,
): { value: string; strength: ImageIdentity } | undefined {
  if (f.imageDigest !== undefined && f.imageDigest !== "")
    return { value: f.imageDigest, strength: "digest" };
  if (f.imageName !== undefined && f.imageName !== "")
    return { value: `name:${f.imageName}`, strength: "name" };
  return undefined;
}

/**
 * The first reason the job is not eligible, in a fixed order, or undefined when it is. Reuse
 * (slice 2) needs a registered digest; shadow mode also accepts a name identity, so the first
 * weeks of data are not empty for snapshots that were never registered.
 */
export function ineligibleReason(
  f: EligibilityFacts,
  mode: "reuse" | "shadow" = "reuse",
): IneligibleReason | undefined {
  if (f.optOut) return "opt_out";
  if (f.rerun) return "rerun";
  if (f.dispatchForce) return "dispatch_force";
  if (f.environment) return "environment";
  if (f.release) return "release";
  if (f.secrets) return "secrets";
  if (f.tokenWrite) return "token_write";
  if (mode === "shadow" ? imageIdentity(f) === undefined : imageIdentity(f)?.strength !== "digest")
    return "no_image_digest";
  if (f.tree === undefined) return "no_tree";
  return undefined;
}

/** An earlier result, as the lookup sees it. Only successful entries are ever stored. */
export type CandidateResult = {
  id: string;
  klass: string;
  /** The producing run's event. */
  event: string;
  tree: string;
  createdAt: number;
  expiresAt: number;
  sourceRunId: string;
  sourceJobId: string;
};

export type Consumer = {
  klass: string;
  event: string;
  tree: string;
  /** The consumer's ref is protected: it is the `protected` class by construction. */
  uplift: "off" | "merge_group_to_push";
  /** The job's `TURNTABLE_RESULT_CACHE` policy (#1004); absent reads as the project default. */
  policy?: ResultCachePolicy | undefined;
  /** The consumer's run, which `run` scope compares with the entry's producing run. */
  runId?: string | undefined;
};

/**
 * Whether `producer` may satisfy `consumer`: the artifact consume rule (same or higher class), or
 * the one explicit uplift, merge_group (trusted_pr) to a push to a protected ref with an equal
 * tree. Never into release, never from untrusted_pr.
 */
export function mayConsume(consumer: Consumer, producer: CandidateResult): boolean {
  if (consumer.klass === "release") return producer.klass === "release";
  if (
    decideConsumption({ consumer: consumer.klass, producer: producer.klass, explicit: false })
      .decision === "allow"
  ) {
    return true;
  }
  return (
    consumer.uplift === "merge_group_to_push" &&
    consumer.klass === "protected" &&
    consumer.event === "push" &&
    producer.klass === "trusted_pr" &&
    producer.event === "merge_group" &&
    producer.tree.toLowerCase() === consumer.tree.toLowerCase()
  );
}

export type Lookup = { hit: true; entry: CandidateResult } | { hit: false; reason: MissReason };

/** The shadow decision for an eligible job: a hit on the first allowed unexpired entry. */
export function lookup(
  consumer: Consumer,
  entries: readonly CandidateResult[],
  now: number,
): Lookup {
  if (entries.length === 0) return { hit: false, reason: "no_entry" };
  const live = entries.filter((e) => e.expiresAt > now);
  if (live.length === 0) return { hit: false, reason: "expired" };
  const classOk = live.filter((e) => mayConsume(consumer, e));
  if (classOk.length === 0) return { hit: false, reason: "class" };
  const policy = consumer.policy;
  const inScope =
    policy?.kind === "run" ? classOk.filter((e) => e.sourceRunId === consumer.runId) : classOk;
  if (inScope.length === 0) return { hit: false, reason: "scope" };
  const allowed =
    policy?.kind === "age" ? inScope.filter((e) => now - e.createdAt <= policy.maxAgeMs) : inScope;
  if (allowed.length === 0) return { hit: false, reason: "too_old" };
  // Prefer a result the plain consume rule allows over one that needs the uplift, then the
  // lowest class (the nearest to the consumer's own), then the longest lived.
  const plain = (e: CandidateResult): number =>
    mayConsume({ ...consumer, uplift: "off" }, e) ? 0 : 1;
  const rank = (k: string): number =>
    ["untrusted_pr", "trusted_pr", "protected", "release"].indexOf(k);
  const best = allowed.toSorted(
    (a, b) => plain(a) - plain(b) || rank(a.klass) - rank(b.klass) || b.expiresAt - a.expiresAt,
  )[0]!;
  return { hit: true, entry: best };
}
