// The release lane's configuration from an org owner's browser (#541). Each write runs
// the passkey step-up first: ask the server for a challenge bound to this exact input, sign it with
// the person's own passkey, then send the input with the assertion. A secret value never goes into
// the challenge: its digest does, so the device and the challenge request never see the value.
import type { TurntableApi } from "@/api/client";
import type { LaneAction, LaneSetupPlan, StepUpProof, WebAuthnSignature } from "@/api/types";

/** What `release_secret_set` binds in place of the value: sha256 hex of a fixed prefix, field and value. */
export async function secretDigest(field: string, value: string): Promise<string> {
  const bytes = new TextEncoder().encode(`turntable.step_up.secret.v1\0${field}\0${value}`);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A key id (hex sha256 of the SPKI DER) as colon-separated upper-case pairs, to compare by eye. */
export function fingerprintOf(keyid: string): string {
  return (keyid.toUpperCase().match(/.{1,2}/g) ?? []).join(":");
}

export type Signer = (o: {
  challenge: string;
  rpId: string;
  passkeyId: string;
}) => Promise<WebAuthnSignature>;

/**
 * Runs one lane write behind its step-up. `input` is exactly what the op takes (snake_case); for
 * `release_secret_set` it holds `value`, which is replaced by its digest in the challenge.
 * Resolves with the op's answer; rejects with the server's refusal or the ceremony's failure.
 */
export async function runLaneWrite(
  api: TurntableApi,
  sign: Signer,
  action: LaneAction,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const asked: Record<string, unknown> = { ...input };
  if (action === "release_secret_set") {
    asked.value_sha256 = await secretDigest("value", String(input.value ?? ""));
    delete asked.value;
  }
  if (action === "release_setup_apply") {
    // One digest per credential, qualified by the field: the values never go into the challenge.
    const values = (input.secret_values ?? {}) as Record<string, string>;
    const digests: Record<string, string> = {};
    for (const [n, v] of Object.entries(values))
      digests[n] = await secretDigest(`secret_values.${n}`, v);
    asked.secret_values_sha256 = digests;
    delete asked.secret_values;
  }
  const c = await api.stepUpChallenge({ action, input: asked });
  const key = c.passkeys[0];
  if (!key) throw new Error("No passkey of yours is enrolled to confirm this.");
  const sig = await sign({ challenge: c.challenge, rpId: c.rpId, passkeyId: key.passkeyId });
  const stepUp: StepUpProof = {
    id: c.id,
    approver: key.approver,
    signature: {
      credential_id: sig.credential_id,
      client_data_json: sig.client_data_json,
      authenticator_data: sig.authenticator_data,
      signature: sig.signature,
    },
  };
  return api.laneWrite({ action, input, stepUp });
}

/** Splits comma or newline separated text into trimmed, non-empty items. */
export function listOf(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter((x) => x !== "");
}

/** Who sees the page: an owner of the org it is scoped to. The server enforces it either way. */
export function canConfigureLane(who: { role: string } | undefined): boolean {
  return who?.role === "owner";
}

/** The input of `release_set_project_signing` from the form's text fields. */
export function signingInput(f: {
  targetOrg: string;
  targetProject: string;
  signingKey: string;
  environment: string;
  refs: string;
}): Record<string, unknown> {
  return {
    target_org: f.targetOrg.trim(),
    target_project: f.targetProject.trim(),
    signing_key: f.signingKey.trim(),
    ...(f.environment.trim() ? { signing_environment: f.environment.trim() } : {}),
    ...(listOf(f.refs).length > 0 ? { release_refs: listOf(f.refs) } : {}),
  };
}

/** The input of `release_cosign_key_set` from the form's text fields. */
export function cosignKeyInput(f: {
  targetOrg: string;
  targetProject: string;
  name: string;
  publicKeyPem: string;
  signs: string;
  outputName: string;
  manifestBinaries: boolean;
}): Record<string, unknown> {
  return {
    target_org: f.targetOrg.trim(),
    target_project: f.targetProject.trim(),
    name: f.name.trim(),
    public_key_pem: f.publicKeyPem.trim(),
    signs: f.signs.trim(),
    output_name: f.outputName.trim(),
    format: "detached-der-p256-sha256",
    ...(f.manifestBinaries ? { manifest_binaries: true } : {}),
  };
}

/** The input of `release_publish_target_set` from the form: only the fields its kind takes. */
export function targetInput(f: {
  targetOrg: string;
  targetProject: string;
  key: string;
  kind: "npm" | "github-release" | "oci-image";
  fields: Record<string, string>;
  acceptLongLived: boolean;
}): Record<string, unknown> {
  const t = (k: string): string => (f.fields[k] ?? "").trim();
  const out: Record<string, unknown> = {
    target_org: f.targetOrg.trim(),
    target_project: f.targetProject.trim(),
    key: f.key.trim(),
    kind: f.kind,
  };
  const put = (k: string): void => {
    if (t(k)) out[k] = t(k);
  };
  if (f.kind === "npm") {
    for (const k of ["package", "artifact", "secret", "tag", "access"]) put(k);
    out.accept_long_lived_token = f.acceptLongLived;
  } else if (f.kind === "github-release") {
    if (listOf(f.fields.assets ?? "").length > 0) out.assets = listOf(f.fields.assets ?? "");
    if (listOf(f.fields.asset_artifacts ?? "").length > 0)
      out.asset_artifacts = listOf(f.fields.asset_artifacts ?? "");
    put("provenance_asset");
  } else {
    for (const k of ["registry", "repository", "manifest", "username", "secret", "realm_host"]) {
      put(k);
    }
    if (listOf(f.fields.tags ?? "").length > 0) out.tags = listOf(f.fields.tags ?? "");
  }
  return out;
}

/** How long a plan built in the browser can be applied. */
const PLAN_MINUTES = 20;

/** The wizard's answers, as the form holds them (text). */
export type SetupDraft = {
  repo: string;
  keyName: string;
  createKey: boolean;
  environment: string;
  refs: string;
  targets: {
    key: string;
    kind: "npm" | "github-release" | "oci-image";
    fields: Record<string, string>;
    acceptLongLived: boolean;
  }[];
  cosign: {
    name: string;
    publicKeyPem: string;
    signs: string;
    outputName: string;
    manifestBinaries: boolean;
  }[];
};

/** The lane secret NAMES a set of targets uses (npm and oci-image name one): what step 4 asks values for. */
export function credentialNames(targets: SetupDraft["targets"]): string[] {
  const names = targets.map((t) => (t.fields.secret ?? "").trim()).filter((n) => n !== "");
  return [...new Set(names)];
}

/** The plan the wizard's answers make. Org and project are the page's own, never typed. */
export function planFromDraft(
  d: SetupDraft,
  scope: { org: string; project: string },
  now: number,
): LaneSetupPlan {
  const targets = d.targets.map((t) => {
    const {
      target_org: _o,
      target_project: _p,
      ...rest
    } = targetInput({
      targetOrg: scope.org,
      targetProject: scope.project,
      key: t.key,
      kind: t.kind,
      fields: t.fields,
      acceptLongLived: t.acceptLongLived,
    });
    return rest;
  });
  const cosign_keys = d.cosign.map((k) => {
    const {
      target_org: _o,
      target_project: _p,
      ...rest
    } = cosignKeyInput({
      targetOrg: scope.org,
      targetProject: scope.project,
      name: k.name,
      publicKeyPem: k.publicKeyPem,
      signs: k.signs,
      outputName: k.outputName,
      manifestBinaries: k.manifestBinaries,
    });
    return rest;
  });
  const refs = listOf(d.refs);
  return {
    version: 1,
    org: scope.org,
    project: scope.project,
    expires_at: now + PLAN_MINUTES * 60_000,
    ...(d.repo.trim() ? { repo: d.repo.trim() } : {}),
    ...(d.keyName.trim()
      ? {
          signing: {
            key_name: d.keyName.trim(),
            create_key: d.createKey,
            ...(d.environment.trim() ? { environment: d.environment.trim() } : {}),
            ...(refs.length > 0 ? { release_refs: refs } : {}),
          },
        }
      : {}),
    targets,
    cosign_keys,
    secrets: credentialNames(d.targets),
  };
}

/**
 * The plan in an approval link's fragment (`#digest=<hex>&plan=<base64url JSON>`), which an agent's
 * `release_setup_propose` returned. The server judges it again on review and apply: this only reads it.
 */
export function planFromFragment(
  hash: string,
): { plan: LaneSetupPlan; digest: string | null } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const raw = params.get("plan");
  if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const plan = JSON.parse(json) as LaneSetupPlan;
    if (plan?.version !== 1 || typeof plan.org !== "string" || typeof plan.project !== "string") {
      return null;
    }
    return { plan, digest: params.get("digest") };
  } catch {
    return null;
  }
}

/** What `release_setup_apply` takes: the plan, its digest and one typed value per named secret. */
export function setupApplyInput(
  plan: LaneSetupPlan,
  planDigest: string,
  values: Record<string, string>,
): Record<string, unknown> {
  return {
    target_org: plan.org,
    target_project: plan.project,
    plan,
    plan_digest: planDigest,
    secret_values: values,
  };
}
