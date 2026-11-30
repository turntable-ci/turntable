// The attempt records the immutable image identity the provider reported (#873); an empty one
// leaves the column null.
import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Db, openDatabase } from "../src/db";
import { recordExec } from "../src/db/repos/lease";
import * as s from "../src/db/schema";
import { seedTenant, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
beforeEach(async () => {
  db = openDatabase(":memory:");
  a = await seedTenant(db, "org-a");
  await db.orm
    .update(s.jobAttempts)
    .set({ leaseOwner: "w1", state: "running" })
    .where(eq(s.jobAttempts.id, a.attemptId));
});

const identity = async (): Promise<string | null | undefined> =>
  (await db.orm.select().from(s.jobAttempts).where(eq(s.jobAttempts.id, a.attemptId)))[0]
    ?.sandboxImageIdentity;

test("recordExec stores the identity next to the sandbox", async () => {
  const id = `daytona-snapshot:snap-1@sha256:${"a".repeat(64)}`;
  expect(
    await recordExec(db, a.scope, a.attemptId, "w1", { sandboxId: "sb", sandboxImageIdentity: id }),
  ).toBe(true);
  expect(await identity()).toBe(id);
});

test("no identity reported leaves it null", async () => {
  await recordExec(db, a.scope, a.attemptId, "w1", { sandboxId: "sb" });
  expect(await identity()).toBeNull();
});
