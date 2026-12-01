// Compute provider rows (#906). Instance-level, not tenant data: no org here, so these take no
// scope. Reached from the provider registry and the instance provider ops only. A row holds a
// credential REFERENCE (a vault secret name), never a value.
import { and, asc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { Db } from "..";
import * as s from "../schema";
import { ulid } from "../ulid";

export type SandboxProviderRow = typeof s.sandboxProviders.$inferSelect;
export type ProviderState = (typeof s.PROVIDER_STATES)[number];

/** The name of the row the environment or TOML provider becomes at boot. */
export const DEFAULT_PROVIDER_NAME = "default";

export interface SandboxProviderInput {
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

export function listSandboxProviders(db: Db): Promise<SandboxProviderRow[]> {
  return db.run((h) =>
    h.orm.select().from(s.sandboxProviders).orderBy(asc(s.sandboxProviders.name)),
  );
}

export function getSandboxProvider(db: Db, name: string): Promise<SandboxProviderRow | undefined> {
  return db.run(async (h) => {
    const [row] = await h.orm
      .select()
      .from(s.sandboxProviders)
      .where(eq(s.sandboxProviders.name, name))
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
    const [existing] = await tx.orm
      .select()
      .from(s.sandboxProviders)
      .where(eq(s.sandboxProviders.name, input.name))
      .limit(1);
    const fields = {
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
        name: input.name,
        createdBy: input.createdBy,
        createdAt: now,
        ...fields,
      });
    }
    const [row] = await tx.orm
      .select()
      .from(s.sandboxProviders)
      .where(eq(s.sandboxProviders.name, input.name))
      .limit(1);
    return { row: row!, created: !existing };
  });
}

export function setSandboxProviderState(
  db: Db,
  name: string,
  state: ProviderState,
  now: number = Date.now(),
): Promise<boolean> {
  return db.run(async (h) => {
    const rows = await h.orm
      .update(s.sandboxProviders)
      .set({ state, updatedAt: now })
      .where(eq(s.sandboxProviders.name, name))
      .returning({ id: s.sandboxProviders.id });
    return rows.length > 0;
  });
}

export function deleteSandboxProvider(db: Db, name: string): Promise<boolean> {
  return db.run(async (h) => {
    const rows = await h.orm
      .delete(s.sandboxProviders)
      .where(eq(s.sandboxProviders.name, name))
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
