// `turntable db backup`: the instance operator's backup, on the host, against the data directory
// (like `token` and `quotas`). Local access to the data dir is the trust root, so there is no
// token. It writes the same file `db_backup` does and is audited in the system org's chain.
import { resolveData } from "../release/lane-layout";
import { parseArgs } from "node:util";
import { systemOrgId } from "../audit/failures";
import { VERSION } from "../version";
import { openDatabase } from ".";
import { appendAudit } from "./repos";
import {
  BackupError,
  backupKeepFromEnv,
  backupSqlite,
  PG_BACKUP_MESSAGE,
  type BackupResult,
} from "./backup";
import { DIALECT } from "./dialect";
import { MAIN_ROLE, RELEASE_ROLE, roleBootstrapSql, roleBootstrapStatements } from "./roles-sql";
import { type SQL, sql } from "drizzle-orm";
import { loadSettingsRuntime } from "../settings/boot";

export const DB_USAGE = `Usage: turntable db backup [--data-dir ./data] [--keep <n>] [--config <turntable.toml>]

Writes a consistent copy of the SQLite database to <data-dir>/backups/turntable-<time>-<version>.db
and prints its path, size and sha256. Keeps the newest --keep backups (default
TURNTABLE_BACKUP_KEEP, else 10) and refuses when free space is below twice the database size.
Not for Postgres: use pg_dump. To restore, stop the server, replace turntable.db (and delete its
-wal and -shm files), then start it.`;

export const DB_ROLES_USAGE = `Usage: turntable db migrate --database-url <owner url>
       turntable db roles [--schema public] [--apply] --database-url <owner url>

migrate applies the schema as the database's owner. A split deploy's services connect as roles that
own nothing and run with TURNTABLE_PG_MIGRATE=0 (or, for the release service, always), so the
owner runs this before they start, after every upgrade.

roles prints the SQL that creates the \`turntable_main\` and \`turntable_release\` roles with
least privilege (--apply runs it instead). It sets no password. Run it after migrate, and again
after any upgrade that adds a table. See docs/hosted.mdx.`;

/** `db migrate` and `db roles`: the owner's side of a split deploy (Postgres only). */
async function ownerCommand(sub: "migrate" | "roles", rest: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        schema: { type: "string", default: "public" },
        apply: { type: "boolean", default: false },
        // Read before anything else loads (db/dialect.ts); declared so strict parsing accepts it.
        "database-url": { type: "string" },
      },
      strict: true,
    }));
  } catch (e) {
    console.error(
      `turntable db: ${e instanceof Error ? e.message : "bad arguments"}\n\n${DB_ROLES_USAGE}`,
    );
    return 2;
  }
  if (DIALECT !== "pg") {
    console.error(
      `turntable db ${sub}: needs Postgres (--database-url or TURNTABLE_DATABASE_URL); SQLite migrates itself when the server starts`,
    );
    return 1;
  }
  if (sub === "roles" && !values.apply) {
    console.log(roleBootstrapSql({ schema: values.schema }));
    return 0;
  }
  const db = openDatabase(resolveData(process.env.TURNTABLE_DATA_DIR ?? "./data").dbPath, {
    migrate: true,
  });
  try {
    await db.run(async () => {}); // waits for the migrations
    if (sub === "migrate") {
      console.log("migrations applied: the database is at this binary's schema");
      return 0;
    }
    await db.transaction(async (tx) => {
      const pg = tx.orm as unknown as { execute(q: SQL): Promise<unknown> };
      for (const st of roleBootstrapStatements({ schema: values.schema })) {
        await pg.execute(sql.raw(st));
      }
    });
    console.log(
      `roles ${MAIN_ROLE} and ${RELEASE_ROLE} are set up. Set each one's password: alter role <name> password '<value>'`,
    );
    return 0;
  } catch (e) {
    console.error(`turntable db ${sub}: ${e instanceof Error ? e.message : "failed"}`);
    return 1;
  } finally {
    db.close();
  }
}

export async function dbCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "migrate" || sub === "roles") return ownerCommand(sub, rest);
  if (sub !== "backup") {
    console.error(`${DB_USAGE}\n\n${DB_ROLES_USAGE}`);
    return 2;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        "data-dir": { type: "string", default: process.env.TURNTABLE_DATA_DIR ?? "./data" },
        keep: { type: "string" },
        config: { type: "string" },
        // Read before anything else loads (db/dialect.ts); declared so strict parsing accepts it.
        "database-url": { type: "string" },
      },
      strict: true,
    }));
  } catch (e) {
    console.error(
      `turntable db: ${e instanceof Error ? e.message : "bad arguments"}\n\n${DB_USAGE}`,
    );
    return 2;
  }
  if (DIALECT === "pg") {
    console.error(`turntable db backup: ${PG_BACKUP_MESSAGE}`);
    return 1;
  }
  const { dataDir, dbPath } = resolveData(values["data-dir"]);
  let result: BackupResult;
  try {
    const keep =
      values.keep === undefined
        ? backupKeepFromEnv(process.env, loadSettingsRuntime({ config: values.config }))
        : Number(values.keep);
    result = await backupSqlite({ dbPath, dataDir, version: VERSION, keep });
  } catch (e) {
    console.error(
      `turntable db backup: ${e instanceof BackupError || e instanceof Error ? e.message : "failed"}`,
    );
    return 1;
  }
  const db = openDatabase(dbPath);
  try {
    await appendAudit(
      db,
      { orgId: await systemOrgId(db) },
      {
        principalKind: "cli",
        principalId: "local",
        op: "db_backup",
        effect: "write",
        outcome: "ok",
        input: { name: result.name, size_bytes: result.sizeBytes, sha256: result.sha256 },
      },
    );
  } finally {
    db.close();
  }
  console.log(`path    ${result.path}`);
  console.log(`size    ${result.sizeBytes} bytes`);
  console.log(`sha256  ${result.sha256}`);
  if (result.pruned.length > 0) console.log(`pruned  ${result.pruned.join(", ")}`);
  return 0;
}
