// Shadow mode of the job result cache (#870, slice 1): for each job that is about to run, compute
// its key, decide whether an earlier successful result of an allowed class would have been reused,
// record that, and when the job ends record its real conclusion and store its result if it was an
// eligible success. Nothing is ever reused: the job always runs. Every failure in here is
// swallowed after a warning, so the cache can never fail or slow a job.
import { createHash } from "node:crypto";
import type { PlannedJob } from "@turntable/act-runner";
import type { Db } from "../db";
import { getSandboxImage } from "../db/repos/sandbox-images";
import { finishShadow, findJobResults, putJobResult, putShadow, type Scope } from "../db/repos";
import {
  type CandidateResult,
  type EligibilityFacts,
  imageIdentity,
  ineligibleReason,
  lookup,
  mayConsume,
} from "./eligibility";
import { policyFromTexts } from "./policy";
import {
  computeResultKey,
  expressionBodies,
  KEY_VERSION,
  type Json,
  referencedContext,
  referencedValues,
  storableInputs,
} from "./key";

const DAY_MS = 86_400_000;

/** A git blob id: sha1 of `blob <bytes>\0` and the bytes. */
export function gitBlobSha(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export type ShadowInput = {
  scope: Scope;
  mode: "shadow";
  uplift: "off" | "merge_group_to_push";
  ttlDays: number;
  run: { id: string; event: string; sha: string | null; actor: string | null; plan: string | null };
  job: { id: string; jobKey: string; planned: PlannedJob | undefined };
  attempt: { attempt: number; rerunReason: string | null };
  klass: string;
  /** The resolved job plan (actions pinned to shas, the workflow files as they will be delivered). */
  plan: {
    actions: readonly { uses: string; sha?: string | undefined; kind: string }[];
    files: readonly { path: string; text: string }[];
    labels: readonly string[];
    docker?: { image: string } | undefined;
  };
  workflowYaml: string;
  needsOutputs: Record<string, Record<string, string>>;
  tree: string | undefined;
  /** The provider snapshot the sandbox starts from; its registered digest is the image identity, else its name. */
  imageName: string | undefined;
  sizeClass: string | undefined;
  /** The job gets vault secrets through the proxy. */
  vaultRules: boolean;
  /** The job holds a token with a write scope, or an OIDC identity token. */
  tokenWrite: boolean;
  now?: (() => number) | undefined;
};

export type ShadowHandle = {
  /** The job ended: record its real conclusion, and store the result if it was an eligible success. */
  finish(o: { state: string; outputs?: Record<string, string> | undefined }): Promise<void>;
};

/**
 * Runs a job's work and finishes its shadow row either way: the outcome's state when it returns,
 * `infra_error` when it throws (and the error goes on), so no row stays pending after a throw.
 */
export async function withShadow<
  T extends { state: string; outputs?: Record<string, string> | undefined },
>(shadow: ShadowHandle | undefined, work: () => Promise<T>): Promise<T> {
  let res: T;
  try {
    res = await work();
  } catch (e) {
    await shadow?.finish({ state: "infra_error" });
    throw e;
  }
  await shadow?.finish({ state: res.state, outputs: res.outputs });
  return res;
}

const truthy = (v: unknown): boolean =>
  v === true || (typeof v === "string" && ["true", "1", "yes", "on"].includes(v.toLowerCase()));

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function parseJson(text: string | null): Record<string, unknown> {
  if (!text) return {};
  try {
    return obj(JSON.parse(text));
  } catch {
    return {};
  }
}

/**
 * Starts the shadow record of one job. Returns undefined (and records nothing) on any error: the
 * caller runs the job either way.
 */
export async function shadowBegin(db: Db, i: ShadowInput): Promise<ShadowHandle | undefined> {
  const now = i.now ?? Date.now;
  const startedAt = now();
  try {
    const planned = i.job.planned;
    const runPlan = parseJson(i.run.plan);
    const github: Record<string, unknown> = {
      ...obj(runPlan.github),
      ...(i.run.sha ? { sha: i.run.sha } : {}),
      ...(i.run.actor ? { actor: i.run.actor } : {}),
      ...(planned ? { job: planned.id } : {}),
    };
    const vars: Record<string, string> = {
      ...(obj(runPlan.vars) as Record<string, string>),
      ...(planned?.vars ?? {}),
    };
    const inputs = obj(obj(github.event).inputs);
    const bodies = i.plan.files.flatMap((f) => expressionBodies(f.text));
    const refs = referencedContext(bodies);
    const texts = i.plan.files.map((f) => f.text);

    const image = i.imageName ? await getSandboxImage(db, i.imageName) : undefined;
    const imageDigest = image && image.state === "ready" ? image.digest : undefined;
    // An invalid value never gets here (the runner refuses the job first); it reads as off.
    const parsedPolicy = policyFromTexts(texts);
    const policy = parsedPolicy.ok ? parsedPolicy.policy : ({ kind: "off" } as const);
    const facts: EligibilityFacts = {
      optOut: policy.kind === "off",
      rerun: i.attempt.attempt > 1 || i.attempt.rerunReason !== null,
      dispatchForce: i.run.event === "workflow_dispatch" && truthy(inputs.force),
      environment: planned?.environment !== undefined,
      release: i.klass === "release",
      secrets:
        refs.secrets || i.vaultRules || texts.some((t) => /^\s*secrets:\s*inherit\b/m.test(t)),
      tokenWrite: i.tokenWrite,
      imageDigest,
      imageName: i.imageName,
      tree: i.tree,
    };
    const identity = imageIdentity(facts);
    const ineligible = ineligibleReason(facts, "shadow");
    let reason: string | undefined = ineligible;
    let key: string | null = null;
    let keyed: ReturnType<typeof computeResultKey> | undefined;
    let stored: Json | undefined;
    if (reason === undefined) {
      try {
        const { vars: _vars, ...plannedRest } = (planned ?? {}) as PlannedJob;
        const keyInputs = {
          plan: {
            planned: plannedRest,
            actions: i.plan.actions.map((a) => ({
              uses: a.uses,
              sha: a.sha ?? null,
              kind: a.kind,
            })),
            files: i.plan.files.map((f) => ({ path: f.path, sha256: sha256(f.text) })),
            labels: [...i.plan.labels],
            size_class: i.sizeClass ?? null,
            docker: i.plan.docker?.image ?? null,
          },
          workflowBlob: gitBlobSha(i.workflowYaml),
          image: identity!.value,
          needsOutputs: i.needsOutputs,
          ctx: referencedValues(refs, {
            github,
            vars,
            inputs,
            // A value the run does not know (`github.run_id`) is run-specific: no two runs share it.
            unresolved: i.run.id,
          }),
          tree: i.tree!,
        };
        keyed = computeResultKey(keyInputs);
        key = keyed.key;
        stored = storableInputs(keyInputs);
      } catch {
        reason = "key_error";
      }
    }
    let wouldHit = false;
    let uplift = false;
    let source: { resultId: string; runId: string; jobId: string } | undefined;
    if (reason === undefined && key !== null) {
      const rows = await findJobResults(db, i.scope, key);
      const entries: CandidateResult[] = rows.map((r) => ({
        id: r.id,
        klass: r.klass,
        event: r.event,
        tree: r.tree,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        sourceRunId: r.sourceRunId,
        sourceJobId: r.sourceJobId,
      }));
      const found = lookup(
        {
          klass: i.klass,
          event: i.run.event,
          tree: i.tree!,
          uplift: i.uplift,
          policy,
          runId: i.run.id,
        },
        entries,
        startedAt,
      );
      if (found.hit) {
        wouldHit = true;
        // Through the uplift only when the plain consume rule would not have allowed it.
        uplift = !mayConsume(
          { klass: i.klass, event: i.run.event, tree: i.tree!, uplift: "off" },
          found.entry,
        );
        source = {
          resultId: found.entry.id,
          runId: found.entry.sourceRunId,
          jobId: found.entry.sourceJobId,
        };
      } else {
        reason = found.reason;
      }
    }
    await putShadow(db, i.scope, {
      runId: i.run.id,
      jobId: i.job.id,
      key,
      klass: i.klass,
      eligible: ineligible === undefined && key !== null,
      reason: wouldHit ? null : (reason ?? "unknown"),
      wouldHit,
      uplift,
      imageIdentity: identity?.strength ?? null,
      ...(source ? { source } : {}),
      now: startedAt,
    });
    const eligibleKey = keyed && key !== null && stored !== undefined;
    return {
      async finish(o) {
        try {
          const endedAt = now();
          const durationMs = endedAt - startedAt;
          await finishShadow(db, i.scope, i.job.id, {
            conclusion: o.state,
            durationMs,
            now: endedAt,
          });
          if (eligibleKey && o.state === "success" && i.tree) {
            await putJobResult(db, i.scope, {
              key: key!,
              keyVersion: KEY_VERSION,
              klass: i.klass,
              event: i.run.event,
              tree: i.tree,
              outputs: o.outputs ?? {},
              // Artifact references are recorded when reuse needs them (slice 2).
              artifactIds: [],
              sourceRunId: i.run.id,
              sourceJobId: i.job.id,
              sourceAttempt: i.attempt.attempt,
              durationMs,
              inputs: stored,
              now: endedAt,
              ttlMs: i.ttlDays * DAY_MS,
            });
          }
        } catch (e) {
          console.warn(`result cache: could not record the result: ${msg(e)}`);
        }
      },
    };
  } catch (e) {
    console.warn(`result cache: shadow skipped: ${msg(e)}`);
    return undefined;
  }
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
