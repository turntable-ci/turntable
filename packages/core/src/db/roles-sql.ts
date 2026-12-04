// The Postgres roles of a split deploy (#352): the main service and the release service connect as
// different roles, so a compromise of the main service's database credential cannot reach what only
// the release lane may do. Everything here is derived from the schema module, and a test fails
// when a table is not classified, so a new table cannot silently be granted to the wrong role.
//
//  owner            runs the migrations and this bootstrap (`turntable db migrate`, `turntable db
//                   roles`). Never used by a running service.
//  turntable_main   the web, worker and poller roles. Full read and write on the control plane's
//                   tables, EXCEPT the lane's: it may insert and read release requests but never
//                   write their outcome, and it may insert approval records but never spend one.
//  turntable_release  the release lane. Reads only what it re-checks a request against, writes only
//                   the request outcome, the spend of an approval, the audit chain and the vault
//                   rows that grant the release class (row security hides every other secret).
//                   It cannot read sessions, tokens, logs, events or user data.
//
// What a leaked turntable_main credential can and cannot do. It cannot: sign anything, write a
// request's claim or outcome, spend, delete or replay an approval, read the release key (that is
// not in the database), or touch a vault secret that does not grant the release class by way of
// the lane's role. It CAN: write every other table, including runs, artifact rows, approver keys,
// policy settings and the release-class vault rows, and enqueue requests. None of that makes the
// lane sign: the lane trusts only the approver keys and policy pinned in its own file (its config
// channel refuses to set them), re-derives every digest from the bytes it fetches and asks the
// forge about the tag. A main compromise can therefore deny releases (refuse bytes, spam requests)
// and can read what the main role can read. It cannot pin its own approver or loosen the policy;
// the approval's manifest digest, which approvers must check elsewhere, binds the bytes.
//
// Neither role owns a table or may create one, so neither can change a grant (including its own).
import { getTableName, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as pgSchema from "./schema.pg";

export const MAIN_ROLE = "turntable_main";
export const RELEASE_ROLE = "turntable_release";

type Verb = "select" | "insert" | "update" | "delete";

/** A grant on one table; `columns` limits insert or update to those columns. */
type Grant = {
  verbs: readonly Verb[];
  insertColumns?: readonly string[];
  updateColumns?: readonly string[];
};

const ALL: readonly Verb[] = ["select", "insert", "update", "delete"];

/** Columns of release_requests that are the lane's: the claim and the outcome. */
export const REQUEST_LANE_COLUMNS = [
  "status",
  "reason",
  "detail",
  "claimed_by",
  "claimed_at",
  "finished_at",
  "result",
  "facts",
] as const;

/** What the main role may do on a table other than "everything". */
const MAIN_OVERRIDES: Record<string, Grant> = {
  // INSERT is granted on every column (the ORM names them all, as DEFAULT for those it does not
  // set, and Postgres checks a column's privilege even then), so a row policy below is what keeps
  // the main role from enqueueing a row that is already claimed, signed or refused.
  // DELETE stays: removing a project with its history (`remove_project`) deletes its requests, and
  // a deleted request cannot make the lane sign anything.
  release_requests: { verbs: ["select", "insert", "delete"] },
  // Records are signed by approvers and inserted by the main service; spending one is the signing
  // service's act, in the release lane alone. No DELETE either: with it the main role could delete
  // a spent record and insert it again unspent, which is a replay of the approval.
  approval_records: { verbs: ["select", "insert"] },
};

/** The release role's grants. A table not listed here is unreachable for it. */
const RELEASE_GRANTS: Record<string, Grant> = {
  __turntable_migrations: { verbs: ["select"] },
  // What a request is re-checked against, read only. The lane trusts none of it for what to sign
  // (the forge and the bytes decide that); it needs it to find the run, the policy and the approval.
  artifacts: { verbs: ["select"] },
  instance: { verbs: ["select"] },
  job_attempts: { verbs: ["select"] },
  jobs: { verbs: ["select"] },
  org_members: { verbs: ["select"] },
  orgs: { verbs: ["select"] },
  projects: { verbs: ["select"] },
  runs: { verbs: ["select"] },
  settings: { verbs: ["select"] },
  approval_key_policies: { verbs: ["select"] },
  approval_policies: { verbs: ["select"] },
  approvers: { verbs: ["select"] },
  // The lane's writes. Approval records: it spends one (spent_at) and cannot add or edit any.
  approval_records: { verbs: ["select", "update"], updateColumns: ["spent_at"] },
  release_requests: { verbs: ["select", "update"], updateColumns: REQUEST_LANE_COLUMNS },
  // The audit chain: the lane inserts and reads, never updates or deletes. (The main role holds
  // every verb on it, since the control plane appends to it; the grant is not what protects it: the chain's hash
  // links make an edit or a deletion detectable, and the main role is not trusted to keep it.)
  audit_log: { verbs: ["select", "insert"] },
  // Publish credentials are sealed under the lane's own key and used and configured by the lane.
  vault_secrets: { verbs: ["select", "insert", "update", "delete"] },
  vault_secret_versions: { verbs: ["select", "insert", "update", "delete"] },
};

const pgTables = (): PgTable[] =>
  (Object.values(pgSchema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));

export function schemaTables(): string[] {
  return pgTables()
    .map((t) => getTableName(t))
    .sort();
}

export function tableColumns(table: string): string[] {
  const t = pgTables().find((v) => getTableName(v) === table);
  if (!t) throw new Error(`unknown table ${table}`);
  return getTableConfig(t).columns.map((c) => c.name);
}

const q = (id: string): string => `"${id.replace(/"/g, '""')}"`;
const cols = (c: readonly string[]): string => c.map(q).join(", ");

function grantSql(schema: string, table: string, role: string, g: Grant): string[] {
  const t = `${q(schema)}.${q(table)}`;
  const out: string[] = [];
  const plain = g.verbs.filter(
    (v) => !(v === "insert" && g.insertColumns) && !(v === "update" && g.updateColumns),
  );
  if (plain.length > 0) out.push(`grant ${plain.join(", ")} on ${t} to ${q(role)};`);
  if (g.verbs.includes("insert") && g.insertColumns)
    out.push(`grant insert (${cols(g.insertColumns)}) on ${t} to ${q(role)};`);
  if (g.verbs.includes("update") && g.updateColumns)
    out.push(`grant update (${cols(g.updateColumns)}) on ${t} to ${q(role)};`);
  return out;
}

export interface RoleSqlOptions {
  schema?: string;
  mainRole?: string;
  releaseRole?: string;
}

/** The grants each role holds, as data (for the tests and for `turntable db roles --explain`). */
export function roleGrants(): { main: Record<string, Grant>; release: Record<string, Grant> } {
  const main: Record<string, Grant> = {};
  for (const t of schemaTables()) main[t] = MAIN_OVERRIDES[t] ?? { verbs: ALL };
  main.__turntable_migrations = { verbs: ["select"] };
  return { main, release: RELEASE_GRANTS };
}

/**
 * The bootstrap as separate statements (a driver runs them one by one), idempotent: run it again
 * after every migration that adds a table. Run it as the owner, the role that created the tables.
 * It sets no password: do that with `alter role ... password` (docs/hosted.mdx), so no secret is
 * ever in this text.
 */
export function roleBootstrapStatements(o: RoleSqlOptions = {}): string[] {
  const schema = o.schema ?? "public";
  const main = o.mainRole ?? MAIN_ROLE;
  const release = o.releaseRole ?? RELEASE_ROLE;
  const { main: mg, release: rg } = roleGrants();
  const out: string[] = [];
  for (const role of [main, release]) {
    out.push(
      `do $$ begin if not exists (select from pg_roles where rolname = '${role.replace(/'/g, "''")}') then create role ${q(role)} login nosuperuser nocreatedb nocreaterole noinherit nobypassrls; end if; end $$`,
    );
  }
  // Start from nothing, so a re-run also takes back what an earlier version of this file granted.
  out.push(
    `revoke all on all tables in schema ${q(schema)} from ${q(main)}, ${q(release)}`,
    `revoke all on all sequences in schema ${q(schema)} from ${q(main)}, ${q(release)}`,
    `revoke all on schema ${q(schema)} from ${q(main)}, ${q(release)}`,
    // PostgreSQL 14 and older let PUBLIC create objects in public: take that from both roles too.
    // This revoke is for every role in the database, not only these two (the runbook says so).
    `revoke create on schema ${q(schema)} from public`,
    `grant usage on schema ${q(schema)} to ${q(main)}, ${q(release)}`,
  );
  for (const [role, grants] of [
    [main, mg],
    [release, rg],
  ] as const) {
    for (const t of Object.keys(grants).sort()) {
      for (const g of grantSql(schema, t, role, grants[t]!)) out.push(g.replace(/;$/, ""));
    }
  }
  // A request row the main role inserts must be a fresh one: the claim and the outcome are the
  // lane's. Row security is enabled by this file (not by a migration), so the owner, which
  // bypasses it, and the migrations are unaffected. The release role gets its own policies.
  const t = `${q(schema)}.release_requests`;
  const fresh = REQUEST_LANE_COLUMNS.map((c) =>
    c === "status" ? "status = 'pending'" : `${q(c)} is null`,
  ).join(" and ");
  out.push(`alter table ${t} enable row level security`);
  for (const [role, kind, body] of [
    [main, "select", "using (true)"],
    [main, "insert", `with check (${fresh})`],
    [main, "delete", "using (true)"],
    [release, "select", "using (true)"],
    [release, "update", "using (true) with check (true)"],
  ] as const) {
    const name = q(`${role}_${kind}`);
    out.push(`drop policy if exists ${name} on ${t}`);
    out.push(`create policy ${name} on ${t} for ${kind} to ${q(role)} ${body}`);
  }
  // The vault: the release role sees and changes only the secrets that grant the release class (the
  // publish credentials it is entitled to use). Every other secret, of any org, is invisible to it.
  // The owner bypasses row security. Enabling it denies every role without a policy, so the main
  // role gets an open one: its access to the vault is unchanged.
  const grantsRelease = `trust_classes::jsonb ? 'release'`;
  const vs = `${q(schema)}.vault_secrets`;
  const vv = `${q(schema)}.vault_secret_versions`;
  out.push(
    `alter table ${vs} enable row level security`,
    `alter table ${vv} enable row level security`,
  );
  for (const table of [vs, vv]) {
    for (const kind of ["select", "insert", "update", "delete"] as const) {
      const name = q(`${main}_${kind}`);
      out.push(`drop policy if exists ${name} on ${table}`);
      out.push(
        `create policy ${name} on ${table} for ${kind} to ${q(main)} ${
          kind === "insert"
            ? "with check (true)"
            : kind === "update"
              ? "using (true) with check (true)"
              : "using (true)"
        }`,
      );
    }
  }
  // A version row has no class of its own: it is the lane's when its secret grants the release class.
  const ofReleaseSecret = `exists (select 1 from ${vs} s where s.id = ${vv}.secret_id and s.org_id = ${vv}.org_id and s.${grantsRelease})`;
  for (const [table, check] of [
    [vs, grantsRelease],
    [vv, ofReleaseSecret],
  ] as const) {
    for (const kind of ["select", "insert", "update", "delete"] as const) {
      const name = q(`${release}_${kind}`);
      out.push(`drop policy if exists ${name} on ${table}`);
      const body =
        kind === "insert"
          ? `with check (${check})`
          : kind === "update"
            ? `using (${check}) with check (${check})`
            : `using (${check})`;
      out.push(`create policy ${name} on ${table} for ${kind} to ${q(release)} ${body}`);
    }
  }
  // The identity columns of the event feed and the log: the main service appends to them.
  out.push(`grant usage, select on all sequences in schema ${q(schema)} to ${q(main)}`);
  return out;
}

/** The bootstrap as one file for psql: `begin; ...; commit;`. */
export function roleBootstrapSql(o: RoleSqlOptions = {}): string {
  return [
    "-- Roles for a split Turntable deploy. Run as the owner, never as a service role.",
    "-- psql -v ON_ERROR_STOP=1 -f roles.sql, then set each role's password with alter role.",
    "begin;",
    ...roleBootstrapStatements(o).map((x) => `${x};`),
    "commit;",
    "",
  ].join("\n");
}
