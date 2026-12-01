// Compute provider rows (#906). Instance-level, not tenant data: no org here, so these take no
// scope. Reached from the provider registry and the instance provider ops only. A row holds a
// credential REFERENCE (a vault secret name), never a value.
import { and, asc, eq, inArray, isNotNull, isNull, or, type SQL } from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import { ulid } from "../ulid";

export type SandboxProviderRow = typeof s.sandboxProviders.$inferSelect;
export type ProviderState = (typeof s.PROVIDER_STATES)[number];

/** The name of the row the environment or TOML provider becomes at boot. */
export const DEFAULT_PROVIDER_NAME = "default";

/**
 * The registry key and the name an attempt records for a row: an instance row's name, or for an
 * org's own row `org.<org id>.<name>`. A `.` is outside a row name, so the two never collide.
 */
export const providerKey = (row: { orgId: string | null; name: string }): string =>
  row.orgId ? `org.${row.orgId}.${row.name}` : row.name;

/** The org an `org.<id>.<name>` key names, or undefined for an instance row's key. */
export function orgOfProviderKey(key: string): string | undefined {
  const m = /^org\.([^.]+)\./.exec(key);
  return m?.[1];
}

/** The rows an org may see: the instance rows (callers filter by availability) and its own. */
const inScope = (orgId: string | null): SQL =>
  orgId === null ? isNull(s.sandboxProviders.orgId) : eq(s.sandboxProviders.orgId, orgId);

export interface SandboxProviderInput {
  /** Null for an instance row. */
  orgId?: string | null;
  optOut?: boolean;
  name: string;
  kind: string;
  authMethod: string | null;
  config: Record<string, unknown>;
  credentialRef: string | null;
  classes: Record<string, unknown>;
  limits: Record<string, unknown>;
  availableTo: string;
  state: ProviderState;
  locked: boolean;
  createdBy: string;
}

/** Every row of every scope: for the worker's registry only, never for an op's output. */
export function listSandboxProviders(db: Db): Promise<SandboxProviderRow[]> {
  return db.run((h) =>
    h.orm.select().from(s.sandboxProviders).orderBy(asc(s.sandboxProviders.name)),
  );
}

/** The instance's own rows (no org). */
export function listInstanceProviders(db: Db): Promise<SandboxProviderRow[]> {
  return db.run((h) =>
    h.orm
      .select()
      .from(s.sandboxProviders)
      .where(isNull(s.sandboxProviders.orgId))
      .orderBy(asc(s.sandboxProviders.name)),
  );
}

/** One org's rows: its own providers and its opt-outs. Never another org's, never an instance row. */
export function listOrgProviders(db: Db, orgId: string): Promise<SandboxProviderRow[]> {
  return db.run((h) =>
    h.orm
      .select()
      .from(s.sandboxProviders)
      .where(eq(s.sandboxProviders.orgId, orgId))
      .orderBy(asc(s.sandboxProviders.name)),
  );
}

/** The row `name` of an org (`orgId`), or of the instance (null, the default). */
export function getSandboxProvider(
  db: Db,
  name: string,
  orgId: string | null = null,
): Promise<SandboxProviderRow | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select()
      .from(s.sandboxProviders)
      .where(and(eq(s.sandboxProviders.name, name), inScope(orgId)))
      .limit(1);
    return row;
  });
}

/** Creates the row, or replaces its fields when the name exists. The creator and id stay. */
export function upsertSandboxProvider(
  db: Db,
  input: SandboxProviderInput,
  now: number = Date.now(),
): Promise<{ row: SandboxProviderRow; created: boolean }> {
  return db.transaction(async (tx) => {
    const orgId = input.orgId ?? null;
    const same = and(eq(s.sandboxProviders.name, input.name), inScope(orgId));
    const [existing] = await tx.orm.select().from(s.sandboxProviders).where(same).limit(1);
    const fields = {
      optOut: input.optOut ?? false,
      kind: input.kind,
      authMethod: input.authMethod,
      config: JSON.stringify(input.config),
      credentialRef: input.credentialRef,
      classes: JSON.stringify(input.classes),
      limits: JSON.stringify(input.limits),
      availableTo: input.availableTo,
      state: input.state,
      locked: input.locked,
      updatedAt: now,
    };
    if (existing) {
      await tx.orm
        .update(s.sandboxProviders)
        .set(fields)
        .where(eq(s.sandboxProviders.id, existing.id));
    } else {
      await tx.orm.insert(s.sandboxProviders).values({
        id: ulid(now),
        orgId,
        name: input.name,
        createdBy: input.createdBy,
        createdAt: now,
        ...fields,
      });
    }
    const [row] = await tx.orm.select().from(s.sandboxProviders).where(same).limit(1);
    return { row: row!, created: !existing };
  });
}

export function setSandboxProviderState(
  db: Db,
  name: string,
  state: ProviderState,
  now: number = Date.now(),
  orgId: string | null = null,
): Promise<boolean> {
  return db.run(async (h) => {
    const rows = await h.orm
      .update(s.sandboxProviders)
      .set({ state, updatedAt: now })
      .where(and(eq(s.sandboxProviders.name, name), inScope(orgId)))
      .returning({ id: s.sandboxProviders.id });
    return rows.length > 0;
  });
}

export function deleteSandboxProvider(
  db: Db,
  name: string,
  orgId: string | null = null,
): Promise<boolean> {
  return db.run(async (h) => {
    const rows = await h.orm
      .delete(s.sandboxProviders)
      .where(and(eq(s.sandboxProviders.name, name), inScope(orgId)))
      .returning({ id: s.sandboxProviders.id });
    return rows.length > 0;
  });
}

/**
 * Attempts that may still hold a sandbox on a row: running, or with a recorded sandbox and no
 * confirmed destroy. `legacyKind` counts attempts recorded before rows existed, by provider kind,
 * for the `default` row.
 */
export function countLiveOnProvider(db: Db, name: string, legacyKind?: string): Promise<number> {
  const names = legacyKind && legacyKind !== name ? [name, legacyKind] : [name];
  return db.run(async (h) => {
    const rows = await h.orm
      .select({ id: s.jobAttempts.id })
      .from(s.jobAttempts)
      .where(
        and(
          inArray(s.jobAttempts.provider, names),
          or(
            eq(s.jobAttempts.state, "running"),
            and(isNotNull(s.jobAttempts.sandboxId), isNull(s.jobAttempts.sandboxDestroyedAt)),
          ),
        ),
      );
    return rows.length;
  });
}
