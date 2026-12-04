// A database set up the way a split deploy has it (#352): the owner migrated it and ran the role
// bootstrap, and the main and release services connect as their own roles. On PGlite (one
// session) a role is `set role` for the span of a call; on a real server (TURNTABLE_TEST_DB is a
// URL) the roles are real logins on a database made for the test, so a separate process can
// connect as one of them.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { type Db, ensureInstance, openDatabase } from "../../src/db";
import { rawExec } from "../ops-helpers";
import { openPostgres } from "../../src/db/pg";
import { roleBootstrapStatements } from "../../src/db/roles-sql";

export type RoleName = "main" | "release";

export interface SplitDb {
  mode: "pglite" | "server";
  /** The owner's handle: seeds, migrations, assertions. Never what a service would use. */
  owner: Db;
  roles: { main: string; release: string };
  /** Server mode: the URL each role connects with, and the owner's. */
  urls: { owner: string; main: string; release: string } | undefined;
  /** Runs `fn` with a handle that has only `role`'s privileges. */
  as<T>(role: RoleName, fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const exec = async (db: Db, text: string): Promise<void> => {
  await rawExec(db.orm, sql.raw(text));
};

export async function splitDb(): Promise<SplitDb> {
  const target = process.env.TURNTABLE_TEST_DB?.trim();
  if (!target) throw new Error("splitDb needs TURNTABLE_TEST_DB (pglite or a postgres URL)");
  const tag = randomBytes(4).toString("hex");
  const roles = { main: `tt_main_${tag}`, release: `tt_rel_${tag}` };
  const statements = roleBootstrapStatements({ mainRole: roles.main, releaseRole: roles.release });

  if (target === "pglite") {
    const owner = openDatabase(":memory:");
    await ensureInstance(owner); // what the main service does at its first boot
    for (const st of statements) await exec(owner, st);
    const client = (owner.orm as unknown as { $client: { exec(q: string): Promise<unknown> } })
      .$client;
    return {
      mode: "pglite",
      owner,
      roles,
      urls: undefined,
      async as(role, fn) {
        await client.exec(`set role "${roles[role]}"`);
        try {
          return await fn(owner);
        } finally {
          await client.exec("reset role");
        }
      },
      async close() {},
    };
  }

  const admin = new URL(target);
  const dbName = `tt_split_${process.pid}_${tag}`;
  const withUser = (user: string): string => {
    const u = new URL(target);
    u.pathname = `/${dbName}`;
    u.username = user;
    return u.toString();
  };
  const { SQL } = await import("bun");
  const adminClient = new SQL(admin.toString());
  await adminClient.unsafe(`create database "${dbName}"`);
  const urls = {
    owner: withUser(admin.username || "postgres"),
    main: withUser(roles.main),
    release: withUser(roles.release),
  };
  const owner = openPostgres({ url: urls.owner });
  await ensureInstance(owner); // what the main service does at its first boot
  for (const st of statements) await exec(owner, st);
  const handles = new Map<RoleName, Db>();
  return {
    mode: "server",
    owner,
    roles,
    urls,
    async as(role, fn) {
      let h = handles.get(role);
      if (!h) {
        h = openPostgres({ url: urls[role] }, { migrate: false });
        handles.set(role, h);
      }
      return fn(h);
    },
    async close() {
      for (const h of handles.values()) h.close();
      owner.close();
      await Bun.sleep(50);
      await adminClient.unsafe(`drop database if exists "${dbName}" with (force)`);
      await adminClient.unsafe(`drop role if exists "${roles.main}"`);
      await adminClient.unsafe(`drop role if exists "${roles.release}"`);
      await adminClient.close();
    },
  };
}
