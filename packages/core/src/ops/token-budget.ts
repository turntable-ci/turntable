import { chargeTokenRuns, tokenChainBudgets, tokenSandboxUsage } from "../db/repos";
import type { OpContext } from "./define";
import { OpError } from "./errors";

/**
 * A token's own budgets (#739), charged for one run start: sandbox minutes are measured, then one
 * run is charged in a single conditional update, so two starts at the cap cannot both pass.
 * Returns the charges to give back (`refundTokenRuns`) if the run never starts; none for a
 * principal that is not a token. Throws `rate_limited` at a cap.
 */
export async function chargeTokenBudgets(
  ctx: OpContext,
): Promise<{ id: string; windowStart: number }[]> {
  const budgetTokenId = ctx.principal.kind === "token" ? ctx.principal.id : undefined;
  if (budgetTokenId !== undefined) {
    const now = ctx.now();
    // The token and every token above it (a child counts against its creators' budgets too).
    const chain = await tokenChainBudgets(ctx.db, ctx.scope.orgId, budgetTokenId);
    for (const tok of chain) {
      if (tok.maxSandboxMinutesPerDay === null) continue;
      const used = await tokenSandboxUsage(ctx.db, ctx.scope, tok.id, now);
      if (used.minutes >= tok.maxSandboxMinutesPerDay) {
        throw new OpError(
          "rate_limited",
          `token budget reached: ${Math.floor(used.minutes)} of ${tok.maxSandboxMinutesPerDay} sandbox minutes used in the last 24 hours; resets at ${new Date(used.resetAt(tok.maxSandboxMinutesPerDay)).toISOString()}`,
        );
      }
    }
    // Org-scoped lookup: an org-wide token has no project, and the principal is already
    // authenticated, so a project filter would skip the charge for it.
    const charge = await chargeTokenRuns(ctx.db, { orgId: ctx.scope.orgId }, budgetTokenId, now);
    if (!charge.ok) {
      const secs = Math.max(1, Math.ceil((charge.resetAt - now) / 1000));
      throw new OpError(
        "rate_limited",
        `token budget reached: ${charge.max} runs per hour; resets at ${new Date(charge.resetAt).toISOString()} (in ${secs}s)`,
      );
    }
    return charge.charges;
  }
  return [];
}
