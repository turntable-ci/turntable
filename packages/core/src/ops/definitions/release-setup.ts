// Release setup as one reviewed batch (#1045): the whole release config of one project (pin,
// signing key and policy, publish targets, co-signing keys, credentials) is a PLAN. An agent may
// PROPOSE a plan over MCP and read readiness; it never applies one. A person applies it in the
// browser with ONE passkey step-up that the dispatcher binds to the op and the exact input, the
// plan and its digest included. Secret values are entered by that person on the approval page and
// travel only in the apply request, bound in the step-up by digest, never in a plan, an MCP call,
// an output or an audit entry.
//
// Nothing is written until the whole plan has been validated (the same checks as each single op)
// and the lane has been reached. The writes then run in dependency order; one that fails after
// others succeeded is reported with exactly what was applied (a lane file cannot be rolled back
// across messages), and re-applying the same plan is safe: every step is idempotent.
import { createHash, createPublicKey } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../../audit/chain";
import { getOrgById, getProject, getProjectSigning } from "../../db/repos";
import { buildTarget, validateRepo, validateTargetKey } from "../../release/config";
import { SECRET_NAME } from "../../release/publish/types";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";
import { validateSigningPatch } from "../policy-cli";
import { resolveLaneTarget } from "../lane-target";
import { stepUpKeys } from "../step-up";
import {
  cosignKeyFields,
  keyName,
  laneKey,
  mapLaneError,
  releaseCosignKeySet,
  releaseInitKey,
  releasePinRepo,
  releasePublishTargetSet,
  releaseSecretSet,
  releaseSetProjectSigning,
  requireStepUp,
  scopeFields,
  stepUpNote,
  targetFields,
  toLane,
  version,
} from "./release-config";

/** How long a proposed plan can be applied: short, so a stale link is dead. */
export const PLAN_TTL_MS = 30 * 60_000;
const MAX_PLAN_HORIZON_MS = 24 * 60 * 60_000;

const planFields = {
  repo: z.string().min(3).max(200).optional().describe("owner/name to pin."),
  signing: z
    .strictObject({
      key_name: keyName,
      create_key: z
        .boolean()
        .describe("Create the key inside the lane when it does not exist (never overwrites)."),
      environment: z.string().max(64).optional(),
      release_refs: z.array(z.string().max(220)).max(50).optional(),
    })
    .optional()
    .describe("The project's signing key (`builtin:<key_name>`), environment and release refs."),
  targets: z
    .array(z.strictObject(targetFields))
    .max(10)
    .describe("Publish targets, with the fields of release_publish_target_set."),
  cosign_keys: z
    .array(z.strictObject(cosignKeyFields))
    .max(10)
    .describe("Co-signing keys (public keys a client pins)."),
  secrets: z
    .array(z.string().min(1).max(128))
    .max(20)
    .describe(
      "The NAMES of lane secrets the approver will enter. Never a value: values are typed by a person on the approval page.",
    ),
};

/** A release setup plan: everything the person approves, bound by its digest. */
export const planSchema = z.strictObject({
  version: z.literal(1),
  org: z.string().min(1).max(64),
  project: z.string().min(1).max(64),
  expires_at: z.int().positive().describe("Epoch milliseconds after which it cannot be applied."),
  ...planFields,
});
export type SetupPlan = z.infer<typeof planSchema>;

/** The digest the approver's step-up covers: sha256 of the plan's canonical JSON. */
export function planDigest(plan: SetupPlan): string {
  return createHash("sha256").update(canonicalJson(plan), "utf8").digest("hex");
}

const check = z.object({ name: z.string(), ok: z.boolean(), detail: z.string() });
export type Check = z.infer<typeof check>;

/** What a plan names, validated with the same code the single ops use. Throws invalid_input. */
export function validatePlan(plan: SetupPlan, now: number): void {
  if (plan.expires_at <= now) {
    throw new OpError("invalid_input", "the plan has expired: ask for a new one", {
      reason: "plan_expired",
    });
  }
  if (plan.expires_at > now + MAX_PLAN_HORIZON_MS) {
    throw new OpError("invalid_input", "the plan's expiry is too far ahead");
  }
  mapLaneError(() => {
    if (plan.repo !== undefined) validateRepo(plan.repo);
    const keys = new Set<string>();
    for (const t of plan.targets) {
      validateTargetKey(t.key);
      if (keys.has(t.key)) throw new OpError("invalid_input", `target ${t.key} is listed twice`);
      keys.add(t.key);
      buildTarget(t);
    }
  });
  const names = new Set<string>();
  for (const k of plan.cosign_keys) {
    if (names.has(k.name)) throw new OpError("invalid_input", `co-signing key ${k.name} twice`);
    names.add(k.name);
    if (k.public_key_pem.includes("PRIVATE")) {
      throw new OpError("invalid_input", "only a public key may be set");
    }
    try {
      createPublicKey(k.public_key_pem);
    } catch {
      throw new OpError("invalid_input", `co-signing key ${k.name} is not a public key (PEM)`);
    }
  }
  const secrets = new Set<string>();
  for (const n of plan.secrets) {
    if (!SECRET_NAME.test(n)) throw new OpError("invalid_input", `invalid secret name ${n}`);
    if (secrets.has(n)) throw new OpError("invalid_input", `secret ${n} is listed twice`);
    secrets.add(n);
  }
}

/** Validates the signing part (async: it uses the policy validator). */
async function validateSigning(plan: SetupPlan): Promise<void> {
  if (!plan.signing) return;
  try {
    await validateSigningPatch({
      signingKey: `builtin:${plan.signing.key_name}`,
      ...(plan.signing.environment === undefined ? {} : { environment: plan.signing.environment }),
      ...(plan.signing.release_refs === undefined
        ? {}
        : { releaseRefs: plan.signing.release_refs }),
    });
  } catch (e) {
    throw new OpError("invalid_input", e instanceof Error ? e.message : String(e));
  }
}

type Target = {
  key: string;
  kind: string;
  mode: string;
  has_credential: boolean;
  settings: Record<string, unknown>;
};
type Facts = {
  lane: "ok" | "not_configured" | "unreachable";
  pinned_repo: string | null;
  config_version: number;
  targets: Target[];
  signing_key: string | null;
  keyid: string | null;
  key_exists: boolean;
  cosign_keys: { name: string; key_id: string }[];
};

/** The lane's and the project's present state, with the lane's absence reported, not thrown. */
async function laneFacts(
  ctx: OpContext,
  scope: { orgId: string; projectId: string },
): Promise<Facts> {
  const signing = await getProjectSigning(ctx.db, scope);
  const facts: Facts = {
    lane: "ok",
    pinned_repo: null,
    config_version: 0,
    targets: [],
    signing_key: signing.signingKey,
    keyid: null,
    key_exists: false,
    cosign_keys: [],
  };
  try {
    const snap = (await toLane(ctx, "snapshot", scope, {})) as {
      pinned_repo: string | null;
      config_version: number;
      targets: Target[];
    };
    facts.pinned_repo = snap.pinned_repo ?? null;
    facts.config_version = Number(snap.config_version);
    facts.targets = snap.targets ?? [];
    const cos = (await toLane(ctx, "cosign_list", scope, {})) as {
      keys?: { name: string; key_id: string }[];
    };
    facts.cosign_keys = (cos.keys ?? []).map((k) => ({ name: k.name, key_id: k.key_id }));
  } catch (e) {
    if (e instanceof OpError && e.code === "unavailable") {
      facts.lane =
        (e.details as { reason?: string } | undefined)?.reason === "lane_not_configured"
          ? "not_configured"
          : "unreachable";
      return facts;
    }
    throw e;
  }
  if (signing.signingKey?.startsWith("builtin:")) {
    const k = await laneKeyOf(ctx, scope.orgId, signing.signingKey.slice(8));
    facts.key_exists = k !== null;
    facts.keyid = k?.keyid ?? null;
  }
  return facts;
}

/** The lane's public half of the key `name`, or null when it holds none. */
async function laneKeyOf(
  ctx: OpContext,
  orgId: string,
  name: string,
): Promise<{ keyid: string } | null> {
  try {
    const r = await toLane(ctx, "key_public", { orgId }, { name });
    const k = laneKey.safeParse(r);
    return k.success ? { keyid: k.data.keyid } : null;
  } catch (e) {
    if (e instanceof OpError && e.code === "invalid_input") return null;
    throw e;
  }
}

/** The readiness checks for the present state, as it would be after `plan` (when there is one). */
function checksFor(facts: Facts, plan: SetupPlan | undefined, keyExists: boolean): Check[] {
  const out: Check[] = [];
  out.push({
    name: "release lane process",
    ok: facts.lane === "ok",
    detail:
      facts.lane === "ok"
        ? "reachable over its config channel"
        : facts.lane === "not_configured"
          ? "this instance has no config channel to a release lane"
          : "the lane did not answer",
  });
  const signingKey = plan?.signing ? `builtin:${plan.signing.key_name}` : facts.signing_key;
  out.push({
    name: "signing key",
    ok: signingKey !== null && (!signingKey.startsWith("builtin:") || keyExists),
    detail:
      signingKey === null
        ? "the project has no signing key"
        : !signingKey.startsWith("builtin:") || keyExists
          ? signingKey
          : `${signingKey}: the lane holds no such key${plan?.signing?.create_key ? "" : " (create it)"}`,
  });
  const repo = plan?.repo ?? facts.pinned_repo;
  out.push({
    name: "pinned repository",
    ok: repo !== null && repo !== undefined,
    detail: repo ?? "no repository is pinned",
  });
  const byKey = new Map<string, Target>(facts.targets.map((t) => [t.key, t]));
  const tg = new Map<string, { secret?: string; has: boolean }>();
  for (const t of facts.targets) {
    const secret = typeof t.settings.vault_name === "string" ? t.settings.vault_name : undefined;
    tg.set(t.key, { ...(secret ? { secret } : {}), has: t.has_credential });
  }
  for (const t of plan?.targets ?? []) {
    const prev = byKey.get(t.key);
    const has =
      t.secret === undefined ||
      plan!.secrets.includes(t.secret) ||
      (prev?.has_credential === true &&
        (prev.settings.vault_name === undefined || prev.settings.vault_name === t.secret));
    tg.set(t.key, { ...(t.secret ? { secret: t.secret } : {}), has });
  }
  const missing = [...tg.entries()].filter(([, v]) => !v.has).map(([k]) => k);
  out.push({
    name: "publish credentials",
    ok: missing.length === 0,
    detail:
      tg.size === 0
        ? "no publish target (a release is signed and nothing is published)"
        : missing.length === 0
          ? `${tg.size} target(s), each with its credential`
          : `no credential set for: ${missing.join(", ")}`,
  });
  const cosign = new Set(facts.cosign_keys.map((k) => k.name));
  for (const k of plan?.cosign_keys ?? []) cosign.add(k.name);
  const ids = (plan?.cosign_keys ?? []).map(
    (k) => `${k.name} key id ${cosignKeyId(k.public_key_pem)}`,
  );
  out.push({
    name: "co-signing keys",
    ok: true,
    detail:
      cosign.size === 0
        ? "none (optional)"
        : `${cosign.size} set${ids.length > 0 ? `; compare with your own: ${ids.join(", ")}` : ""}`,
  });
  return out;
}

/** The id a client pins: the first 16 hex of sha256 over the key's SPKI DER (as the lane computes it). */
function cosignKeyId(pem: string): string {
  const der = createPublicKey(pem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

const checkOutput = z.array(check);

function sub(ctx: OpContext, name: string): OpContext {
  return { ...ctx, stepUp: { action: name, target: ctx.stepUp?.target } };
}

/** An error from one step, naming what was applied before it. Never includes an input value. */
function partial(e: unknown, step: string, applied: string[]): OpError {
  const code = e instanceof OpError ? e.code : "unavailable";
  const why = e instanceof OpError ? e.message : "an unexpected error";
  return new OpError(
    code,
    `${step} failed (${why}); applied before it: ${applied.length ? applied.join(", ") : "nothing"}. Applying the same plan again is safe.`,
    { reason: "partial_apply", failed: step, applied },
  );
}

const planInput = planSchema.describe("The setup plan, exactly as shown to the approver.");

export const releaseSetupPropose = defineOp({
  name: "release_setup_propose",
  summary: "Propose a project's whole release setup for a person to approve in the browser.",
  description:
    "Validates a release setup PLAN for this project (pinned repo, signing key, publish targets, " +
    "co-signing keys, and the NAMES of the secrets a person must enter) with the same checks as the " +
    "single lane operations, and returns its `plan_digest` and a short-lived " +
    "`approval_path`: a link, relative to the instance, that opens the plan in the web app. " +
    "NOTHING is applied and nothing is written to the lane: a person opens the link, reviews the " +
    "plan, types any credential values there and confirms with ONE passkey step-up bound to the " +
    "plan's digest. This operation takes no secret value and no agent can apply a plan. The plan " +
    "expires after 30 minutes. Compare `plan_digest` with the one the approval page shows.",
  input: z.object({
    repo: planFields.repo,
    signing: planFields.signing,
    targets: planFields.targets.default([]),
    cosign_keys: planFields.cosign_keys.default([]),
    secrets: planFields.secrets.default([]),
  }),
  output: z.object({
    plan_digest: z.string(),
    approval_path: z.string(),
    expires_at: z.string(),
  }),
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/release-setup/propose" },
  logOmitFields: ["cosign_keys"],
  async handler(ctx, i) {
    if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    const project = await getProject(ctx.db, { orgId: ctx.scope.orgId }, ctx.scope.projectId);
    if (!org || !project) throw new OpError("not_found", "org or project not found");
    const now = ctx.now();
    const plan = planSchema.parse({
      version: 1,
      org: org.slug,
      project: project.slug,
      expires_at: now + PLAN_TTL_MS,
      ...i,
    });
    validatePlan(plan, now);
    await validateSigning(plan);
    const digest = planDigest(plan);
    const frag = Buffer.from(JSON.stringify(plan), "utf8").toString("base64url");
    return {
      plan_digest: digest,
      approval_path: `/${org.slug}/-/release-lane/setup#digest=${digest}&plan=${frag}`,
      expires_at: new Date(plan.expires_at).toISOString(),
    };
  },
});

const statusOutput = z.object({
  lane: z.enum(["ok", "not_configured", "unreachable"]),
  ready: z.boolean(),
  checks: checkOutput,
  pinned_repo: z.string().nullable(),
  signing_key: z.string().nullable(),
  keyid: z.string().nullable(),
  config_version: z.int(),
  targets: z.array(
    z.object({
      key: z.string(),
      kind: z.string(),
      vault_name: z.string().nullable(),
      has_credential: z.boolean(),
    }),
  ),
  cosign_keys: z.array(z.object({ name: z.string(), key_id: z.string() })),
});

function statusOf(facts: Facts): z.infer<typeof statusOutput> {
  const checks = checksFor(facts, undefined, facts.key_exists);
  return {
    lane: facts.lane,
    ready: checks.every((c) => c.ok),
    checks,
    pinned_repo: facts.pinned_repo,
    signing_key: facts.signing_key,
    keyid: facts.keyid,
    config_version: facts.config_version,
    targets: facts.targets.map((t) => ({
      key: t.key,
      kind: t.kind,
      vault_name: typeof t.settings.vault_name === "string" ? t.settings.vault_name : null,
      has_credential: t.has_credential === true,
    })),
    cosign_keys: facts.cosign_keys,
  };
}

export const releaseSetupStatus = defineOp({
  name: "release_setup_status",
  summary:
    "Whether a project's release setup is ready: key, pin, targets, credentials, co-signing.",
  description:
    "Reports the project's release readiness from the release lane's own file and the project's " +
    "signing settings: whether the lane process answers, the signing key is set and held by the " +
    "lane (with its key id), the repository is pinned, each publish target has its credential set " +
    "or not, and which co-signing keys are set. Read-only; it never returns a secret, only " +
    "whether one is set. Over REST and MCP.",
  input: z.object({}),
  output: statusOutput,
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "GET", path: "/release-setup/status" },
  async handler(ctx) {
    if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
    return statusOf(
      await laneFacts(ctx, { orgId: ctx.scope.orgId, projectId: ctx.scope.projectId }),
    );
  },
});

export const releaseSetupReview = defineOp({
  name: "release_setup_review",
  summary: "Dry-run a release setup plan: validate it and report what would be ready.",
  description:
    "Validates a setup plan with the same checks the apply makes and reports the readiness it " +
    "would leave (lane process, signing key, pin, credentials, co-signing keys), the plan's " +
    "digest, and whether the caller has a passkey enrolled as an approver in this org (so the " +
    "page can ask to enrol before the first write). Writes nothing. A signed-in owner's web " +
    "session only (the operator org's owners may read any org). Not an MCP tool.",
  input: z.object({ ...scopeFields, plan: planInput }),
  output: z.object({
    plan_digest: z.string(),
    ready: z.boolean(),
    checks: checkOutput,
    approver_passkey: z.boolean(),
    config_version: z.int(),
  }),
  effect: "read",
  auth: { type: "token", minRole: "owner" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/release-lane/setup/review" },
  mcp: false,
  async handler(ctx, i) {
    const scope = await resolveLaneTarget(ctx.db, i);
    const plan = samePlan(i);
    validatePlan(plan, ctx.now());
    await validateSigning(plan);
    const facts = await laneFacts(ctx, scope);
    let keyExists = facts.key_exists;
    if (plan.signing) {
      keyExists =
        facts.lane === "ok" &&
        ((await laneKeyOf(ctx, scope.orgId, plan.signing.key_name)) !== null ||
          plan.signing.create_key);
    }
    const checks = checksFor(facts, plan, keyExists);
    let passkey = false;
    if (ctx.principal.kind === "session") {
      passkey = (await stepUpKeys(ctx.db, ctx.scope.orgId, ctx.principal.id)).keys.length > 0;
    }
    checks.push({
      name: "approver passkey",
      ok: passkey,
      detail: passkey
        ? "you have a passkey enrolled as an approver in this org"
        : "you need an approver passkey in this org to confirm: enrol one first",
    });
    return {
      plan_digest: planDigest(plan),
      ready: checks.every((c) => c.ok),
      checks,
      approver_passkey: passkey,
      config_version: facts.config_version,
    };
  },
});

/** The plan of an input, which must name the same org and project as the call does. */
function samePlan(i: { target_org: string; target_project: string; plan: SetupPlan }): SetupPlan {
  if (i.plan.org !== i.target_org || i.plan.project !== i.target_project) {
    throw new OpError("invalid_input", "the plan is for another org or project");
  }
  return i.plan;
}

export const releaseSetupApply = defineOp({
  name: "release_setup_apply",
  summary: "Apply a reviewed release setup plan with one passkey step-up bound to its digest.",
  description:
    "Applies a whole setup plan to the release lane: pin the repo, create the signing key (when " +
    "asked and absent) and set the project's signing policy, declare the targets, set the " +
    "co-signing keys, then store the credentials, in that order. `plan_digest` must equal the " +
    "digest of `plan`, and the step-up is bound to this op and the exact input (plan, digest and " +
    "the digest of each secret value), so a plan other than the one the person saw cannot be " +
    "applied with it. Everything is validated, and the lane reached, before the first write; a " +
    "failure after that reports which steps were applied (`partial_apply`), and applying the " +
    "plan again is safe. `secret_values` holds one value per name in `plan.secrets`, typed by the " +
    "person on the page; it is write-only, bound in the step-up by digest (`secret_values_sha256`, " +
    "one per name: sha256 of `turntable.step_up.secret.v1`, NUL, `secret_values.<name>`, NUL, the " +
    "value). " +
    stepUpNote +
    "Audited with the plan, never a value. Not an MCP tool.",
  input: z.object({
    ...scopeFields,
    plan: planInput,
    plan_digest: z.string().regex(/^[0-9a-f]{64}$/),
    secret_values: z
      .record(z.string().min(1).max(128), z.string().min(1).max(16_384))
      .describe("name -> value, one per name in the plan's `secrets`. Send in the body only."),
  }),
  output: z.object({
    applied: z.array(z.string()),
    keyid: z.string().nullable().describe("The signing key's id, to record out of band."),
    config_version: version,
  }),
  effect: "write",
  auth: { type: "token", minRole: "owner" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/release-lane/setup/apply" },
  mcp: false,
  outsideTransaction: true,
  secretInputFields: ["secret_values"],
  auditDetail: (o) => ({ applied: o.applied, keyid: o.keyid }),
  async handler(ctx, i) {
    requireStepUp(ctx, "release_setup_apply");
    const scope = await resolveLaneTarget(ctx.db, i);
    const plan = samePlan(i);
    if (planDigest(plan) !== i.plan_digest) {
      throw new OpError("invalid_input", "the plan does not match its digest", {
        reason: "digest_mismatch",
      });
    }
    validatePlan(plan, ctx.now());
    await validateSigning(plan);
    const given = Object.keys(i.secret_values).sort();
    const wanted = [...plan.secrets].sort();
    if (given.length !== wanted.length || given.some((n, ix) => n !== wanted[ix])) {
      throw new OpError("invalid_input", "send exactly one value for each secret the plan names");
    }
    // Before any write: the lane answers, and what the plan relies on exists.
    const facts = await laneFacts(ctx, scope);
    if (facts.lane !== "ok") {
      throw new OpError(
        "unavailable",
        facts.lane === "not_configured"
          ? "the release lane is not configured on this instance"
          : "the release lane could not be reached",
        { reason: facts.lane === "not_configured" ? "lane_not_configured" : "lane_unreachable" },
      );
    }
    let keyBefore: { keyid: string } | null = null;
    if (plan.signing) {
      keyBefore = await laneKeyOf(ctx, scope.orgId, plan.signing.key_name);
      if (!keyBefore && !plan.signing.create_key) {
        throw new OpError(
          "invalid_input",
          `the lane holds no key named ${plan.signing.key_name}: have the plan create it`,
        );
      }
    }
    const known = new Set<string>(
      facts.targets.flatMap((t) =>
        typeof t.settings.vault_name === "string" ? [t.settings.vault_name] : [],
      ),
    );
    for (const t of plan.targets) if (t.secret) known.add(t.secret);
    for (const n of plan.secrets) {
      if (!known.has(n)) {
        throw new OpError("invalid_input", `no publish target uses the secret ${n}: declare it`);
      }
    }

    const base = { target_org: i.target_org, target_project: i.target_project };
    const applied: string[] = [];
    const step = async (
      label: string,
      op: { name: string; handler: (c: OpContext, i: never) => Promise<unknown> },
      input: Record<string, unknown>,
    ): Promise<void> => {
      try {
        await op.handler(sub(ctx, op.name), input as never);
      } catch (e) {
        throw partial(e, label, applied);
      }
      applied.push(label);
    };
    let keyid = keyBefore?.keyid ?? null;
    if (plan.repo !== undefined)
      await step("pin repo", releasePinRepo, { ...base, repo: plan.repo });
    if (plan.signing) {
      if (!keyBefore) {
        try {
          const made = (await releaseInitKey.handler(sub(ctx, releaseInitKey.name), {
            target_org: i.target_org,
            name: plan.signing.key_name,
          })) as { keyid: string };
          keyid = made.keyid;
        } catch (e) {
          throw partial(e, "create signing key", applied);
        }
        applied.push("create signing key");
      }
      await step("set signing policy", releaseSetProjectSigning, {
        ...base,
        signing_key: `builtin:${plan.signing.key_name}`,
        ...(plan.signing.environment === undefined
          ? {}
          : { signing_environment: plan.signing.environment }),
        ...(plan.signing.release_refs === undefined
          ? {}
          : { release_refs: plan.signing.release_refs }),
      });
    }
    for (const t of plan.targets)
      await step(`target ${t.key}`, releasePublishTargetSet, { ...base, ...t });
    for (const k of plan.cosign_keys)
      await step(`co-signing key ${k.name}`, releaseCosignKeySet, { ...base, ...k });
    for (const n of plan.secrets) {
      await step(`secret ${n}`, releaseSecretSet, { ...base, name: n, value: i.secret_values[n]! });
    }
    const after = await laneFacts(ctx, scope);
    return { applied, keyid, config_version: after.config_version };
  },
});
