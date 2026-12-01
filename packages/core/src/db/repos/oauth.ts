// MCP OAuth (#795): registered clients, authorization codes and grants. Like the other repo
// modules this is part of the only code that names tenant tables. Secrets (codes, refresh
// tokens, access tokens) arrive here as hashes: nothing in this file can read one back.
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
} from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import type { AgentRole } from "../schema";
import { ulid } from "../ulid";

export type OauthClient = typeof s.oauthClients.$inferSelect;
export type OauthCode = typeof s.oauthCodes.$inferSelect;
export type OauthGrant = typeof s.oauthGrants.$inferSelect;

/** Registered clients an instance holds at most; unused ones are pruned first. */
export const MAX_OAUTH_CLIENTS = 5000;
/** A client with no grant, or whose grants all ended (expired or revoked), is dropped after this long. */
export const UNUSED_CLIENT_MS = 24 * 3_600_000;
/** Grants whose bookkeeping rows one write prunes at most. */
const PRUNE_BATCH = 100;

type Tx = Parameters<Parameters<Db["run"]>[0]>[0];

/** Runs a repo call inside one transaction: every write here is all-or-nothing. */
const txRun = <T>(
  db: Db,
  fn: Parameters<Db["run"]>[0] extends (h: infer H) => Promise<unknown>
    ? (h: H) => Promise<T>
    : never,
): Promise<T> => db.transaction((tx) => tx.run(fn));

/** Deletes clients with their codes and any ended grants (and the grant bookkeeping rows). */
async function deleteClients(h: Tx, ids: string[]): Promise<void> {
  for (const id of ids) {
    const grants = await h.orm
      .select({ id: s.oauthGrants.id })
      .from(s.oauthGrants)
      .where(eq(s.oauthGrants.clientId, id));
    const grantIds = grants.map((g) => g.id);
    if (grantIds.length > 0) {
      // The map is the only way to find the revoked access tokens refresh rotation and
      // revocation left behind, so collect them before it goes.
      const tokens = await h.orm
        .select({ id: s.oauthGrantTokens.tokenId })
        .from(s.oauthGrantTokens)
        .where(inArray(s.oauthGrantTokens.grantId, grantIds));
      await h.orm.delete(s.oauthSpentRefresh).where(inArray(s.oauthSpentRefresh.grantId, grantIds));
      await h.orm.delete(s.oauthGrantTokens).where(inArray(s.oauthGrantTokens.grantId, grantIds));
      const tokenIds = tokens.map((t) => t.id);
      if (tokenIds.length > 0) {
        await h.orm
          .delete(s.apiTokens)
          .where(and(inArray(s.apiTokens.id, tokenIds), isNotNull(s.apiTokens.revokedAt)));
      }
      await h.orm.delete(s.oauthGrants).where(inArray(s.oauthGrants.id, grantIds));
    }
    await h.orm.delete(s.oauthCodes).where(eq(s.oauthCodes.clientId, id));
    await h.orm.delete(s.oauthClients).where(eq(s.oauthClients.id, id));
  }
}

/** Registers a public client, or returns undefined when the instance is at its cap. */
export function registerOauthClient(
  db: Db,
  input: { name: string; redirectUris: string[]; now: number },
): Promise<OauthClient | undefined> {
  return txRun(db, async (h) => {
    // Prune idle clients: no grant at all and older than the window, or every grant ended
    // (expired or revoked) more than the window ago. The filter runs in SQL before the limit, so
    // clients in use never crowd idle ones out of the batch.
    const cutoff = input.now - UNUSED_CLIENT_MS;
    const stale = await h.orm
      .select({ id: s.oauthClients.id })
      .from(s.oauthClients)
      .where(
        and(
          lt(s.oauthClients.createdAt, cutoff),
          // An unexpired authorization code is activity: the client is mid-consent.
          notExists(
            h.orm
              .select({ one: s.oauthCodes.id })
              .from(s.oauthCodes)
              .where(
                and(
                  eq(s.oauthCodes.clientId, s.oauthClients.id),
                  gt(s.oauthCodes.expiresAt, input.now),
                ),
              ),
          ),
          notExists(
            h.orm
              .select({ one: s.oauthGrants.id })
              .from(s.oauthGrants)
              .where(
                and(
                  eq(s.oauthGrants.clientId, s.oauthClients.id),
                  // A grant ended at the earlier of its expiry and its revocation. It still
                  // blocks pruning when that moment is inside the window or ahead.
                  gte(s.oauthGrants.expiresAt, cutoff),
                  or(isNull(s.oauthGrants.revokedAt), gte(s.oauthGrants.revokedAt, cutoff)),
                ),
              ),
          ),
        ),
      )
      .limit(PRUNE_BATCH * 2);
    await deleteClients(
      h,
      stale.map((c) => c.id),
    );
    const [n] = await h.orm.select({ n: count() }).from(s.oauthClients);
    if ((n?.n ?? 0) >= MAX_OAUTH_CLIENTS) {
      // Full: make room by dropping the oldest clients with no live grant, so one address that
      // fills the registry (even with clients it consented to itself) cannot keep everyone else
      // out. A client with a grant that is neither expired nor revoked stays.
      const room = (n?.n ?? 0) - MAX_OAUTH_CLIENTS + 1;
      const idle = await h.orm
        .select({ id: s.oauthClients.id })
        .from(s.oauthClients)
        .where(
          notExists(
            h.orm
              .select({ one: s.oauthGrants.id })
              .from(s.oauthGrants)
              .where(
                and(
                  eq(s.oauthGrants.clientId, s.oauthClients.id),
                  isNull(s.oauthGrants.revokedAt),
                  gt(s.oauthGrants.expiresAt, input.now),
                ),
              ),
          ),
        )
        .orderBy(asc(s.oauthClients.createdAt), asc(s.oauthClients.id))
        .limit(room);
      if (idle.length < room) return undefined;
      await deleteClients(
        h,
        idle.map((c) => c.id),
      );
    }
    const row = {
      id: `ttc_${ulid().toLowerCase()}`,
      name: input.name,
      redirectUris: JSON.stringify(input.redirectUris),
      createdAt: input.now,
    };
    await h.orm.insert(s.oauthClients).values(row);
    return row;
  });
}

export function getOauthClient(db: Db, id: string): Promise<OauthClient | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select()
      .from(s.oauthClients)
      .where(eq(s.oauthClients.id, id))
      .limit(1);
    return row;
  });
}

export function insertOauthCode(
  db: Db,
  input: {
    codeHash: string;
    orgId: string;
    projectId: string | null;
    clientId: string;
    userId: string;
    role: AgentRole;
    redirectUri: string;
    codeChallenge: string;
    now: number;
    expiresAt: number;
  },
): Promise<void> {
  return txRun(db, async (h) => {
    await h.orm.delete(s.oauthCodes).where(lt(s.oauthCodes.expiresAt, input.now - 86_400_000));
    await h.orm.insert(s.oauthCodes).values({
      id: input.codeHash,
      orgId: input.orgId,
      projectId: input.projectId,
      clientId: input.clientId,
      userId: input.userId,
      role: input.role,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      createdAt: input.now,
      expiresAt: input.expiresAt,
    });
  });
}

/**
 * Drops the bookkeeping of grants past their absolute expiry: spent refresh hashes, the
 * grant-to-token map and the revoked access tokens refresh rotation left behind. An expired
 * grant can no longer be refreshed, so a replay of one of its hashes fails anyway.
 */
async function pruneExpiredGrants(h: Tx, now: number): Promise<void> {
  const rows = await h.orm
    .selectDistinct({ id: s.oauthGrantTokens.grantId })
    .from(s.oauthGrantTokens)
    .innerJoin(s.oauthGrants, eq(s.oauthGrants.id, s.oauthGrantTokens.grantId))
    .where(lt(s.oauthGrants.expiresAt, now))
    .limit(PRUNE_BATCH);
  const grantIds = rows.map((r) => r.id);
  if (grantIds.length === 0) return;
  const tokens = await h.orm
    .select({ id: s.oauthGrantTokens.tokenId })
    .from(s.oauthGrantTokens)
    .where(inArray(s.oauthGrantTokens.grantId, grantIds));
  await h.orm.delete(s.oauthSpentRefresh).where(inArray(s.oauthSpentRefresh.grantId, grantIds));
  await h.orm.delete(s.oauthGrantTokens).where(inArray(s.oauthGrantTokens.grantId, grantIds));
  const ids = tokens.map((t) => t.id);
  if (ids.length > 0) {
    await h.orm
      .delete(s.apiTokens)
      .where(and(inArray(s.apiTokens.id, ids), isNotNull(s.apiTokens.revokedAt)));
  }
}

export type CodeExchange = { ok: true; grantId: string } | { ok: false; reason: "invalid_grant" };

/**
 * Spends a code and, when it checks out, mints the grant and its first access token in ONE
 * transaction. The code is spent BEFORE the client, redirect URI and PKCE checks, so a wrong
 * verifier burns it (no guessing). A code presented twice revokes the grant it produced.
 */
export function exchangeOauthCode(
  db: Db,
  input: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    now: number;
    /** True when the PKCE verifier matches the stored challenge. */
    verify: (codeChallenge: string) => boolean;
    /** Whether the person's CURRENT org role still allows the code's role. */
    roleOk: (memberRole: string, tokenRole: string) => boolean;
    accessHash: string;
    accessExpiresAt: number;
    refreshHash: string;
    grantExpiresAt: number;
    tokenName: string;
  },
): Promise<CodeExchange> {
  return txRun(db, async (h) => {
    const [code] = await h.orm
      .select()
      .from(s.oauthCodes)
      .where(eq(s.oauthCodes.id, input.codeHash))
      .limit(1);
    if (!code) return { ok: false, reason: "invalid_grant" };
    const spent = await h.orm
      .update(s.oauthCodes)
      .set({ usedAt: input.now })
      .where(
        and(
          eq(s.oauthCodes.id, input.codeHash),
          isNull(s.oauthCodes.usedAt),
          gt(s.oauthCodes.expiresAt, input.now),
        ),
      )
      .returning({ id: s.oauthCodes.id });
    if (spent.length !== 1) {
      // Replay: whatever this code produced is revoked.
      if (code.usedAt !== null) await revokeGrantRows(h, { codeId: code.id }, input.now);
      return { ok: false, reason: "invalid_grant" };
    }
    if (
      code.clientId !== input.clientId ||
      code.redirectUri !== input.redirectUri ||
      !input.verify(code.codeChallenge)
    ) {
      return { ok: false, reason: "invalid_grant" };
    }
    // Consent was minutes ago: a person removed or demoted since gets no token.
    const [member] = await h.orm
      .select({ role: s.orgMembers.role })
      .from(s.orgMembers)
      .where(and(eq(s.orgMembers.orgId, code.orgId), eq(s.orgMembers.userId, code.userId)))
      .limit(1);
    if (!member || !input.roleOk(member.role, code.role)) {
      return { ok: false, reason: "invalid_grant" };
    }
    await pruneExpiredGrants(h, input.now);
    const tokenId = ulid();
    await h.orm.insert(s.apiTokens).values({
      id: tokenId,
      orgId: code.orgId,
      projectId: code.projectId,
      name: input.tokenName,
      role: code.role,
      kind: "agent",
      tokenHash: input.accessHash,
      createdBy: `oauth:${code.userId}`,
      createdAt: input.now,
      expiresAt: input.accessExpiresAt,
    });
    const grantId = ulid();
    await h.orm.insert(s.oauthGrants).values({
      id: grantId,
      orgId: code.orgId,
      clientId: code.clientId,
      userId: code.userId,
      role: code.role,
      codeId: code.id,
      tokenId,
      refreshHash: input.refreshHash,
      createdAt: input.now,
      expiresAt: input.grantExpiresAt,
    });
    await h.orm.insert(s.oauthGrantTokens).values({ tokenId, grantId, orgId: code.orgId });
    return { ok: true, grantId };
  });
}

/** Revokes matching grants and their current access tokens. Returns how many grants it ended. */
async function revokeGrantRows(
  h: Tx,
  by: { codeId: string } | { grantId: string } | { tokenId: string },
  now: number,
): Promise<number> {
  const where =
    "codeId" in by
      ? eq(s.oauthGrants.codeId, by.codeId)
      : "grantId" in by
        ? eq(s.oauthGrants.id, by.grantId)
        : inArray(
            s.oauthGrants.id,
            h.orm
              .select({ id: s.oauthGrantTokens.grantId })
              .from(s.oauthGrantTokens)
              .where(eq(s.oauthGrantTokens.tokenId, by.tokenId)),
          );
  const grants = await h.orm
    .update(s.oauthGrants)
    .set({ revokedAt: now })
    .where(and(where, isNull(s.oauthGrants.revokedAt)))
    .returning({ tokenId: s.oauthGrants.tokenId, orgId: s.oauthGrants.orgId });
  for (const g of grants) {
    await h.orm
      .update(s.apiTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(s.apiTokens.id, g.tokenId),
          eq(s.apiTokens.orgId, g.orgId),
          isNull(s.apiTokens.revokedAt),
        ),
      );
  }
  return grants.length;
}

export type RefreshResult =
  | { ok: true; grantId: string; scope: { orgId: string; projectId: string | null } }
  | { ok: false; reason: "invalid_grant" };

/**
 * Rotates a refresh token. The presented hash must be the grant's CURRENT one and the grant live
 * and unexpired, and its access token must not have been revoked (revoking the token in the UI
 * ends the grant). The new access token replaces the old, which is revoked. Presenting ANY
 * spent refresh token again is a replay: the whole grant is revoked.
 */
export function rotateOauthRefresh(
  db: Db,
  input: {
    refreshHash: string;
    clientId: string;
    now: number;
    newRefreshHash: string;
    /** Whether the person's CURRENT org role still allows the token's role. */
    roleOk: (memberRole: string, tokenRole: string) => boolean;
    accessHash: string;
    accessExpiresAt: number;
    tokenName: string;
  },
): Promise<RefreshResult> {
  return txRun(db, async (h) => {
    await pruneExpiredGrants(h, input.now);
    // Any spent refresh token of any generation is a replay: the whole grant ends.
    const [spent] = await h.orm
      .select({ grantId: s.oauthSpentRefresh.grantId })
      .from(s.oauthSpentRefresh)
      .where(eq(s.oauthSpentRefresh.hash, input.refreshHash))
      .limit(1);
    if (spent) {
      const [owner] = await h.orm
        .select({ clientId: s.oauthGrants.clientId })
        .from(s.oauthGrants)
        .where(eq(s.oauthGrants.id, spent.grantId))
        .limit(1);
      if (owner?.clientId === input.clientId) {
        await revokeGrantRows(h, { grantId: spent.grantId }, input.now);
      }
      return { ok: false, reason: "invalid_grant" };
    }
    const [g] = await h.orm
      .select()
      .from(s.oauthGrants)
      .where(eq(s.oauthGrants.refreshHash, input.refreshHash))
      .limit(1);
    if (!g || g.clientId !== input.clientId) return { ok: false, reason: "invalid_grant" };
    if (g.revokedAt !== null || g.expiresAt <= input.now)
      return { ok: false, reason: "invalid_grant" };
    const [old] = await h.orm
      .select()
      .from(s.apiTokens)
      .where(and(eq(s.apiTokens.id, g.tokenId), eq(s.apiTokens.orgId, g.orgId)))
      .limit(1);
    if (!old || old.revokedAt !== null) {
      // The person revoked the token: the grant ends with it.
      await revokeGrantRows(h, { grantId: g.id }, input.now);
      return { ok: false, reason: "invalid_grant" };
    }
    // The role is held as of consent: a person demoted since cannot refresh above their role.
    const [member] = await h.orm
      .select({ role: s.orgMembers.role })
      .from(s.orgMembers)
      .where(and(eq(s.orgMembers.orgId, g.orgId), eq(s.orgMembers.userId, g.userId)))
      .limit(1);
    if (!member || !input.roleOk(member.role, old.role)) {
      await revokeGrantRows(h, { grantId: g.id }, input.now);
      return { ok: false, reason: "invalid_grant" };
    }
    const claimed = await h.orm
      .update(s.oauthGrants)
      .set({ refreshHash: input.newRefreshHash })
      .where(and(eq(s.oauthGrants.id, g.id), eq(s.oauthGrants.refreshHash, input.refreshHash)))
      .returning({ id: s.oauthGrants.id });
    if (claimed.length !== 1) {
      // A concurrent presentation of the same token won the claim: that is a replay.
      await revokeGrantRows(h, { grantId: g.id }, input.now);
      return { ok: false, reason: "invalid_grant" };
    }
    await h.orm
      .insert(s.oauthSpentRefresh)
      .values({ hash: input.refreshHash, grantId: g.id, orgId: g.orgId });
    const tokenId = ulid();
    await h.orm.insert(s.oauthGrantTokens).values({ tokenId, grantId: g.id, orgId: g.orgId });
    await h.orm.insert(s.apiTokens).values({
      id: tokenId,
      orgId: g.orgId,
      projectId: old.projectId,
      name: input.tokenName,
      role: old.role,
      kind: "agent",
      tokenHash: input.accessHash,
      createdBy: `oauth:${g.userId}`,
      createdAt: input.now,
      expiresAt: Math.min(input.accessExpiresAt, g.expiresAt),
    });
    await h.orm.update(s.oauthGrants).set({ tokenId }).where(eq(s.oauthGrants.id, g.id));
    await h.orm
      .update(s.apiTokens)
      .set({ revokedAt: input.now })
      .where(and(eq(s.apiTokens.id, old.id), isNull(s.apiTokens.revokedAt)));
    return { ok: true, grantId: g.id, scope: { orgId: g.orgId, projectId: old.projectId } };
  });
}

/** Ends the grant that owns an access token (the token is revoked by the caller). */
export function revokeOauthGrantByToken(db: Db, tokenId: string, now: number): Promise<number> {
  return txRun(db, (h) => revokeGrantRows(h, { tokenId }, now));
}
