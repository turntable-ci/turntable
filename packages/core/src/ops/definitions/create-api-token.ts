import { z } from "zod";
import {
  appendEvent,
  countActiveChildTokens,
  findApiTokenById,
  getOrgById,
  insertApiToken,
  lockOrgTokens,
  tokenLineage,
  tokenSubtree,
} from "../../db/repos";
import { AGENT_ROLES, TOKEN_KINDS } from "../../db/schema";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { principalLabel } from "../principal";
import { roleSatisfies } from "../roles";
import { assertMintable, generateToken, hashToken } from "../tokens";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const DEFAULT_EXPIRES_IN_DAYS = 90;

/** A token may have at most this many active children (a leaked token cannot fan out without bound). */
export const MAX_ACTIVE_CHILD_TOKENS = 20;
/**
 * A delegated token may itself mint, but its children may not: at most 2 token-minted levels.
 * Counted over LIVE ancestors only (a revoked or expired creator ends the lineage), so a chain of
 * rotations never runs out of depth.
 */
export const MAX_MINTER_DEPTH = 1;
/**
 * Live tokens allowed across the whole STORED lineage of an original root (the first ancestor not
 * minted by a token), whatever was revoked in between: self-revoking never resets it.
 */
export const MAX_ACTIVE_LINEAGE_TOKENS = 50;

export const createApiToken = defineOp({
  name: "create_api_token",
  // Credential minting stays a REST act: a token must never be minted into an agent's context.
  mcp: false,
  summary: "Create an agent token, scoped to the org or one project. Shown once.",
  description:
    "Creates a bearer token with a role (reader, operator or release_operator), scoped to the " +
    "org or to one project (pass project). The secret is returned once in `token` and cannot be " +
    "read again: only its hash is stored. Tokens expire after expires_in_days (default 90, max " +
    "365) or after expires_in_minutes (5 to 1440, for a short-lived per-run token); give at most one of the two. A request whose expiry would pass the calling token's is refused, not clamped. Callable by an org admin (in-process), by a signed-in admin or owner on the web with a fresh passkey step-up for exactly this request (`step_up`, see `session_step_up_challenge`; the token's role is at most theirs and an agent token is at most operator), or by a bearer token of role operator or above " +
    "in its own org, which can never escalate: the new token's role is at most the caller's, " +
    "its scope is the caller's or narrower (an org-wide token may mint a project-scoped one, " +
    "never the reverse or another project), and it expires no later than the caller does. " +
    "`kind` is `agent` (default: an MCP client or script) or `person` (a human's own token); " +
    "an agent token may mint only agent tokens, with a role of at most operator. A token may have at most 20 active children, a delegated token's own children may not mint (depth limit), and one original root's whole lineage may hold at most 50 live delegated tokens, revoked or expired ones not counted (each a conflict; depth counts live ancestors only, so rotation works). Revoking a token does not revoke what it minted unless the revoker is an admin or asks for `cascade` (see `revoke_api_token`). Fixed at mint " +
    "time. Projects that set untrusted_run_approval to `no_agents` (the default) refuse agent " +
    "tokens as run approvers, so mint a person token only for a human. Writes and is audited " +
    "(the audit entry names the minting token), and emits an `org.token_minted` event. Not an " +
    "MCP tool: credential minting is a REST act. Grant the least role and the narrowest scope " +
    "that works. Optional budgets (`max_runs_per_hour`, `max_sandbox_minutes_per_day`) cap what the token may start: `run_dispatch` refuses past them with the reset time (sandbox minutes are a soft cap, measured at dispatch; `rerun` is not budgeted). A child token inherits its parent's budgets and cannot raise them. Fixed at mint time.",
  input: z.object({
    name: z.string().min(1).max(80).describe("A label, e.g. the agent or pipeline that uses it."),
    role: z.enum(AGENT_ROLES).describe("reader: read-only. operator: also cancel and rerun."),
    kind: z
      .enum(TOKEN_KINDS)
      .default("agent")
      .describe("agent: an MCP client or script. person: a human's own token. Fixed at mint."),
    expires_in_days: z
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe("Lifetime in days (default 90). Not with expires_in_minutes."),
    expires_in_minutes: z
      .int()
      .min(5)
      .max(1440)
      .optional()
      .describe("Lifetime in minutes, 5 to 1440. Not with expires_in_days."),
    max_runs_per_hour: z
      .int()
      .min(1)
      .max(10_000)
      .optional()
      .describe("Budget: runs the token may start per hour. Omit for none."),
    max_sandbox_minutes_per_day: z
      .int()
      .min(1)
      .max(1_000_000)
      .optional()
      .describe(
        "Budget: sandbox minutes, over 24 hours, of runs the token started. Omit for none.",
      ),
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    role: z.enum(AGENT_ROLES),
    kind: z.enum(TOKEN_KINDS),
    org: z.string().describe("Org slug."),
    project_id: z.string().nullable().describe("Set when the token is scoped to one project."),
    expires_at: z.string(),
    max_runs_per_hour: z.int().nullable(),
    max_sandbox_minutes_per_day: z.int().nullable(),
    token: z.string().describe("The secret. Shown once, store it now."),
  }),
  oneTimeSecretFields: ["token"],
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/tokens" },
  async handler(ctx, input) {
    const p = ctx.principal;
    if (ctx.transport === "mcp" || ctx.viaMcp) {
      throw new OpError("forbidden", "create_api_token is not available over MCP");
    }
    if (input.expires_in_days !== undefined && input.expires_in_minutes !== undefined) {
      throw new OpError("invalid_input", "give expires_in_days or expires_in_minutes, not both");
    }
    if (p.kind === "member") {
      // The in-process admin path, as before.
      if (!roleSatisfies(p.role, "admin")) {
        throw new OpError("forbidden", "only org admins can create tokens");
      }
    } else if (p.kind === "session") {
      // A signed-in person mints with a fresh passkey step-up for exactly this request, and only
      // as an admin or owner. The token's role is capped by theirs (assertMintable), and its
      // lifetime counts from now: no token's expiry caps it, so this is how an org whose token
      // lineage is dying gets a fresh root (#455).
      if (ctx.stepUp?.action !== "create_api_token") {
        throw new OpError("forbidden", "minting from a web session needs a passkey step-up");
      }
      if (!roleSatisfies(p.role, "admin")) {
        throw new OpError("forbidden", "only org admins can create tokens");
      }
    } else if (p.kind !== "token") {
      throw new OpError("forbidden", "this principal cannot create tokens");
    }
    // Serialise per org with the revoke path, then check the caller against fresh state.
    await lockOrgTokens(ctx.db, ctx.scope.orgId);
    assertMintable(p, {
      role: input.role,
      projectId: ctx.scope.projectId,
      kind: input.kind,
      stepUp: ctx.stepUp?.action === "create_api_token",
    });
    const lifetimeMs =
      input.expires_in_minutes !== undefined
        ? input.expires_in_minutes * MINUTE_MS
        : (input.expires_in_days ?? DEFAULT_EXPIRES_IN_DAYS) * DAY_MS;
    const expiresAt = ctx.now() + lifetimeMs;
    if (p.kind === "token") {
      const parent = await findApiTokenById(ctx.db, p.id);
      if (!parent || parent.revokedAt !== null || parent.orgId !== ctx.scope.orgId) {
        throw new OpError("forbidden", "the calling token is no longer valid");
      }
      // An OAuth token (an MCP client's own) never mints: credentials are a human act (#795).
      if (parent.createdBy.startsWith("oauth:")) {
        throw new OpError("forbidden", "a token granted through OAuth cannot create tokens");
      }
      const lineage = await tokenLineage(ctx.db, parent, ctx.now());
      if (lineage.tooDeep) {
        throw new OpError("conflict", "this token's mint chain is too deep to mint from");
      }
      if (lineage.depth > MAX_MINTER_DEPTH) {
        throw new OpError(
          "conflict",
          "a token minted by a delegated token cannot mint tokens (delegation depth limit)",
        );
      }
      const now = ctx.now();
      const live = (await tokenSubtree(ctx.db, ctx.scope.orgId, lineage.originalRootId)).filter(
        (t) =>
          t.id !== lineage.originalRootId &&
          t.revokedAt === null &&
          (t.expiresAt === null || t.expiresAt > now),
      );
      if (live.length >= MAX_ACTIVE_LINEAGE_TOKENS) {
        throw new OpError(
          "conflict",
          `a token lineage may have at most ${MAX_ACTIVE_LINEAGE_TOKENS} active delegated tokens: revoke some first`,
        );
      }
      if (
        (await countActiveChildTokens(ctx.db, { orgId: ctx.scope.orgId }, p.id, ctx.now())) >=
        MAX_ACTIVE_CHILD_TOKENS
      ) {
        throw new OpError(
          "conflict",
          `a token may have at most ${MAX_ACTIVE_CHILD_TOKENS} active children: revoke one first`,
        );
      }
      if (parent.expiresAt !== null && expiresAt > parent.expiresAt) {
        throw new OpError(
          "forbidden",
          "a token cannot outlive the token that creates it; ask for a shorter expires_in_days or expires_in_minutes",
        );
      }
    }
    // A child cannot escape its parent's budget (#739): its runs count against its own actor, so
    // an unset budget inherits the parent's and a larger one is refused.
    let maxRunsPerHour = input.max_runs_per_hour;
    let maxSandboxMinutesPerDay = input.max_sandbox_minutes_per_day;
    if (p.kind === "token") {
      const parent = await findApiTokenById(ctx.db, p.id);
      const capped = (name: string, want: number | undefined, cap: number | null | undefined) => {
        if (cap === null || cap === undefined) return want;
        if (want !== undefined && want > cap) {
          throw new OpError("forbidden", `${name} cannot exceed the calling token's (${cap})`);
        }
        return want ?? cap;
      };
      maxRunsPerHour = capped("max_runs_per_hour", maxRunsPerHour, parent?.maxRunsPerHour);
      maxSandboxMinutesPerDay = capped(
        "max_sandbox_minutes_per_day",
        maxSandboxMinutesPerDay,
        parent?.maxSandboxMinutesPerDay,
      );
    }
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    if (!org) throw new OpError("not_found", "org not found");
    const secret = generateToken();
    const row = await insertApiToken(ctx.db, ctx.scope, {
      name: input.name,
      role: input.role,
      kind: input.kind,
      tokenHash: hashToken(secret),
      createdBy: principalLabel(ctx.principal),
      expiresAt,
      maxRunsPerHour,
      maxSandboxMinutesPerDay,
    });
    await appendEvent(
      ctx.db,
      { orgId: ctx.scope.orgId },
      {
        type: "org.token_minted",
        payload: {
          token_id: row.id,
          parent_id: p.kind === "token" ? p.id : null,
          by: principalLabel(p),
          role: input.role,
          kind: input.kind,
          project_id: row.projectId,
          expires_at: new Date(expiresAt).toISOString(),
        },
      },
    );
    return {
      id: row.id,
      name: row.name,
      role: input.role,
      kind: input.kind,
      org: org.slug,
      project_id: row.projectId,
      expires_at: new Date(expiresAt).toISOString(),
      max_runs_per_hour: row.maxRunsPerHour,
      max_sandbox_minutes_per_day: row.maxSandboxMinutesPerDay,
      token: secret,
    };
  },
});
