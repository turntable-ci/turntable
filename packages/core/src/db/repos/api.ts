// Repos for agent access (tokens, audit) and the read queries behind the operations registry.
// Like index.ts, this is part of the only code allowed to name tenant tables.
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notLike,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "..";
import { DIALECT } from "../dialect";
import * as s from "../schema";
import type { AgentRole, JobState, TokenKind } from "../schema";
import { type ProjectSetup, projectSetup } from "../../ops/project-setup";
import { TRY_PLAN_PREFIX } from "../../run/try-run";
import { ulid } from "../ulid";
import { asBigint } from "../sql-dialect";
import { logStoreFor } from "../../logstore/registry";
import { readableLogKey } from "./index";
import { type Scope, scoped } from "./scope";

export type ApiToken = typeof s.apiTokens.$inferSelect;

// ---- tokens ----

const TOKEN_COLS = { orgId: s.apiTokens.orgId, projectId: s.apiTokens.projectId };

/**
 * Serialises token minting and revoking of one org for the rest of the transaction (#437), so a
 * count of active tokens cannot go stale between the check and the write. Take it first in the
 * transaction. On Postgres it is a transaction-scoped advisory lock (a waiter holds an older
 * snapshot, so SERIALIZABLE re-runs it against the winner). SQLite's write transactions are
 * already exclusive, so it is a no-op there, and outside a transaction there is nothing to hold.
 */
export function lockOrgTokens(db: Db, orgId: string): Promise<void> {
  if (DIALECT !== "pg") return Promise.resolve();
  return db.run(async (h) => {
    const orm = h.orm as unknown as { execute(q: unknown): Promise<unknown> };
    await orm.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`tokens:${orgId}`}, 0))`);
  });
}

/** Stores a token by hash. `scope.projectId` narrows it to one project; absent means the org. */
export function insertApiToken(
  db: Db,
  scope: Scope,
  input: {
    name: string;
    role: AgentRole;
    /** Absent means `agent`: a token is only a person's when it was minted as one. */
    kind?: TokenKind | undefined;
    tokenHash: string;
    createdBy: string;
    expiresAt?: number | undefined;
    /** Optional budgets (#739); absent means none. */
    maxRunsPerHour?: number | undefined;
    maxSandboxMinutesPerDay?: number | undefined;
  },
): Promise<ApiToken> {
  return db.run(async (h) => {
    const id = ulid();
    await h.orm.insert(s.apiTokens).values({
      id,
      orgId: scope.orgId,
      projectId: scope.projectId ?? null,
      name: input.name,
      role: input.role,
      kind: input.kind ?? "agent",
      tokenHash: input.tokenHash,
      createdBy: input.createdBy,
      expiresAt: input.expiresAt ?? null,
      maxRunsPerHour: input.maxRunsPerHour ?? null,
      maxSandboxMinutesPerDay: input.maxSandboxMinutesPerDay ?? null,
    });
    const [row] = await h.orm
      .select()
      .from(s.apiTokens)
      .where(scoped(scope, TOKEN_COLS, eq(s.apiTokens.id, id)))
      .limit(1);
    return row!;
  });
}

/**
 * Authentication lookup: resolves a token hash to its row. Intentionally unscoped (the caller
 * has no tenant yet; the token IS the proof of one). Revoked and expired tokens are the
 * caller's check, so it can report them distinctly in the audit trail.
 */
export function findApiTokenByHash(db: Db, tokenHash: string): Promise<ApiToken | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select()
      .from(s.apiTokens)
      .where(eq(s.apiTokens.tokenHash, tokenHash))
      .limit(1);
    return row;
  });
}

/** How many tokens of the org are usable at `now`: not revoked, not expired. Project-scoped ones count. */
export function countActiveApiTokens(db: Db, scope: Scope, now: number): Promise<number> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({ n: sql<number>`count(*)` })
      .from(s.apiTokens)
      .where(
        scoped(
          scope,
          TOKEN_COLS,
          isNull(s.apiTokens.revokedAt),
          or(isNull(s.apiTokens.expiresAt), gt(s.apiTokens.expiresAt, now)),
        ),
      );
    return Number(row?.n ?? 0);
  });
}

/** Tokens of an org (or one project), newest first. Never includes the secret; the hash is not selected out. */
export function listApiTokens(db: Db, scope: Scope): Promise<ApiToken[]> {
  return db.run((h) =>
    h.orm.select().from(s.apiTokens).where(scoped(scope, TOKEN_COLS)).orderBy(desc(s.apiTokens.id)),
  );
}

/**
 * CLI only: finds a token by id across orgs. The caller is the local operator holding the data
 * directory, the trust root; no network path may use this.
 */
export function findApiTokenById(db: Db, id: string): Promise<ApiToken | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm.select().from(s.apiTokens).where(eq(s.apiTokens.id, id)).limit(1);
    return row;
  });
}

export function touchApiToken(db: Db, scope: Scope, id: string, at: number): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .update(s.apiTokens)
      .set({ lastUsedAt: at })
      .where(scoped(scope, TOKEN_COLS, eq(s.apiTokens.id, id)));
  });
}

/**
 * The org's token history, revoked and expired rows included (#367): whether it ever had a token,
 * and when the last of them stopped being usable (each token's earlier end, revoked or expired;
 * the latest over all). `lastEnd` is null while a token has no end yet, so only call it for an org
 * with no active token. Derived from existing rows: no extra column.
 */
export function orgTokenHistory(
  db: Db,
  scope: Scope,
): Promise<{ everHad: boolean; lastEnd: number | null }> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ revokedAt: s.apiTokens.revokedAt, expiresAt: s.apiTokens.expiresAt })
      .from(s.apiTokens)
      .where(scoped(scope, TOKEN_COLS));
    let lastEnd: number | null = null;
    for (const r of rows) {
      const ends = [r.revokedAt, r.expiresAt].filter((x): x is number => x !== null);
      if (ends.length === 0) continue;
      const end = Math.min(...ends);
      if (lastEnd === null || end > lastEnd) lastEnd = end;
    }
    return { everHad: rows.length > 0, lastEnd };
  });
}

type RevokedListener = (tokenId: string) => void;
const revokedListeners = new Set<RevokedListener>();

/**
 * Subscribes to "a token was revoked by this process", fired after the revoking transaction
 * commits. The realtime server closes that token's open sockets on it. In-process only: another
 * process revoking in the same database is not seen, which the sockets' periodic re-check covers.
 */
export function onApiTokenRevoked(listener: RevokedListener): () => void {
  revokedListeners.add(listener);
  return () => revokedListeners.delete(listener);
}

// ---- token lineage (#437) ----
// A token minted by another token records `createdBy = "token:<parentId>"` (only create_api_token
// writes that prefix, from the authenticated principal; every other minting path writes `cli:`,
// `bootstrap:`, `instance:`, `member:` or a test label), so the parent link needs no column.

/** The parent token id a row was minted by, or null for a root token. */
export function parentTokenId(row: { createdBy: string }): string | null {
  return row.createdBy.startsWith("token:") ? row.createdBy.slice("token:".length) : null;
}

/** The hardest bound on a stored mint chain: a token deeper than this cannot be walked or minted from. */
export const MAX_STORED_CHAIN_DEPTH = 64;

/**
 * The lineage of a token (#437). `depth` counts LIVE token-minted ancestors only: the walk for it
 * stops at the first revoked or expired ancestor, so a rotation (mint the successor, self-revoke)
 * starts a fresh live chain and repeated rotation never runs out of depth. `originalRootId` is the
 * top of the STORED `createdBy` chain (the first ancestor not minted by a token), whatever was
 * revoked in between, so self-revoking never resets the lineage a cap is counted against.
 * `tooDeep` is set when the stored chain passes MAX_STORED_CHAIN_DEPTH (the caller refuses).
 * Call under `lockOrgTokens`.
 */
export async function tokenLineage(
  db: Db,
  row: ApiToken,
  now: number,
): Promise<{ depth: number; originalRootId: string; tooDeep: boolean }> {
  let cur = row;
  let depth = 0;
  let liveChain = true;
  for (let steps = 0; ; steps++) {
    const parentId = parentTokenId(cur);
    if (parentId === null) return { depth, originalRootId: cur.id, tooDeep: false };
    if (steps >= MAX_STORED_CHAIN_DEPTH) return { depth, originalRootId: cur.id, tooDeep: true };
    const parent = await findApiTokenById(db, parentId);
    if (!parent || parent.orgId !== row.orgId) {
      return { depth, originalRootId: cur.id, tooDeep: false };
    }
    if (parent.revokedAt !== null || (parent.expiresAt !== null && parent.expiresAt <= now)) {
      liveChain = false;
    }
    if (liveChain) depth += 1;
    cur = parent;
  }
}

/** Tokens minted by `parentId` that are neither revoked nor expired. */
export function countActiveChildTokens(
  db: Db,
  scope: Scope,
  parentId: string,
  now: number,
): Promise<number> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select({ n: sql<number>`count(*)` })
      .from(s.apiTokens)
      .where(
        scoped(
          scope,
          TOKEN_COLS,
          eq(s.apiTokens.createdBy, `token:${parentId}`),
          isNull(s.apiTokens.revokedAt),
          or(isNull(s.apiTokens.expiresAt), gt(s.apiTokens.expiresAt, now)),
        ),
      );
    return Number(row?.n ?? 0);
  });
}

/** A token and every token it minted, transitively (the root first), revoked or not. */
export function tokenSubtree(db: Db, orgId: string, rootId: string): Promise<ApiToken[]> {
  return db.run(async (h) => {
    const all = await h.orm.select().from(s.apiTokens).where(scoped({ orgId }, TOKEN_COLS));
    const byParent = new Map<string, ApiToken[]>();
    for (const t of all) {
      const p = parentTokenId(t);
      if (p !== null) byParent.set(p, [...(byParent.get(p) ?? []), t]);
    }
    const out: ApiToken[] = [];
    const seen = new Set<string>([rootId]);
    const root = all.find((t) => t.id === rootId);
    if (!root) return out;
    const queue = [root];
    while (queue.length > 0) {
      const t = queue.shift()!;
      out.push(t);
      for (const c of byParent.get(t.id) ?? []) {
        if (!seen.has(c.id)) {
          seen.add(c.id);
          queue.push(c);
        }
      }
    }
    return out;
  });
}

/** Revokes a token. Returns false when it is not in scope or was already revoked. */
export function revokeApiToken(db: Db, scope: Scope, id: string, at: number): Promise<boolean> {
  return db.run(async (h) => {
    const rows = await h.orm
      .update(s.apiTokens)
      .set({ revokedAt: at })
      .where(scoped(scope, TOKEN_COLS, eq(s.apiTokens.id, id), isNull(s.apiTokens.revokedAt)))
      .returning({ id: s.apiTokens.id });
    if (rows.length > 0) {
      h.afterCommit(() => {
        for (const l of revokedListeners) l(id);
      });
    }
    return rows.length > 0;
  });
}

/** One token by id, within a scope: the principal asking about itself. */
export function getApiToken(db: Db, scope: Scope, id: string): Promise<ApiToken | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select()
      .from(s.apiTokens)
      .where(scoped(scope, TOKEN_COLS, eq(s.apiTokens.id, id)))
      .limit(1);
    return row;
  });
}

export function getOrgById(db: Db, id: string) {
  return db.run(async (h) => {
    const [org] = await h.orm.select().from(s.orgs).where(eq(s.orgs.id, id)).limit(1);
    return org;
  });
}

// ---- audit ----

// ---- read queries for operations ----

const RUN_COLS = { orgId: s.runs.orgId, projectId: s.runs.projectId };

export type RunRow = typeof s.runs.$inferSelect & { projectSlug: string };

export type RunFilter = {
  /** Branch name; matches `ref` as given or as `refs/heads/<branch>`. */
  branch?: string | undefined;
  sha?: string | undefined;
  event?: string | undefined;
  state?: JobState | undefined;
  /** Epoch ms; runs created at or after. */
  since?: number | undefined;
  /** Return runs with an id below this (ids sort by creation). */
  beforeId?: string | undefined;
  /**
   * The actor label of the caller. Patch try runs (#737) are left out of every list except for
   * the actor that started them; absent, none are listed.
   */
  viewer?: string | undefined;
  limit: number;
};

const notTryRun = (): SQL =>
  or(isNull(s.runs.plan), notLike(s.runs.plan, `${TRY_PLAN_PREFIX}%`)) as SQL;

function tryRunsVisibleTo(viewer: string | undefined): SQL {
  const notTry = notTryRun();
  return viewer === undefined ? notTry : (or(notTry, eq(s.runs.actor, viewer)) as SQL);
}

/** Newest first. Fetches `limit` rows; the caller asks for one extra to detect a next page. */
export function queryRuns(db: Db, scope: Scope, f: RunFilter): Promise<RunRow[]> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ run: s.runs, projectSlug: s.projects.slug })
      .from(s.runs)
      .innerJoin(
        s.projects,
        and(eq(s.projects.id, s.runs.projectId), eq(s.projects.orgId, s.runs.orgId)),
      )
      .where(
        scoped(
          scope,
          RUN_COLS,
          f.branch === undefined
            ? undefined
            : inArray(s.runs.ref, [f.branch, `refs/heads/${f.branch}`]),
          f.sha === undefined ? undefined : eq(s.runs.sha, f.sha),
          f.event === undefined ? undefined : eq(s.runs.event, f.event),
          f.state === undefined ? undefined : eq(s.runs.status, f.state),
          f.since === undefined ? undefined : gte(s.runs.createdAt, f.since),
          // A patch try run is listed only for the principal that started it (#737).
          tryRunsVisibleTo(f.viewer),
          f.beforeId === undefined ? undefined : lt(s.runs.id, f.beforeId),
        ),
      )
      .orderBy(desc(s.runs.id))
      .limit(f.limit);
    return rows.map((r) => ({ ...r.run, projectSlug: r.projectSlug }));
  });
}

/** Records the checked-out commit's tree on the run, once (the first checkout wins). */
export function setRunTree(db: Db, scope: Scope, runId: string, tree: string): Promise<void> {
  return db.run(async (h) => {
    await h.orm
      .update(s.runs)
      .set({ tree })
      .where(scoped(scope, RUN_COLS, eq(s.runs.id, runId), isNull(s.runs.tree)));
  });
}

/** The tree sha recorded on any run of this commit, or undefined when none checked out. */
export async function treeOfSha(db: Db, scope: Scope, sha: string): Promise<string | undefined> {
  return db.run(async (h) => {
    const [r] = await h.orm
      .select({ tree: s.runs.tree })
      .from(s.runs)
      .where(
        scoped(scope, RUN_COLS, eq(s.runs.sha, sha), sql`${s.runs.tree} is not null`, notTryRun()),
      )
      .orderBy(desc(s.runs.id))
      .limit(1);
    return r?.tree ?? undefined;
  });
}

/** True when the scope has at least one green run with a recorded tree (a cheap pre-check). */
export async function hasGreenTreeRun(db: Db, scope: Scope): Promise<boolean> {
  return db.run(async (h) => {
    const [r] = await h.orm
      .select({ id: s.runs.id })
      .from(s.runs)
      .where(
        scoped(
          scope,
          RUN_COLS,
          eq(s.runs.status, "success"),
          sql`${s.runs.tree} is not null`,
          notTryRun(),
        ),
      )
      .limit(1);
    return r !== undefined;
  });
}

/** Finished green (success) runs whose commit has this tree, newest first, other shas only. */
export function greenRunsByTree(
  db: Db,
  scope: Scope,
  tree: string,
  exceptSha: string,
  cap = 50,
): Promise<RunRow[]> {
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ run: s.runs, projectSlug: s.projects.slug })
      .from(s.runs)
      .innerJoin(
        s.projects,
        and(eq(s.projects.id, s.runs.projectId), eq(s.projects.orgId, s.runs.orgId)),
      )
      .where(
        scoped(
          scope,
          RUN_COLS,
          eq(s.runs.tree, tree),
          eq(s.runs.status, "success"),
          sql`${s.runs.sha} is not null and ${s.runs.sha} <> ${exceptSha}`,
          notTryRun(),
        ),
      )
      .orderBy(desc(s.runs.id))
      .limit(cap);
    return rows.map((r) => ({ ...r.run, projectSlug: r.projectSlug }));
  });
}

export async function getRunRow(db: Db, scope: Scope, id: string): Promise<RunRow | undefined> {
  return db.run(async (h) => {
    const [r] = await h.orm
      .select({ run: s.runs, projectSlug: s.projects.slug })
      .from(s.runs)
      .innerJoin(
        s.projects,
        and(eq(s.projects.id, s.runs.projectId), eq(s.projects.orgId, s.runs.orgId)),
      )
      .where(scoped(scope, RUN_COLS, eq(s.runs.id, id)))
      .limit(1);
    return r ? { ...r.run, projectSlug: r.projectSlug } : undefined;
  });
}

/** All attempts of all jobs of a run, in job then attempt order. */
export function listRunAttempts(db: Db, scope: Scope, runId: string) {
  return db.run((h) =>
    h.orm
      .select({ attempt: s.jobAttempts })
      .from(s.jobAttempts)
      .innerJoin(s.jobs, eq(s.jobs.id, s.jobAttempts.jobId))
      .where(
        scoped(
          scope,
          { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
          eq(s.jobs.runId, runId),
          eq(s.jobs.orgId, s.jobAttempts.orgId),
        ),
      )
      .orderBy(asc(s.jobs.id), asc(s.jobAttempts.attempt))
      .then((rows) => rows.map((r) => r.attempt)),
  );
}

/** Runs for a commit, newest first, capped. Optionally one project. */
export function runsForSha(db: Db, scope: Scope, sha: string, cap = 200): Promise<RunRow[]> {
  return queryRuns(db, scope, { sha, limit: cap });
}

export type RunJobRow = {
  id: string;
  runId: string;
  projectId: string;
  name: string;
  matrix: string | null;
  state: JobState;
  /** Newest attempt number; 0 when the job never started an attempt. */
  attempt: number;
  /** The newest attempt's error class; null when none or none recorded. */
  errorClass: string | null;
  /** True when the newest attempt has a forge check run stored: the check reached the forge. */
  posted: boolean;
};

/** Jobs of the given runs (oldest first), each with its newest attempt number. */
export function jobsForRuns(db: Db, scope: Scope, runIds: readonly string[]): Promise<RunJobRow[]> {
  if (runIds.length === 0) return Promise.resolve([]);
  return db.run(async (h) => {
    const rows = await h.orm
      .select({
        id: s.jobs.id,
        runId: s.jobs.runId,
        projectId: s.jobs.projectId,
        name: s.jobs.name,
        matrix: s.jobs.matrix,
        state: s.jobs.state,
        attempt: sql<
          number | string | null
        >`(select max(${s.jobAttempts.attempt}) from ${s.jobAttempts} where ${s.jobAttempts.jobId} = ${s.jobs.id})`,
      })
      .from(s.jobs)
      .where(
        scoped(
          scope,
          { orgId: s.jobs.orgId, projectId: s.jobs.projectId },
          inArray(s.jobs.runId, [...runIds]),
        ),
      )
      .orderBy(asc(s.jobs.id));
    // Newest attempt's error class per job: a separate read, since a correlated subquery here
    // loses its table qualifiers (drizzle drops them in a single-table select).
    const latest = new Map<string, string | null>();
    const postedBy = new Map<string, boolean>();
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 500) {
      const atts = await h.orm
        .select({
          jobId: s.jobAttempts.jobId,
          errorClass: s.jobAttempts.errorClass,
          checkRunId: s.jobAttempts.checkRunId,
        })
        .from(s.jobAttempts)
        .where(
          scoped(
            scope,
            { orgId: s.jobAttempts.orgId, projectId: s.jobAttempts.projectId },
            inArray(s.jobAttempts.jobId, ids.slice(i, i + 500)),
          ),
        )
        .orderBy(asc(s.jobAttempts.attempt));
      for (const a of atts) {
        latest.set(a.jobId, a.errorClass);
        postedBy.set(a.jobId, a.checkRunId !== null);
      }
    }
    return rows.map((r) => ({
      id: r.id,
      runId: r.runId,
      projectId: r.projectId,
      name: r.name,
      matrix: r.matrix,
      state: r.state as JobState,
      attempt: Number(r.attempt ?? 0),
      errorClass: latest.get(r.id) ?? null,
      posted: postedBy.get(r.id) ?? false,
    }));
  });
}

/** Total bytes of an attempt's log (0 when none or out of scope). */
export function logSize(db: Db, scope: Scope, attemptId: string): Promise<number> {
  return db
    .run((h) => readableLogKey(h, scope, attemptId))
    .then(async (key) => (key ? (await logStoreFor(db).stat(key)).size : 0));
}

/**
 * Bytes `[from, to)` of an attempt's log, assembled from the chunks that overlap the range.
 * Gaps (chunks not yet arrived) are skipped, so the result may be shorter than asked.
 */
export function readLogRange(
  db: Db,
  scope: Scope,
  attemptId: string,
  from: number,
  to: number,
): Promise<Buffer> {
  if (to <= from) return Promise.resolve(Buffer.alloc(0));
  return db
    .run((h) => readableLogKey(h, scope, attemptId))
    .then((key) => (key ? logStoreFor(db).range(key, from, to) : Buffer.alloc(0)));
}

// ---- projects ----

export type ProjectWithRepos = {
  id: string;
  slug: string;
  name: string;
  repos: { forge: string; owner: string; repo: string }[];
  /** The OIDC audiences the project's jobs may mint for, or null when any audience is allowed. */
  oidcAudiences: string[] | null;
  /** Derived: see `projectSetup`. */
  setup: ProjectSetup;
  /** Had a binding that the installation's access loss removed, and has none now (#577). */
  noAccess: boolean;
};

function parseAudiences(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : [];
  } catch {
    return [];
  }
}

/** Projects in scope (a project-narrowed scope lists only that project), by id, with bound repos. */
export function queryProjects(
  db: Db,
  scope: Scope,
  opts: {
    afterId?: string | undefined;
    limit: number;
    /** Also return projects that were never set up (`setup: "available"`). */
    includeAvailable?: boolean | undefined;
    /** Slugs of this org's projects that a static poll entry names. */
    staticPollSlugs?: ReadonlySet<string> | undefined;
  },
): Promise<ProjectWithRepos[]> {
  return db.run(async (h) => {
    const BATCH = 200;
    const picked: { row: typeof s.projects.$inferSelect; setup: ProjectSetup }[] = [];
    let after = opts.afterId;
    // Page through the projects in id order and keep what passes: the setup rule lives in one place.
    while (picked.length < opts.limit) {
      const rows = await h.orm
        .select()
        .from(s.projects)
        .where(
          scoped(
            scope,
            { orgId: s.projects.orgId },
            scope.projectId === undefined ? undefined : eq(s.projects.id, scope.projectId),
            after === undefined ? undefined : gt(s.projects.id, after),
          ),
        )
        .orderBy(asc(s.projects.id))
        .limit(BATCH);
      if (rows.length === 0) break;
      const withRuns = new Set(
        (
          await h.orm
            .selectDistinct({ id: s.runs.projectId })
            .from(s.runs)
            .where(
              scoped(
                scope,
                { orgId: s.runs.orgId },
                inArray(
                  s.runs.projectId,
                  rows.map((r) => r.id),
                ),
              ),
            )
        ).map((r) => r.id),
      );
      const bound = await h.orm
        .select({
          projectId: s.projectRepos.projectId,
          installationId: s.projectRepos.installationId,
        })
        .from(s.projectRepos)
        .where(
          scoped(
            scope,
            { orgId: s.projectRepos.orgId },
            inArray(
              s.projectRepos.projectId,
              rows.map((r) => r.id),
            ),
          ),
        );
      const viaInstallation = new Set(
        bound.filter((r) => r.installationId !== null).map((r) => r.projectId),
      );
      for (const row of rows) {
        const setup = projectSetup({
          fromInstallation: viaInstallation.has(row.id),
          ingestConfig: row.ingestConfig,
          inStaticPoll: opts.staticPollSlugs?.has(row.slug) ?? false,
          hasRuns: withRuns.has(row.id),
          added: row.addedAt !== null,
        });
        if (setup === "active" || opts.includeAvailable) picked.push({ row, setup });
        if (picked.length >= opts.limit) break;
      }
      after = rows.at(-1)!.id;
      if (rows.length < BATCH) break;
    }
    if (picked.length === 0) return [];
    const repos = await h.orm
      .select()
      .from(s.projectRepos)
      .where(
        scoped(
          scope,
          { orgId: s.projectRepos.orgId },
          inArray(
            s.projectRepos.projectId,
            picked.map((r) => r.row.id),
          ),
        ),
      )
      .orderBy(asc(s.projectRepos.owner), asc(s.projectRepos.repo));
    return picked.map(({ row: p, setup }) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      oidcAudiences: parseAudiences(p.oidcAudiences),
      setup,
      noAccess: p.unboundAt !== null && !repos.some((r) => r.projectId === p.id),
      repos: repos
        .filter((r) => r.projectId === p.id)
        .map((r) => ({ forge: r.forge, owner: r.owner, repo: r.repo })),
    }));
  });
}

const RUN_WINDOW_MS = 3_600_000;

export type TokenRunCharge =
  | { ok: true; charges: { id: string; windowStart: number }[] }
  | { ok: false; tokenId: string; max: number; resetAt: number };

class ChargeRefused extends Error {
  readonly refusal: Extract<TokenRunCharge, { ok: false }>;
  constructor(refusal: Extract<TokenRunCharge, { ok: false }>) {
    super("token run budget reached");
    this.refusal = refusal;
  }
}

/** One conditional UPDATE: check the cap and take a run in the same statement. */
async function chargeOne(
  h: Db,
  scope: Scope,
  id: string,
  now: number,
): Promise<{ id: string; windowStart: number } | { max: number; resetAt: number } | null> {
  const t = s.apiTokens;
  const expired = sql`(${t.runsWindowStart} is null or ${t.runsWindowStart} <= ${now - RUN_WINDOW_MS})`;
  const [row] = await h.orm
    .select({ max: t.maxRunsPerHour })
    .from(t)
    .where(scoped(scope, TOKEN_COLS, eq(t.id, id)))
    .limit(1);
  if (!row || row.max === null) return null;
  const updated = await h.orm
    .update(t)
    .set({
      runsWindowStart: sql`case when ${expired} then ${asBigint(now)} else ${t.runsWindowStart} end`,
      runsWindowCount: sql`case when ${expired} then 1 else ${t.runsWindowCount} + 1 end`,
    })
    .where(
      scoped(
        scope,
        TOKEN_COLS,
        eq(t.id, id),
        isNotNull(t.maxRunsPerHour),
        sql`(${expired} or ${t.runsWindowCount} < ${t.maxRunsPerHour})`,
      ),
    )
    .returning({ id: t.id, start: t.runsWindowStart });
  if (updated.length > 0) return { id, windowStart: Number(updated[0]!.start) };
  const [cur] = await h.orm
    .select({ start: t.runsWindowStart })
    .from(t)
    .where(scoped(scope, TOKEN_COLS, eq(t.id, id)))
    .limit(1);
  return { max: row.max, resetAt: (cur?.start ?? now) + RUN_WINDOW_MS };
}

/** A token and the tokens above it (the chain of `created_by: token:<id>`), nearest first. */
async function tokenChainRows(
  h: Db,
  orgId: string,
  id: string,
): Promise<{ id: string; maxSandboxMinutesPerDay: number | null }[]> {
  const chain: { id: string; maxSandboxMinutesPerDay: number | null }[] = [];
  let cur: string | null = id;
  while (cur !== null && !chain.some((c) => c.id === cur) && chain.length < 64) {
    const [row]: { createdBy: string; max: number | null }[] = await h.orm
      .select({ createdBy: s.apiTokens.createdBy, max: s.apiTokens.maxSandboxMinutesPerDay })
      .from(s.apiTokens)
      .where(and(eq(s.apiTokens.orgId, orgId), eq(s.apiTokens.id, cur)))
      .limit(1);
    chain.push({ id: cur, maxSandboxMinutesPerDay: row?.max ?? null });
    cur = row?.createdBy.startsWith("token:") ? row.createdBy.slice("token:".length) : null;
  }
  return chain;
}

/** The token and its creators with their sandbox-minute caps (revoked creators included). */
export function tokenChainBudgets(
  db: Db,
  orgId: string,
  id: string,
): Promise<{ id: string; maxSandboxMinutesPerDay: number | null }[]> {
  return db.run((h) => tokenChainRows(h, orgId, id));
}

/**
 * Checks a token's runs-per-hour budget and charges one run (#739). Every budgeted token in its
 * chain of creators is charged too, revoked ones included, in the same transaction: a child
 * inherits its parent's cap but counts on its own row, so without this a parent could mint,
 * use and revoke children to start more runs than its cap. Each charge is one conditional
 * UPDATE (the row is only touched when the window is over or the count is below the cap), so two
 * starts at the cap cannot both pass. If any token in the chain refuses, nothing is charged.
 * A token with no budget is not written. The window is fixed: it opens at the first charge and
 * resets an hour later. When refused, `resetAt` is when the refusing token's window ends.
 */
export async function chargeTokenRuns(
  db: Db,
  scope: Scope,
  id: string,
  now: number,
): Promise<TokenRunCharge> {
  try {
    return await db.transaction(async (tx) => {
      const charges: { id: string; windowStart: number }[] = [];
      for (const { id: tid } of await tokenChainRows(tx, scope.orgId, id)) {
        const r = await chargeOne(tx, { orgId: scope.orgId }, tid, now);
        if (r === null) continue;
        if ("windowStart" in r) charges.push(r);
        else throw new ChargeRefused({ ok: false, tokenId: tid, ...r });
      }
      return { ok: true, charges } as const;
    });
  } catch (err) {
    if (err instanceof ChargeRefused) return err.refusal;
    throw err;
  }
}

/** Gives back charges whose run never started (the dispatch was refused or failed). */
export function refundTokenRuns(
  db: Db,
  scope: Scope,
  charges: { id: string; windowStart: number }[],
): Promise<void> {
  return db.transaction(async (tx) => {
    const t = s.apiTokens;
    for (const c of charges) {
      await tx.orm
        .update(t)
        .set({ runsWindowCount: sql`${t.runsWindowCount} - 1` })
        .where(
          scoped(
            scope,
            TOKEN_COLS,
            eq(t.id, c.id),
            gt(t.runsWindowCount, 0),
            eq(t.runsWindowStart, c.windowStart),
          ),
        );
    }
  });
}
