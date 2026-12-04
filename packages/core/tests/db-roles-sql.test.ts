// The split deploy's role bootstrap (#352): derived from the schema, so these tests are what makes
// a new table, or a new grant, a deliberate act.
import { afterAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  MAIN_ROLE,
  RELEASE_ROLE,
  roleBootstrapSql,
  roleBootstrapStatements,
  roleGrants,
  schemaTables,
  tableColumns,
} from "../src/db/roles-sql";
import { verifyPgMigrations } from "../src/db/pg";
import { onPostgres } from "./pg-mode";
import { rawExec, rawRows } from "./ops-helpers";
import { splitDb, type SplitDb } from "./helpers/split-db";

describe("roles-sql", () => {
  test("every grant names a real table and real columns", () => {
    const tables = new Set([...schemaTables(), "__turntable_migrations"]);
    const { main, release } = roleGrants();
    for (const grants of [main, release]) {
      for (const [t, g] of Object.entries(grants)) {
        expect(tables.has(t), t).toBe(true);
        if (t === "__turntable_migrations") continue;
        const cols = new Set(tableColumns(t));
        for (const c of [...(g.insertColumns ?? []), ...(g.updateColumns ?? [])]) {
          expect(cols.has(c), `${t}.${c}`).toBe(true);
        }
      }
    }
  });

  test("the main role has every table, except where the lane's own acts are held back", () => {
    const { main } = roleGrants();
    for (const t of schemaTables()) expect(main[t], t).toBeDefined();
    expect(main.release_requests!.verbs).toEqual(["select", "insert", "delete"]);
    expect(main.approval_records!.verbs).toEqual(["select", "insert"]);
    expect(main.audit_log!.verbs).toContain("insert");
  });

  test("the release role's reach is exactly this list: a new table is not on it until someone adds it", () => {
    expect(Object.keys(roleGrants().release).sort()).toEqual([
      "__turntable_migrations",
      "approval_key_policies",
      "approval_policies",
      "approval_records",
      "approvers",
      "artifacts",
      "audit_log",
      "instance",
      "job_attempts",
      "jobs",
      "org_members",
      "orgs",
      "projects",
      "release_requests",
      "runs",
      "settings",
      "vault_secret_versions",
      "vault_secrets",
    ]);
    // writes: the outcome of a request, the spend of an approval, the audit chain, the vault
    const writes = Object.entries(roleGrants().release)
      .filter(([, g]) => g.verbs.some((v) => v !== "select"))
      .map(([t]) => t)
      .sort();
    expect(writes).toEqual([
      "approval_records",
      "audit_log",
      "release_requests",
      "vault_secret_versions",
      "vault_secrets",
    ]);
    expect(roleGrants().release.approval_records!.updateColumns).toEqual(["spent_at"]);
  });

  test("the SQL carries no password, grants nothing to PUBLIC and creates only the two roles", () => {
    const text = roleBootstrapSql();
    expect(text).not.toMatch(/password\s+['":]/i);
    expect(text).not.toMatch(/to public/i);
    expect(text).not.toMatch(/superuser\b(?<!nosuperuser)/);
    expect(text.match(/create role "([a-z_]+)"/g)).toEqual([
      `create role "${MAIN_ROLE}"`,
      `create role "${RELEASE_ROLE}"`,
    ]);
    expect(text).toContain("begin;");
    expect(text.trimEnd().endsWith("commit;")).toBe(true);
  });

  test("a custom schema and role names are used everywhere", () => {
    const st = roleBootstrapStatements({ schema: "tt", mainRole: "m1", releaseRole: "r1" }).join(
      "\n",
    );
    expect(st).toContain('"tt"."release_requests"');
    expect(st).not.toContain('"public"');
    expect(st).not.toContain(MAIN_ROLE);
  });
});

const d = onPostgres ? describe : describe.skip;

d("on Postgres", () => {
  let split: SplitDb | undefined;
  afterAll(async () => split?.close());

  test("running the bootstrap again changes no privilege", async () => {
    split = await splitDb();
    const q = `select grantee, table_name, privilege_type from information_schema.role_table_grants where grantee in ('${split.roles.main}', '${split.roles.release}') order by 1, 2, 3`;
    const before = await rawRows(split.owner.orm, sql.raw(q));
    for (const st of roleBootstrapStatements({
      mainRole: split.roles.main,
      releaseRole: split.roles.release,
    })) {
      await rawExec(split.owner.orm, sql.raw(st));
    }
    const after = await rawRows(split.owner.orm, sql.raw(q));
    expect(after.length).toBeGreaterThan(100);
    expect(after).toEqual(before);
  });

  test("a role that cannot migrate refuses a database that is behind the binary", async () => {
    const orm = split!.owner.orm as unknown as Parameters<typeof verifyPgMigrations>[0];
    await verifyPgMigrations(orm, []);
    await expect(
      verifyPgMigrations(orm, [{ tag: "9999_not_applied", when: 1, statements: [] }]),
    ).rejects.toThrow(/behind this binary/);
  });
});
