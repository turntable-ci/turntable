// Vault secrets from the org settings page (#660). Each write runs the passkey step-up first: the
// server issues a challenge bound to this exact input, the person's own passkey signs it, and the
// write carries the assertion. The value never goes into the challenge: its digest does, the same
// digest the server computes from the value it then receives.
import type { TurntableApi } from "@/api/client";
import type { SecretAction, SecretScope, StepUpProof } from "@/api/types";
import { proofFrom } from "@/lib/api-tokens";
import { secretDigest, type Signer } from "@/lib/release-lane";

export type SecretWrite =
  | { action: "set_secret"; scope: SecretScope; value: string; destinations?: string[] }
  | { action: "rotate_secret"; scope: SecretScope; value: string; overlapSeconds: number }
  | { action: "delete_secret"; scope: SecretScope };

/** The scope fields of a vault write, snake_case as the ops take them; empty ones are left out. */
export function secretScopeInput(s: SecretScope): Record<string, string> {
  return {
    name: s.name,
    ...(s.project ? { project: s.project } : {}),
    ...(s.environment ? { environment: s.environment } : {}),
    ...(s.refPattern ? { ref_pattern: s.refPattern } : {}),
  };
}

/** Exactly what the op is called with (`org` aside), value included. */
export function secretOpInput(w: SecretWrite): Record<string, unknown> {
  const scope = secretScopeInput(w.scope);
  if (w.action === "delete_secret") return scope;
  if (w.action === "rotate_secret") {
    return { ...scope, value: w.value, overlap_seconds: w.overlapSeconds };
  }
  return {
    ...scope,
    value: w.value,
    ...(w.destinations && w.destinations.length > 0 ? { destinations: w.destinations } : {}),
  };
}

/** What the challenge binds: the op input with the value replaced by its digest. */
export async function secretChallengeInput(w: SecretWrite): Promise<Record<string, unknown>> {
  const input = secretOpInput(w);
  if (typeof input.value !== "string") return input;
  const { value, ...rest } = input;
  return { ...rest, value_sha256: await secretDigest("value", value as string) };
}

/**
 * Runs one vault write behind its step-up. Resolves when the server accepted it; rejects with the
 * server's refusal or the ceremony's failure.
 */
export async function runSecretWrite(
  api: TurntableApi,
  sign: Signer,
  w: SecretWrite,
): Promise<{ warnings: string[] }> {
  const action: SecretAction = w.action;
  const c = await api.stepUpChallenge({ action, input: await secretChallengeInput(w) });
  const key = c.passkeys[0];
  if (!key) throw new Error("No passkey of yours is enrolled to confirm this.");
  const stepUp: StepUpProof = proofFrom(
    c,
    await sign({ challenge: c.challenge, rpId: c.rpId, passkeyId: key.passkeyId }),
  );
  if (w.action === "set_secret") {
    const r = await api.setSecret({
      ...w.scope,
      value: w.value,
      ...(w.destinations ? { destinations: w.destinations } : {}),
      stepUp,
    });
    return { warnings: r.warnings };
  }
  if (w.action === "rotate_secret") {
    await api.rotateSecret({
      ...w.scope,
      value: w.value,
      overlapSeconds: w.overlapSeconds,
      stepUp,
    });
    return { warnings: [] };
  }
  await api.deleteSecret({ ...w.scope, stepUp });
  return { warnings: [] };
}
