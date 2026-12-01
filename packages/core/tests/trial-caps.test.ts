import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  claimNextAttempt,
  createAttempt,
  createJob,
  createRun,
  listEvents,
  setOrgQuotas,
  type Db,
} from "../src/db";
import * as s from "../src/db/schema";
import { trialDaysSetting, settingsRegistry } from "../src/settings/definitions";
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
  test("a new org cannot exceed its trial cap; an older org is not capped", async () => {
    await age(a, 1);
    await age(b, 60);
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

  test("a stored quota row lifts the trial caps", async () => {
    await age(a, 1);
    await setOrgQuotas(db, a.orgId, { maxConcurrent: 3 }, "test", NOW);
    await queued(a, "x1");
    await queued(a, "x2");
    expect(await claim(true)).toBeDefined();
    expect(await claim(true)).toBeDefined();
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
});
