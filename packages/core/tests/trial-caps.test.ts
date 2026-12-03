import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  addMember,
  createUser,
  claimNextAttempt,
  createAttempt,
  createJob,
  createRun,
  getOrgBySlug,
  listAuditByOp,
  listEvents,
  openDatabase,
  setOrgQuotas,
  verifyOrg,
  type Db,
} from "../src/db";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrg } from "../src/db";
import { quotasCommand } from "../src/quotas/cli";
import { getQuotas, quotaView } from "../src/ops/definitions/quotas";
import { WAIT_REASONS } from "../src/db/repos/waiting";
import { trialOrgQuotas } from "../src/db/repos/quotas";
import { createSettingsRuntime } from "../src/settings/resolve";
import { DrainState, Scheduler, type AttemptRunner } from "../src/scheduler";
import { NetworkHealth } from "../src/network";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import * as s from "../src/db/schema";
import { trialDaysSetting, settingsRegistry } from "../src/settings/definitions";
import { DIALECT } from "../src/db/dialect";
import { rawExec, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let b: Tenant;
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const trial = { days: 14, maxConcurrent: 1, maxRunsPerHour: 100, maxSandboxMinutesPerDay: 1000 };

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  await db.run(async (h) => {
    await rawExec(h.orm, sql`update job_attempts set state = 'success'`);
    await rawExec(h.orm, sql`update jobs set state = 'success'`);
  });
});

async function queued(t: Tenant, tag: string) {
  const run = await createRun(db, t.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    ref: "refs/heads/main",
    sha: tag.padEnd(40, "0").slice(0, 40),
    repo: "acme/web",
  });
  const job = (await createJob(db, t.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
  await createAttempt(db, t.scope, { jobId: job.id, provider: "test" });
}
const age = (t: Tenant, days: number) =>
  db.run((h) =>
    h.orm
      .update(s.orgs)
      .set({ createdAt: NOW - days * DAY })
      .where(eq(s.orgs.id, t.orgId)),
  );
const claim = (withTrial: boolean) =>
  claimNextAttempt(db, {
    owner: "w",
    leaseMs: 10_000,
    now: NOW,
    globalCap: 50,
    perOrgCap: 5,
    ...(withTrial ? { trial } : {}),
  });

describe("trial caps (#746)", () => {
  test("a new org cannot exceed its trial cap; a verified older org is not capped", async () => {
    await age(a, 1);
    await age(b, 60);
    await verifyOrg(db, b.orgId, NOW);
    for (const t of [a, b]) {
      await queued(t, `${t.orgId}1`);
      await queued(t, `${t.orgId}2`);
    }
    const got: string[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await claim(true);
      if (c) got.push(c.scope.orgId);
    }
    expect(got.filter((o) => o === a.orgId)).toHaveLength(1);
    expect(got.filter((o) => o === b.orgId)).toHaveLength(2);
  });

  test("a stored quota row does not verify an org: the trial caps still hold", async () => {
    await age(a, 1);
    await setOrgQuotas(db, a.orgId, { maxLogBytes: 1_000_000 }, "test", NOW);
    await queued(a, "x1");
    await queued(a, "x2");
    expect(await claim(true)).toBeDefined();
    expect(await claim(true)).toBeUndefined();
    await verifyOrg(db, a.orgId, NOW);
    expect(await claim(true)).toBeDefined();
  });

  test("a limit stored for an unverified org wins over the trial cap for that limit", async () => {
    await age(a, 1);
    await setOrgQuotas(db, a.orgId, { maxConcurrent: 2 }, "test", NOW);
    await queued(a, "w1");
    await queued(a, "w2");
    expect(await claim(true)).toBeDefined();
    expect(await claim(true)).toBeDefined();
  });

  test("the migration backfill verifies an unverified org, so it is never held", async () => {
    await age(a, 400);
    await queued(a, "p1");
    // An org created after the deploy and idle past the window is held ...
    expect(await claim(true)).toBeUndefined();
    // ... one the migration saw is not.
    // The migration's backfill statement, from the file, run against an org that was never verified.
    const path =
      DIALECT === "pg"
        ? "../drizzle-pg/0045_org_verified_at.sql"
        : "../drizzle/0074_org_verified_at.sql";
    const file = readFileSync(join(import.meta.dir, path), "utf8");
    const backfill = file.split("--> statement-breakpoint").pop()!.trim();
    expect(backfill).toContain("UPDATE");
    await db.run((h) => rawExec(h.orm, sql.raw(backfill)));
    expect(await claim(true)).toBeDefined();
    const [row] = await db.run((h) => h.orm.select().from(s.orgs).where(eq(s.orgs.id, b.orgId)));
    expect(row!.verifiedAt).not.toBeNull();
  });

  test("an org created verified (operator, bootstrap) never goes on the trial", async () => {
    const op = await createOrg(db, { slug: "ops-made", name: "Ops" }, { verified: true });
    expect(op.verifiedAt).not.toBeNull();
    const self = await createOrg(db, { slug: "self-serve", name: "Self" });
    expect(self.verifiedAt).toBeNull();
    const t = { days: 14, maxConcurrent: 1, maxRunsPerHour: 1, maxSandboxMinutesPerDay: 1 };
    const r = await trialOrgQuotas(db, t, NOW + 400 * 86_400_000);
    expect(r.expired.has(op.id)).toBe(false);
    expect(r.capped.has(op.id)).toBe(false);
    expect(r.expired.has(self.id)).toBe(true);
  });

  test("trialStateOf answers for one org only", async () => {
    const t = { days: 14, maxConcurrent: 1, maxRunsPerHour: 1, maxSandboxMinutesPerDay: 1 };
    await age(a, 1);
    const r = await trialOrgQuotas(db, t, NOW, a.orgId);
    expect([...r.capped.keys(), ...r.expired]).toEqual([a.orgId]);
  });

  test("trial_expired is a known waiting reason and get_quotas does not claim a quota verifies", () => {
    expect(WAIT_REASONS).toContain("trial_expired");
    expect(getQuotas.description).not.toContain("setting any quota");
    expect(getQuotas.description).toContain("verify_org");
  });

  test("with trial days 0 (off) nothing is capped", async () => {
    await age(a, 1);
    await queued(a, "y1");
    await queued(a, "y2");
    expect(await claim(false)).toBeDefined();
    expect(await claim(false)).toBeDefined();
  });

  test("the sandbox-minutes trial cap holds work and the refusal is audited", async () => {
    await age(a, 1);
    const tiny = { ...trial, maxConcurrent: 5, maxSandboxMinutesPerDay: 1 };
    await queued(a, "z1");
    const first = await claimNextAttempt(db, {
      owner: "w",
      leaseMs: 10_000,
      now: NOW,
      globalCap: 50,
      perOrgCap: 5,
      trial: tiny,
    });
    expect(first).toBeDefined();
    // The running attempt's sandbox time counts to now; push it past one minute.
    await db.run((h) =>
      h.orm
        .update(s.jobAttempts)
        .set({ sandboxCreatedAt: NOW - 5 * 60_000 })
        .where(eq(s.jobAttempts.id, first!.attempt.id)),
    );
    await queued(a, "z2");
    const second = await claimNextAttempt(db, {
      owner: "w",
      leaseMs: 10_000,
      now: NOW,
      globalCap: 50,
      perOrgCap: 5,
      trial: tiny,
    });
    expect(second).toBeUndefined();
    const ev = (await listEvents(db, { orgId: a.orgId }, { after: 0, limit: 100 })).filter(
      (e) => e.type === "quota.reached",
    );
    expect(ev.length).toBeGreaterThan(0);
    expect(JSON.stringify(ev[0]!.payload)).toMatch(/trial.{1,3}:true/);
  });

  test("the caps are settings", () => {
    for (const k of [
      "trial_days",
      "trial_max_concurrent",
      "trial_max_runs_per_hour",
      "trial_max_sandbox_minutes_per_day",
    ]) {
      expect(settingsRegistry.get(k)?.scope).toBe("instance");
    }
    expect(trialDaysSetting.default).toBe(0);
  });

  test("an unverified org past its trial is held, not uncapped, and the refusal is audited", async () => {
    await age(a, 15);
    await queued(a, "e1");
    await queued(a, "e2");
    expect(await claim(true)).toBeUndefined();
    const why = await db.run((h) =>
      h.orm
        .select({ r: s.jobAttempts.waitingReason })
        .from(s.jobAttempts)
        .where(eq(s.jobAttempts.orgId, a.orgId)),
    );
    expect(why.map((x) => x.r)).toContain("trial_expired");
    const rows = await listAuditByOp(
      db,
      { orgId: a.orgId },
      {
        op: "trial_cap_refusal",
        outcome: "refused",
        limit: 10,
      },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.input).toContain("trial_expired");
    // A stored quota does not verify the org; verify_org does.
    await setOrgQuotas(db, a.orgId, { maxLogBytes: 1_000_000 }, "test", NOW);
    expect(await claim(true)).toBeUndefined();
    await verifyOrg(db, a.orgId, NOW);
    expect(await claim(true)).toBeDefined();
  });

  test("one person gets one trial budget across the orgs they own (finding 6)", async () => {
    const person = await createUser(db, { displayName: "p" });
    const other = await createUser(db, { displayName: "q" });
    await age(a, 3);
    await age(b, 1);
    // `a` is the person's first org; `b` is a later one. A different owner has nothing to do with it.
    await addMember(db, a.scope, { userId: person.id, role: "owner" });
    await addMember(db, b.scope, { userId: person.id, role: "owner" });
    await queued(a, "p1");
    await queued(b, "p2");
    const got = [await claim(true), await claim(true), await claim(true)];
    // Only the older org runs; the newer one is held for the person's budget.
    expect(got.filter(Boolean).map((c) => c!.scope.orgId)).toEqual([a.orgId]);
    const why = await db.run((h) =>
      h.orm
        .select({ r: s.jobAttempts.waitingReason })
        .from(s.jobAttempts)
        .where(eq(s.jobAttempts.orgId, b.orgId)),
    );
    expect(why.map((x) => x.r)).toContain("trial_person_budget");
    const rows = await listAuditByOp(
      db,
      { orgId: b.orgId },
      { op: "trial_cap_refusal", outcome: "refused", limit: 10 },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.input).toContain("trial_person_budget");
    expect(WAIT_REASONS).toContain("trial_person_budget");
    // Even once the first org's window has passed, the later org does not start a fresh trial.
    await age(a, 15);
    expect((await trialOrgQuotas(db, trial, NOW)).person.has(b.orgId)).toBe(true);
    // Verifying the first org frees the budget; verifying the later org lifts its hold.
    await verifyOrg(db, a.orgId, NOW);
    expect((await trialOrgQuotas(db, trial, NOW)).capped.has(b.orgId)).toBe(true);
    // Owners that differ do not share a budget.
    await db.run((h) => h.orm.delete(s.orgMembers).where(eq(s.orgMembers.userId, person.id)));
    await addMember(db, b.scope, { userId: other.id, role: "owner" });
    await db.run((h) =>
      h.orm.update(s.orgs).set({ verifiedAt: null }).where(eq(s.orgs.id, a.orgId)),
    );
    expect((await trialOrgQuotas(db, trial, NOW)).capped.has(b.orgId)).toBe(true);
  });

  test("a refusal by the concurrency cap is audited once", async () => {
    await age(a, 1);
    await queued(a, "c1");
    await queued(a, "c2");
    expect(await claim(true)).toBeDefined();
    expect(await claim(true)).toBeUndefined();
    expect(await claim(true)).toBeUndefined();
    const rows = await listAuditByOp(
      db,
      { orgId: a.orgId },
      {
        op: "trial_cap_refusal",
        outcome: "refused",
        limit: 10,
      },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.input).toContain("concurrent");
    const ev = (await listEvents(db, { orgId: a.orgId }, { after: 0, limit: 100 })).filter(
      (e) => e.type === "quota.reached",
    );
    expect(ev.length).toBeGreaterThan(0);
  });

  test("get_quotas shows the trial caps and the trial state of an unverified org", async () => {
    await age(a, 1);
    await age(b, 15);
    const rt = createSettingsRuntime(settingsRegistry, {
      TURNTABLE_TRIAL_DAYS: "14",
      TURNTABLE_TRIAL_MAX_CONCURRENT: "3",
    });
    const ctx = { db, now: () => NOW, settings: rt };
    const va = await quotaView(ctx, a.orgId);
    expect(va.limits.max_concurrent).toBe(3);
    expect(va.trial?.state).toBe("capped");
    expect((await quotaView(ctx, b.orgId)).trial?.state).toBe("expired");
    await verifyOrg(db, a.orgId, NOW);
    await setOrgQuotas(db, a.orgId, { maxConcurrent: 4 }, "test", NOW);
    const verified = await quotaView(ctx, a.orgId);
    expect(verified.trial).toBeUndefined();
    expect(verified.limits.max_concurrent).toBe(4);
  });

  test("turntable quotas set is audited and does not verify; quotas verify does and is audited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-trial-cli-"));
    const log = console.log;
    try {
      const file = openDatabase(join(dir, "turntable.db"));
      await createOrg(file, { slug: "acme", name: "Acme" });
      file.close();
      console.log = () => {};
      expect(
        await quotasCommand(["set", "--org", "acme", "--data-dir", dir, "--max-log-bytes", "5"]),
      ).toBe(0);
      console.log = log;
      const check = openDatabase(join(dir, "turntable.db"));
      const org = (await getOrgBySlug(check, "acme"))!;
      const rows = await listAuditByOp(
        check,
        { orgId: org.id },
        {
          op: "set_quotas",
          outcome: "ok",
          limit: 5,
        },
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.principalKind).toBe("host");
      expect(rows[0]!.input).not.toContain("verif");
      expect((await getOrgBySlug(check, "acme"))!.verifiedAt).toBeNull();
      check.close();
      console.log = () => {};
      expect(await quotasCommand(["verify", "--org", "acme", "--data-dir", dir])).toBe(0);
      expect(await quotasCommand(["verify", "--org", "acme", "--data-dir", dir])).toBe(0);
      console.log = log;
      const after = openDatabase(join(dir, "turntable.db"));
      expect((await getOrgBySlug(after, "acme"))!.verifiedAt).not.toBeNull();
      const v = await listAuditByOp(
        after,
        { orgId: org.id },
        { op: "verify_org", outcome: "ok", limit: 5 },
      );
      after.close();
      expect(v).toHaveLength(1);
      expect(v[0]!.principalKind).toBe("host");
    } finally {
      console.log = log;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("the scheduler reads the trial settings and passes them to the claim", async () => {
    await age(a, 1);
    await queued(a, "s1");
    await queued(a, "s2");
    await queued(a, "s3");
    const world = new FakeWorld();
    const runner: AttemptRunner = () => new Promise(() => {});
    const mk = (env: Record<string, string>) =>
      new Scheduler({
        db,
        runner,
        providers: () => world.provider(),
        globalCap: 50,
        perOrgCap: 5,
        drain: new DrainState(),
        network: new NetworkHealth({ probe: async () => ({ ok: true, targets: [] }) }),
        settings: createSettingsRuntime(settingsRegistry, env),
        now: () => NOW,
      });
    try {
      const capped = await mk({
        TURNTABLE_TRIAL_DAYS: "14",
        TURNTABLE_TRIAL_MAX_CONCURRENT: "1",
      }).tick();
      expect(capped).toBe(1);
      const off = await mk({}).tick();
      expect(off).toBe(2);
    } finally {
      world.dispose();
    }
  });
});
