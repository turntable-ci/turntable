// The API tokens page's logic (#795), apart from the markup so it can be tested without a DOM.
import type { TurntableApi } from "@/api/client";
import type { ApiTokenRow, CreatedApiToken, StepUpChallenge, StepUpProof } from "@/api/types";

export type TokenRole = "reader" | "operator" | "release_operator";

/** Roles the picker offers: release_operator only for a person token minted by an owner or admin. */
export function roleOptions(kind: NewTokenForm["kind"], callerRole: string | null): TokenRole[] {
  const base: TokenRole[] = ["reader", "operator"];
  return kind === "person" && (callerRole === "owner" || callerRole === "admin")
    ? [...base, "release_operator"]
    : base;
}

/** The sentence the passkey tap confirms, naming exactly what is minted. */
export function statement(f: NewTokenForm): string {
  const scope = f.project ? `project ${f.project}` : "the whole org";
  return `Mint a ${f.role} ${f.kind} token named "${f.name.trim()}" for ${scope}, expiring in ${f.expiresInDays} days.`;
}

export type NewTokenForm = {
  name: string;
  role: TokenRole;
  kind: "agent" | "person";
  expiresInDays: number;
  /** A project slug, or empty for the whole org. */
  project: string;
};

/** The op input the passkey confirms: exactly what `create_api_token` is then called with. */
export function createInput(f: NewTokenForm): Record<string, unknown> {
  return {
    name: f.name,
    role: f.role,
    kind: f.kind,
    expires_in_days: f.expiresInDays,
    ...(f.project ? { project: f.project } : {}),
  };
}

/** Why a form cannot be sent, in words for the person; null when it can. */
export function formProblem(f: NewTokenForm): string | null {
  if (f.name.trim().length === 0) return "Give the token a name.";
  if (f.name.length > 80) return "The name is at most 80 characters.";
  if (!Number.isInteger(f.expiresInDays) || f.expiresInDays < 1 || f.expiresInDays > 365) {
    return "Expiry is 1 to 365 days.";
  }
  return null;
}

export const proofFrom = (
  c: StepUpChallenge,
  sig: {
    credential_id: string;
    client_data_json: string;
    authenticator_data: string;
    signature: string;
  },
): StepUpProof => {
  const key = c.passkeys[0];
  if (!key) throw new Error("No passkey of yours is enrolled to confirm this.");
  return {
    id: c.id,
    approver: key.approver,
    signature: {
      credential_id: sig.credential_id,
      client_data_json: sig.client_data_json,
      authenticator_data: sig.authenticator_data,
      signature: sig.signature,
    },
  };
};

/**
 * Confirms with the passkey for exactly this form, then creates the token. The secret is returned
 * to the caller once and nothing here keeps it.
 */
export async function createToken(
  api: Pick<TurntableApi, "createApiToken">,
  f: NewTokenForm,
  confirm: (input: Record<string, unknown>) => Promise<StepUpProof>,
): Promise<CreatedApiToken> {
  const problem = formProblem(f);
  if (problem) throw new Error(problem);
  const stepUp = await confirm(createInput(f));
  return api.createApiToken({
    name: f.name.trim(),
    role: f.role,
    kind: f.kind,
    expiresInDays: f.expiresInDays,
    ...(f.project ? { project: f.project } : {}),
    stepUp,
  });
}

/** Active ones first, then by newest; the server already sorts by newest. */
export const sortTokens = (rows: readonly ApiTokenRow[]): ApiTokenRow[] =>
  [...rows].sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));

/** `oauth:<user>` marks an MCP client's own token; the page labels it. */
export const isOauthToken = (t: ApiTokenRow): boolean => t.createdBy.startsWith("oauth:");
