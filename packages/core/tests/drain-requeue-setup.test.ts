// A drain hands back attempts that have not started act (#827): no exec and no adopt block (and no credential once a sandbox exists, #835), so no user code ran. Attempts with an adopt block are still waited for.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import {
  countRunningByAdoptability,
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  drainCutLabel,
  getJob,
  listAttempts,
  openDatabase,
  recordExec,
  recordLateSandbox,
  recordTrustClass,
  type Scope,
} from "../src/db";
import { SecretRegistry } from "@turntable/redact";
import { executeJob } from "../src/run/job-exec";
import {
  DrainState,
  Scheduler,
  sweepUndestroyedSandboxes,
  type AttemptRunner,
} from "../src/scheduler";
import { workerStore } from "../src/scheduler/act-runner";

let db: Db;
let scope: Required<Scope>;
let world: FakeWorld;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "org-a", name: "org-a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  scope = { orgId: org.id, projectId: project.id };
  world = new FakeWorld();
});
afterEach(() => world.dispose());

async function queue(key: string) {
  const run = await createRun(db, scope, {
    workflowPath: "w.yml",
    event: "pull_request",
    ref: "refs/pull/1/merge",
    sha: "a".repeat(40),
  });
  const job = (await createJob(db, scope, { runId: run.id, jobKey: key, name: key }))!;
  await createAttempt(db, scope, { jobId: job.id, provider: "fake" });
  return job;
}

/**
 * A runner that follows the production order: it records `adopt_spec` first (as the act runner
 * does before `run()`), then creates the sandbox (slow: held open by a gate), and only then
 * records `sandbox_id`. A stop that lands during the create settles as soon as it returns, with
 * the sandbox destroyed by id and nothing recorded, like job-exec does.
 */
function setup(opts: { execStarted?: boolean } = {}) {
  const created: string[] = [];
  const destroyed: string[] = [];
  const gates: (() => void)[] = [];
  const runner: AttemptRunner = async (ctx) => {
    await recordExec(db, scope, ctx.attempt.id, ctx.attempt.leaseOwner!, {
      adoptSpec: '{"v":1}',
    });
    const p = world.provider();
    await new Promise<void>((open) => {
      gates.push(open);
      ctx.signal.addEventListener("abort", () => open());
    });
    const sb = await p.create({
      name: "job",
      labels: {},
      ttlSeconds: 600,
      network: { egress: "none" },
    });
    created.push(sb.id);
    if (!ctx.signal.aborted) {
      await recordExec(db, scope, ctx.attempt.id, ctx.attempt.leaseOwner!, { sandboxId: sb.id });
      await new Promise<void>((open) => {
        gates.push(open);
        ctx.signal.addEventListener("abort", () => open());
      });
    }
    // The runner's own teardown: destroy by id, as a supersede does.
    await p.destroy(sb.id);
    destroyed.push(sb.id);
    return ctx.signal.aborted
      ? {
          state: "cancelled",
          reason: "stopped",
          ...(opts.execStarted ? { execStarted: true } : {}),
        }
      : { state: "success", reason: "ok" };
  };
  const drain = new DrainState();
  const sched = new Scheduler({
    db,
    runner,
    providers: () => world.provider(),
    globalCap: 50,
    perOrgCap: 50,
    drain,
  });
  return { sched, drain, created, destroyed, gates };
}

async function until(f: () => Promise<boolean>) {
  for (let i = 0; i < 200 && !(await f()); i++) await Bun.sleep(10);
}

/** Lets every runner that waits on a gate carry on and finish. */
async function release(s: ReturnType<typeof setup>) {
  for (let i = 0; i < 20; i++) {
    for (const g of s.gates.splice(0)) g();
    await Bun.sleep(10);
  }
  await s.sched.idle();
}

describe("drain requeues attempts that have not started act (#827)", () => {
  test("an attempt creating its sandbox is requeued within the drain: sandbox destroyed once, no rerun, no failure", async () => {
    const job = await queue("build");
    const s = setup();
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    const [row] = await listAttempts(db, scope, job.id);
    expect(row).toMatchObject({ sandboxId: null, execId: null, adoptBlock: null });
    expect(row!.adoptSpec).not.toBeNull();
    expect(await countRunningByAdoptability(db)).toMatchObject({
      adoptable: 0,
      notAdoptable: 1,
      notAdoptableSetup: 1,
      notAdoptableBlocked: 0,
    });

    const out = await s.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    expect(s.created).toHaveLength(1);
    expect(s.destroyed).toEqual(s.created);
    expect((await getJob(db, scope, job.id))?.state).toBe("queued");
    const attempts = await listAttempts(db, scope, job.id);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ state: "infra_error", errorClass: "drain_cut" });
    expect(drainCutLabel(attempts[0]!.errorClass)).toBe("cancelled by deploy drain");
    // The new attempt carries no rerun reason: the rerun budget is untouched.
    expect(attempts[1]).toMatchObject({ state: "queued" });
    expect(attempts[1]!.rerunReason ?? null).toBeNull();
    // The queue stays drained: nothing new started.
    expect(s.created).toHaveLength(1);
  });

  test("a protected attempt creating its sandbox is requeued too (no sandbox, no exec)", async () => {
    const job = await queue("deploy");
    const s = setup();
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    const [att] = await listAttempts(db, scope, job.id);
    expect(await recordTrustClass(db, scope, att!.id, att!.leaseOwner!, "protected")).toBe(true);
    const out = await s.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    expect((await getJob(db, scope, job.id))?.state).toBe("queued");
  });

  test("an attempt with an adopt block is waited for, then left cut on timeout", async () => {
    const job = await queue("secure");
    const s = setup();
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    const [att] = await listAttempts(db, scope, job.id);
    await recordExec(db, scope, att!.id, att!.leaseOwner!, { adoptBlock: "job token" });
    expect(await countRunningByAdoptability(db)).toMatchObject({
      notAdoptable: 1,
      notAdoptableSetup: 0,
      notAdoptableBlocked: 1,
    });

    const out = await s.sched.drainAndWait(300, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(1);
    expect(s.destroyed).toEqual([]);
    expect((await getJob(db, scope, job.id))?.state).toBe("running");
    expect(await listAttempts(db, scope, job.id)).toHaveLength(1);
    await release(s);
  });

  test("an attempt with a recorded sandbox and a credential-free spec is requeued, sandbox destroyed by id (#835)", async () => {
    const job = await queue("uploading");
    const s = setup();
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    s.gates.shift()!();
    await until(async () => (await listAttempts(db, scope, job.id))[0]!.sandboxId !== null);
    expect(await countRunningByAdoptability(db)).toMatchObject({
      notAdoptableSetup: 1,
      notAdoptableBlocked: 0,
    });
    const out = await s.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    expect(s.destroyed).toEqual(s.created);
    expect(s.destroyed).toHaveLength(1);
    expect((await getJob(db, scope, job.id))?.state).toBe("queued");
    expect((await listAttempts(db, scope, job.id))[1]!.rerunReason ?? null).toBeNull();
  });

  test("a protected attempt with a recorded credential-free sandbox is requeued too (#835)", async () => {
    const job = await queue("deploy");
    const s = setup();
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    s.gates.shift()!();
    await until(async () => (await listAttempts(db, scope, job.id))[0]!.sandboxId !== null);
    const [att] = await listAttempts(db, scope, job.id);
    expect(await recordTrustClass(db, scope, att!.id, att!.leaseOwner!, "protected")).toBe(true);
    const out = await s.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    expect((await getJob(db, scope, job.id))?.state).toBe("queued");
  });

  test("a protected attempt cut after act's exec latch closed is not requeued (#835)", async () => {
    const job = await queue("deploy");
    const s = setup({ execStarted: true });
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    s.gates.shift()!();
    await until(async () => (await listAttempts(db, scope, job.id))[0]!.sandboxId !== null);
    const [att] = await listAttempts(db, scope, job.id);
    expect(await recordTrustClass(db, scope, att!.id, att!.leaseOwner!, "protected")).toBe(true);
    await s.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect((await getJob(db, scope, job.id))?.state).not.toBe("queued");
    expect(await listAttempts(db, scope, job.id)).toHaveLength(1);
  });

  test("an attempt with a recorded sandbox and a credential in its spec is waited for and counts as blocked (#835)", async () => {
    const job = await queue("proxied");
    const s = setup();
    expect(await s.sched.tick()).toBe(1);
    await until(async () => s.gates.length === 1);
    const [att] = await listAttempts(db, scope, job.id);
    await recordExec(db, scope, att!.id, att!.leaseOwner!, { adoptSpec: '{"v":1,"oidc":true}' });
    s.gates.shift()!();
    await until(async () => (await listAttempts(db, scope, job.id))[0]!.sandboxId !== null);
    expect(await s.sched.requeueSetup()).toBe(0);
    expect(await countRunningByAdoptability(db)).toMatchObject({
      notAdoptableSetup: 0,
      notAdoptableBlocked: 1,
    });
    await release(s);
  });

  test("two attempts: only the one without an adopt block is requeued, no sandbox leaks", async () => {
    const a = await queue("a");
    const b = await queue("b");
    const s = setup();
    expect(await s.sched.tick()).toBe(2);
    await until(async () => s.gates.length === 2);
    const [attA] = await listAttempts(db, scope, a.id);
    await recordExec(db, scope, attA!.id, attA!.leaseOwner!, { adoptBlock: "secrets proxy" });
    expect(await s.sched.requeueSetup()).toBe(1);
    await until(async () => (await getJob(db, scope, b.id))?.state === "queued");
    expect((await getJob(db, scope, a.id))?.state).toBe("running");
    await release(s);
    expect(new Set(s.destroyed).size).toBe(s.destroyed.length);
    expect(s.destroyed.sort()).toEqual(s.created.sort());
  });
});

describe("job-exec races the sandbox create against a stop (#827)", () => {
  test("a stop during a slow provider.create settles at once and destroys the late sandbox by id", async () => {
    const prov = world.provider();
    const made = prov.create.bind(prov);
    let openCreate: () => void = () => {};
    const slow = new Promise<void>((r) => (openCreate = r));
    let createdId: string | undefined;
    // A real provider's create takes no signal: it ignores the stop and returns later.
    prov.create = async (spec) => {
      await slow;
      const sb = await made(spec);
      createdId = sb.id;
      return sb;
    };
    const destroyed: string[] = [];
    const destroy = prov.destroy.bind(prov);
    prov.destroy = async (id: string) => {
      destroyed.push(id);
      await destroy(id);
    };
    const ac = new AbortController();
    const run = executeJob(
      {
        provider: prov,
        store: {
          setSandbox: async () => {},
          finishJob: async () => {},
          appendLog: async () => {},
          recordStep: async () => {},
        },
        out: () => {},
        registry: new SecretRegistry(),
        image: "img",
        repoTarball: new Uint8Array(1),
        egress: "none" as const,
        signal: ac.signal,
      } as never,
      { runId: "r", jobId: "j", attemptId: "a" },
      {} as never,
    );
    await Bun.sleep(20);
    ac.abort("drain_cut");
    const out = await run;
    expect(out.state).toBe("cancelled");
    expect(destroyed).toEqual([]);
    openCreate();
    await until(async () => destroyed.length === 1);
    expect(destroyed).toEqual([createdId!]);
  });
});

describe("drain waits for the late sandbox of a cut attempt (#827)", () => {
  test("a create that settles 50 ms after the cut: the sandbox is recorded, then destroyed, before the drain returns", async () => {
    const job = await queue("build");
    const events: string[] = [];
    const prov = world.provider();
    const made = prov.create.bind(prov);
    const destroy = prov.destroy.bind(prov);
    let cutSeen: () => void = () => {};
    const cut = new Promise<void>((r) => (cutSeen = r));
    // A create that takes no signal: it finishes 50 ms after the drain cut stopped the attempt.
    prov.create = async (spec) => {
      await cut;
      await Bun.sleep(50);
      const sb = await made(spec);
      events.push(`created ${sb.id}`);
      return sb;
    };
    prov.destroy = async (id: string) => {
      await Bun.sleep(30);
      await destroy(id);
      events.push(`destroyed ${id}`);
    };
    const runner: AttemptRunner = async (ctx) => {
      await recordExec(db, scope, ctx.attempt.id, ctx.attempt.leaseOwner!, {
        adoptSpec: '{"v":1}',
      });
      ctx.signal.addEventListener("abort", () => cutSeen());
      const out = await executeJob(
        {
          provider: prov,
          store: {
            setSandbox: async (_a: string, id: string) => {
              events.push(`recorded ${id}`);
            },
            setSandboxDestroyed: async (_a: string) => {
              events.push("marked destroyed");
            },
            finishJob: async () => {},
            appendLog: async () => {},
            recordStep: async () => {},
          },
          out: () => {},
          registry: new SecretRegistry(),
          image: "img",
          repoTarball: new Uint8Array(1),
          egress: "none" as const,
          signal: ctx.signal,
          ...(ctx.track ? { track: ctx.track } : {}),
        } as never,
        { runId: ctx.run.id, jobId: ctx.job.id, attemptId: ctx.attempt.id },
        {} as never,
      );
      return { state: out.state, reason: out.reason };
    };
    const sched = new Scheduler({
      db,
      runner,
      providers: () => prov,
      globalCap: 50,
      perOrgCap: 50,
      drain: new DrainState(),
    });
    expect(await sched.tick()).toBe(1);
    await Bun.sleep(30);
    const out = await sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    // Returned only after the destroy, and the id was recorded first.
    expect(events).toHaveLength(4);
    expect(events[0]).toMatch(/^created /);
    const id = events[0]!.slice("created ".length);
    expect(events).toEqual([
      `created ${id}`,
      `recorded ${id}`,
      `destroyed ${id}`,
      "marked destroyed",
    ]);
    expect((await getJob(db, scope, job.id))?.state).toBe("queued");
  });

  test("a failed late destroy is logged with the sandbox id, not swallowed", async () => {
    const prov = world.provider();
    prov.destroy = async () => {
      throw new Error("boom");
    };
    const lines: string[] = [];
    let open: () => void = () => {};
    const slow = new Promise<void>((r) => (open = r));
    const made = prov.create.bind(prov);
    let id = "";
    prov.create = async (spec) => {
      await slow;
      const sb = await made(spec);
      id = sb.id;
      return sb;
    };
    const ac = new AbortController();
    const tracked: Promise<void>[] = [];
    const run = executeJob(
      {
        provider: prov,
        store: {
          setSandbox: async () => {},
          finishJob: async () => {},
          appendLog: async () => {},
          recordStep: async () => {},
        },
        out: (s: string) => lines.push(s),
        registry: new SecretRegistry(),
        image: "img",
        repoTarball: new Uint8Array(1),
        egress: "none" as const,
        signal: ac.signal,
        track: (w: Promise<void>) => tracked.push(w),
      } as never,
      { runId: "r", jobId: "j", attemptId: "a" },
      {} as never,
    );
    await Bun.sleep(20);
    ac.abort("superseded or cancelled");
    await run;
    open();
    const settled = await Promise.allSettled(tracked);
    expect(lines.join("")).toContain(`could not destroy late sandbox ${id}`);
    // Under a scheduler the tracker logs this rejection through its log sink.
    expect(String((settled[0] as PromiseRejectedResult).reason)).toContain(id);
  });
});

describe("a late sandbox is recorded on the settled attempt row, through the real store (#827)", () => {
  /** A runner wired like production: executeJob over the scheduler's own lease-fenced store. */
  function lateWorld(opts: { destroyFails?: boolean } = {}) {
    const prov = world.provider();
    const made = prov.create.bind(prov);
    const destroy = prov.destroy.bind(prov);
    let stopSeen: () => void = () => {};
    const stop = new Promise<void>((r) => (stopSeen = r));
    const destroyed: string[] = [];
    const logs: string[] = [];
    let createdId = "";
    // A create that takes no signal: it finishes 50 ms after the stop.
    prov.create = async (spec) => {
      await stop;
      await Bun.sleep(50);
      const sb = await made(spec);
      createdId = sb.id;
      return sb;
    };
    prov.destroy = async (id: string) => {
      destroyed.push(id);
      if (opts.destroyFails) throw new Error("boom");
      await destroy(id);
    };
    const runner: AttemptRunner = async (ctx) => {
      await recordExec(db, scope, ctx.attempt.id, ctx.attempt.leaseOwner!, {
        adoptSpec: '{"v":1}',
      });
      ctx.signal.addEventListener("abort", () => stopSeen());
      const out = await executeJob(
        {
          provider: prov,
          store: workerStore(ctx),
          out: () => {},
          registry: new SecretRegistry(),
          image: "img",
          repoTarball: new Uint8Array(1),
          egress: "none" as const,
          signal: ctx.signal,
          ...(ctx.track ? { track: ctx.track } : {}),
        } as never,
        { runId: ctx.run.id, jobId: ctx.job.id, attemptId: ctx.attempt.id },
        {} as never,
      );
      return { state: out.state, reason: out.reason };
    };
    const sched = new Scheduler({
      db,
      runner,
      providers: () => prov,
      globalCap: 50,
      perOrgCap: 50,
      drain: new DrainState(),
      log: (m) => logs.push(m),
    });
    return { sched, destroyed, logs, id: () => createdId };
  }

  test("drain cut: sandbox_id and sandbox_destroyed_at are set on the cut attempt row", async () => {
    const job = await queue("build");
    const w = lateWorld();
    expect(await w.sched.tick()).toBe(1);
    await Bun.sleep(30);
    const out = await w.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    expect(w.destroyed).toEqual([w.id()]);
    const rows = await listAttempts(db, scope, job.id);
    const cut = rows.find((r) => r.state !== "queued" && r.state !== "running")!;
    expect(cut.sandboxId).toBe(w.id());
    expect(cut.sandboxDestroyedAt).not.toBeNull();
    expect((await getJob(db, scope, job.id))?.state).toBe("queued");
  });

  test("cancel: sandbox_id and sandbox_destroyed_at are set on the cancelled attempt row", async () => {
    const job = await queue("build");
    const w = lateWorld();
    expect(await w.sched.tick()).toBe(1);
    await Bun.sleep(30);
    const [running] = await listAttempts(db, scope, job.id);
    expect(w.sched.abort([running!.id])).toBe(1);
    await w.sched.idle();
    await until(async () => (await listAttempts(db, scope, job.id))[0]?.sandboxDestroyedAt != null);
    expect(w.destroyed).toEqual([w.id()]);
    const [row] = await listAttempts(db, scope, job.id);
    expect(row!.state).toBe("cancelled");
    expect(row!.sandboxId).toBe(w.id());
    expect(row!.sandboxDestroyedAt).not.toBeNull();
  });

  test("a failed late destroy leaves sandbox_id set for the sweep, and the scheduler log names it", async () => {
    const job = await queue("build");
    const w = lateWorld({ destroyFails: true });
    expect(await w.sched.tick()).toBe(1);
    await Bun.sleep(30);
    const out = await w.sched.drainAndWait(30_000, "deploy", { handoff: true, handoffEveryMs: 20 });
    expect(out.remaining).toBe(0);
    const rows = await listAttempts(db, scope, job.id);
    const cut = rows.find((r) => r.state !== "queued" && r.state !== "running")!;
    expect(cut.sandboxId).toBe(w.id());
    expect(cut.sandboxDestroyedAt).toBeNull();
    expect(w.logs.join("\n")).toContain(`could not destroy late sandbox ${w.id()}`);
    // The boot sweep finds it by the recorded id.
    const prov = world.provider();
    const swept: string[] = [];
    prov.destroy = async (id: string) => void swept.push(id);
    const res = await sweepUndestroyedSandboxes(db, () => prov, {
      now: () => Date.now() + 3_600_000,
    });
    expect(res.destroyed).toBe(1);
    expect(swept).toEqual([w.id()]);
  });

  test("recordLateSandbox is write-once: it never overwrites a recorded sandbox", async () => {
    const job = await queue("build");
    const [att] = await listAttempts(db, scope, job.id);
    expect(await recordLateSandbox(db, scope, att!.id, { sandboxId: "sb-first" })).toBe(true);
    expect(await recordLateSandbox(db, scope, att!.id, { sandboxId: "sb-second" })).toBe(false);
    expect((await listAttempts(db, scope, job.id))[0]?.sandboxId).toBe("sb-first");
  });
});
