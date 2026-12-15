// #1082: a run released after days posts every check (all-skipped included), completion without a
// stored check id creates the check, `checks_repost` re-posts a finished run idempotently, and
// `checks_for_sha` says per check whether it reached GitHub.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createAttempt,
  createJob,
  createRun,
  type Db,
  getAttemptCheckRunId,
  listAttempts,
  setProjectChecksMode,
} from "../src/db";
import { listAuditByOp } from "../src/db/repos";
import * as s from "../src/db/schema";
import { CheckReporter, type TokenMinter } from "../src/checks/reporter";
import type { CheckRunBody, CheckRunsApi } from "../src/checks/client";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { Scheduler } from "../src/scheduler";
import { mintToken } from "./ops-helpers";
import { setupChecksWorld } from "./checks-helpers";

function fakeApi() {
  const runs = new Map<string, CheckRunBody>();
  let next = 500;
  const api: CheckRunsApi = {
    async create(_t, _repo, body) {
      const id = String(next++);
      runs.set(id, { ...body });
      return id;
    },
    async update(_t, _repo, id, body) {
      runs.set(id, { ...runs.get(id), ...body });
    },
    async findByExternalId(_t, _repo, _sha, name, externalId) {
      for (const [id, b] of runs) if (b.external_id === externalId && b.name === name) return id;
      return undefined;
    },
    async findByName(_t, _repo, _sha, name) {
      let hit: string | undefined;
      for (const [id, b] of runs) if (b.name === name) hit = id;
      return hit;
    },
  };
  return { api, runs };
}
const auth: TokenMinter = { mint: async () => ({ token: "t" }) };
const DAY = 24 * 3600_000;

let db: Db;
let world: Awaited<ReturnType<typeof setupChecksWorld>>;
beforeEach(async () => {
  world = await setupChecksWorld();
  db = world.db;
  await setProjectChecksMode(db, world.scope, "live");
});

const rep = (api: CheckRunsApi) => new CheckReporter({ db, auth, api, sleep: async () => {} });

const plan = (id: string, over: Record<string, unknown> = {}) => ({
  key: id,
  id,
  name: id,
  needs: [],
  needsIds: [],
  continueOnError: false,
  outputs: {},
  failFast: true,
  ...over,
});

/** A run with `n` jobs whose `if:` is false, created `ageDays` ago and then approved. */
async function agedSkippedRun(n: number, ageDays: number) {
  const run = await createRun(db, world.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "pull_request",
    ref: "refs/pull/7/merge",
    sha: world.sha,
    repo: "acme/web",
  });
  for (let i = 0; i < n; i++) {
    const key = `job${i}`;
    const job = (await createJob(db, world.scope, {
      runId: run.id,
      jobKey: key,
      name: key,
      planned: plan(key, { ifExpr: "github.event_name == 'merge_group'" }),
    }))!;
    await createAttempt(db, world.scope, { jobId: job.id, provider: "fake" });
  }
  const old = Date.now() - ageDays * DAY;
  await db.run(async (h) => {
    await h.orm
      .update(s.jobAttempts)
      .set({ createdAt: old } as never)
      .where(eq(s.jobAttempts.projectId, world.scope.projectId));
    await h.orm
      .update(s.runs)
      .set({
        createdAt: old,
        approval: JSON.stringify({ by: "u", at: Date.now(), head_sha: world.sha }),
      } as never)
      .where(eq(s.runs.id, run.id));
  });
  return run;
}

async function drive(reporter: CheckReporter) {
  const sched = new Scheduler({
    db,
    providers: () => ({}) as never,
    runner: async () => ({ state: "success", exitCode: 0, reason: "ok" }),
    observer: reporter,
    pollMs: 10,
  });
  await sched.tick();
  await sched.idle();
  await sched.tick();
  await reporter.idle();
}

async function op(
  name: string,
  input: Record<string, unknown>,
  role: "operator" | "release_operator",
) {
  const env: DispatchEnv = { registry, db, now: () => Date.now() };
  const token = (await mintToken(db, { orgId: world.org.id }, role)).secret;
  return dispatch(env, { kind: "bearer", token }, name, input);
}

describe("a run released from approval after days", () => {
  test("every check of an all-skipped run is created and completed, whatever its age", async () => {
    const run = await agedSkippedRun(8, 5);
    const { api, runs } = fakeApi();
    await drive(rep(api));
    const posted = [...runs.values()];
    expect(posted.length).toBe(8);
    for (const b of posted) {
      expect(b.status).toBe("completed");
      expect(b.conclusion).toBe("skipped");
    }
    expect(run.id).toBeTruthy();
  });
});

describe("completion without a stored check id", () => {
  test("a settled job still marked queued gets its check created and completed", async () => {
    await agedSkippedRun(1, 0);
    const { api, runs } = fakeApi();
    await drive(rep(api));
    expect(runs.size).toBe(1);
    const [attempt] = await db.run((h) => h.orm.select().from(s.jobAttempts));
    // The id was lost while the queued mark survived.
    await db.run((h) =>
      h.orm
        .update(s.jobAttempts)
        .set({ checkRunId: null, checkQueuedAt: Date.now(), checkQueuedMode: "live" } as never)
        .where(eq(s.jobAttempts.id, attempt!.id)),
    );
    runs.clear();
    const r = rep(api);
    await r.sweepQueued();
    await r.idle();
    expect(runs.size).toBe(1);
    expect([...runs.values()][0]!.status).toBe("completed");
    expect(await getAttemptCheckRunId(db, world.scope, attempt!.id)).not.toBeNull();
  });
});

describe("checks_repost and posted", () => {
  test("re-posts a finished run's checks, idempotently, audited; posted shows the gap", async () => {
    await agedSkippedRun(3, 0);
    const { api, runs } = fakeApi();
    await drive(rep(api));
    expect(runs.size).toBe(3);
    const runId = (await db.run((h) => h.orm.select().from(s.runs)))[0]!.id;

    const posted = async () => {
      const res = await op("checks_for_sha", { sha: world.sha, repo: "acme/web" }, "operator");
      if (!res.ok) throw new Error(res.error.message);
      return (res.output as any).runs[0].jobs.map((j: any) => j.posted) as boolean[];
    };
    expect(await posted()).toEqual([true, true, true]);

    // GitHub lost the checks and the ids are gone here: green here, missing there.
    runs.clear();
    await db.run((h) => h.orm.update(s.jobAttempts).set({ checkRunId: null } as never));
    expect(await posted()).toEqual([false, false, false]);

    expect((await op("checks_repost", { run_id: runId }, "operator")).ok).toBe(false);
    const res = await op("checks_repost", { run_id: runId }, "release_operator");
    if (!res.ok) throw new Error(res.error.message);
    expect((res.output as any).queued.length).toBe(3);

    const r = rep(api);
    r.tick();
    await r.idle();
    expect(runs.size).toBe(3);
    for (const b of runs.values()) expect(b.status).toBe("completed");
    expect(await posted()).toEqual([true, true, true]);

    // Again: the existing checks are updated, never duplicated.
    const again = await op("checks_repost", { run_id: runId }, "release_operator");
    expect(again.ok).toBe(true);
    const r2 = rep(api);
    r2.tick();
    await r2.idle();
    expect(runs.size).toBe(3);

    const audit = await listAuditByOp(db, world.scope, {
      op: "checks_repost",
      outcome: "ok",
      limit: 10,
    });
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(
      (
        await listAttempts(
          db,
          world.scope,
          (await db.run((h) => h.orm.select().from(s.jobs)))[0]!.id,
        )
      ).length,
    ).toBe(1);
  });

  test("a repost updates a check that exists under another external id", async () => {
    await agedSkippedRun(3, 0);
    const { api, runs } = fakeApi();
    await drive(rep(api));
    expect(runs.size).toBe(3);
    // The checks arrived through another path (queued or an earlier attempt): other external ids.
    for (const [id, b] of runs) runs.set(id, { ...b, external_id: `attempt-${id}` });
    const runId = (await db.run((h) => h.orm.select().from(s.runs)))[0]!.id;
    const res = await op("checks_repost", { run_id: runId }, "release_operator");
    expect(res.ok).toBe(true);
    const r = rep(api);
    r.tick();
    await r.idle();
    expect(runs.size).toBe(3);
    for (const b of runs.values()) expect(b.status).toBe("completed");
  });

  test("is not an MCP tool", () => {
    expect(registry.get("checks_repost")?.mcp).toBe(false);
  });
});
