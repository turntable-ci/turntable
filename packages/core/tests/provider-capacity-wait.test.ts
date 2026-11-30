// provider_capacity (#806): a wait for room inside the provider's create is recorded on the running
// attempt at its edges only, and get_run and job_steps show it with the time spent.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex, tarDirectory } from "@turntable/act-runner";
import type { CreateOptions, SandboxSpec } from "@turntable/provider-sdk";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import {
  createAttempt,
  ensureLocalTenant,
  getAttempt,
  listAttempts,
  openDatabase,
  updateAttempt,
} from "../src/db";
import { dispatch, registry } from "../src/ops";
import { eq } from "drizzle-orm";
import * as s from "../src/db/schema";
import { recordCapacityWait } from "../src/db/repos/lease";
import { workerStore } from "../src/scheduler/act-runner";
import { dbRunStore } from "../src/run/store";
import { runLocal } from "../src/run/run-local";
import { mintToken, seedWorld } from "./ops-helpers";

const tmp = mkdtempSync(join(tmpdir(), "tt-capwait-"));
const world = new FakeWorld({ hostPaths: [tmp], exec: { tickSeconds: 1 } });
afterAll(() => {
  world.dispose();
  rmSync(tmp, { recursive: true, force: true });
});

test("store: start sets the reason, end books the time and clears it; ops show both", async () => {
  const { db, a } = await seedWorld();
  const token = (await mintToken(db, { orgId: a.orgId }, "reader")).secret;
  const attempt = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "fake" }))!;
  await updateAttempt(db, a.scope, attempt.id, { state: "running" });
  const store = dbRunStore(db, a.scope);
  const call = async (op: string, input: unknown) => {
    const res = await dispatch({ registry, db }, { kind: "bearer", token }, op, input);
    if (!res.ok) throw new Error(`${op}: ${res.error.code}`);
    return res.output as any;
  };

  const t0 = Date.now() - 5000;
  await store.setCapacityWait!(attempt.id, "start", t0);
  const steps = await call("job_steps", { job_id: a.jobId });
  expect(steps.waiting_reason).toBe("provider_capacity");
  expect(steps.queued_ms_by_reason.provider_capacity).toBeGreaterThanOrEqual(5000);
  const run = await call("get_run", { run_id: a.runId });
  expect(run.jobs[0].waiting_reason).toBe("provider_capacity");
  expect(run.jobs[0].attempts.at(-1).waiting_reason).toBe("provider_capacity");

  await store.setCapacityWait!(attempt.id, "end", t0 + 7000);
  const after = await call("job_steps", { job_id: a.jobId });
  expect(after.waiting_reason).toBeNull();
  expect(after.queued_ms_by_reason.provider_capacity).toBe(7000);
  // a stray second end changes nothing
  await store.setCapacityWait!(attempt.id, "end", t0 + 9000);
  expect((await getAttempt(db, a.scope, attempt.id))!.waitedMs).toContain("7000");
});

test("job-exec: a provider that waits reports start and end once each, and no write per poll", async () => {
  const db = openDatabase(":memory:");
  const scope = await ensureLocalTenant(db);
  const dir = mkdtempSync(join(tmp, "t-"));
  writeFileSync(join(dir, "act"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const bytes = await tarDirectory(dir, ["act"]);
  const repoDir = mkdtempSync(join(tmp, "r-"));
  writeFileSync(join(repoDir, "README.md"), "hi\n");
  const repoTarball = await tarDirectory(repoDir, ["README.md"]);

  const base = world.provider();
  const seen: string[] = [];
  let writes = 0;
  const store = dbRunStore(db, scope);
  const counted = {
    ...store,
    setCapacityWait: async (id: string, ev: "start" | "end", at: number) => {
      writes++;
      await store.setCapacityWait!(id, ev, at);
    },
  };
  const provider = Object.create(base) as typeof base;
  provider.create = async (spec: SandboxSpec, opts?: CreateOptions) => {
    // Many poll rounds inside the provider: the hook is only told of the edges.
    opts?.onCapacityWait?.("start");
    seen.push("start");
    await Bun.sleep(80);
    const [att] = await listAttempts(db, scope, (await firstJob())!);
    expect(att!.waitingReason).toBe("provider_capacity");
    opts?.onCapacityWait?.("end");
    seen.push("end");
    await Bun.sleep(80);
    return base.create(spec, opts);
  };
  const firstJob = async () =>
    (await db.run((h) => h.orm.query.jobs.findFirst()))?.id as string | undefined;

  const result = await runLocal({
    provider,
    providerName: "fake",
    store: counted,
    workflowPath: ".github/workflows/ci.yml",
    workflowYaml:
      "name: t\non: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
    job: "hello",
    event: "push",
    ref: "refs/heads/main",
    sha: "a".repeat(40),
    commitMessage: "m",
    actor: "d",
    headBranch: "main",
    repoTarball,
    image: "unused",
    out: () => {},
    planRoot: join(mkdtempSync(join(tmp, "p-")), "tt"),
    readFile: () => undefined,
    act: { bytes, sha256: sha256Hex(bytes) },
    pollMs: 30,
  });
  expect(seen).toEqual(["start", "end"]);
  expect(writes).toBe(2);
  const [att] = await listAttempts(db, scope, (await firstJob())!);
  expect(att!.id).toBe(result.attemptId);
  expect(att!.waitingReason).toBeNull();
  expect(JSON.parse(att!.waitedMs ?? "{}").provider_capacity).toBeGreaterThanOrEqual(50);
});

test("scheduler path: the lease-fenced store records edges, and workerStore maps it", async () => {
  const { db, a } = await seedWorld();
  const attempt = (await createAttempt(db, a.scope, { jobId: a.jobId, provider: "fake" }))!;
  await updateAttempt(db, a.scope, attempt.id, { state: "running" });
  await db.run((h) =>
    h.orm.update(s.jobAttempts).set({ leaseOwner: "w1" }).where(eq(s.jobAttempts.id, attempt.id)),
  );
  const t0 = Date.now() - 4000;
  // another owner's write is dropped
  expect(await recordCapacityWait(db, a.scope, attempt.id, "w2", "start", t0)).toBe(false);
  expect((await getAttempt(db, a.scope, attempt.id))!.waitingReason).toBeNull();

  const ctxStore = {
    setCapacityWait: async (ev: "start" | "end", at: number) => {
      await recordCapacityWait(db, a.scope, attempt.id, "w1", ev, at);
    },
  };
  const ws = workerStore({ store: ctxStore } as unknown as Parameters<typeof workerStore>[0]);
  expect(typeof ws.setCapacityWait).toBe("function");
  await ws.setCapacityWait!(attempt.id, "start", t0);
  expect((await getAttempt(db, a.scope, attempt.id))!.waitingReason).toBe("provider_capacity");
  await ws.setCapacityWait!(attempt.id, "end", t0 + 3000);
  const done = (await getAttempt(db, a.scope, attempt.id))!;
  expect(done.waitingReason).toBeNull();
  expect(JSON.parse(done.waitedMs ?? "{}").provider_capacity).toBe(3000);
  // a store without the method yields none, so job-exec skips the hook
  expect(
    workerStore({ store: {} } as unknown as Parameters<typeof workerStore>[0]).setCapacityWait,
  ).toBeUndefined();
});

test("job-exec: a create that throws after a wait still books the wait", async () => {
  const db = openDatabase(":memory:");
  const scope = await ensureLocalTenant(db);
  const dir = mkdtempSync(join(tmp, "t-"));
  writeFileSync(join(dir, "act"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const bytes = await tarDirectory(dir, ["act"]);
  const repoDir = mkdtempSync(join(tmp, "r-"));
  writeFileSync(join(repoDir, "README.md"), "hi\n");
  const repoTarball = await tarDirectory(repoDir, ["README.md"]);
  const base = world.provider();
  const store = dbRunStore(db, scope);
  // Slow writes: the end edge is still in flight when create rejects.
  const slow = {
    ...store,
    setCapacityWait: async (id: string, ev: "start" | "end", at: number) => {
      await Bun.sleep(30);
      await store.setCapacityWait!(id, ev, at);
    },
  };
  const provider = Object.create(base) as typeof base;
  provider.create = async (_spec: SandboxSpec, opts?: CreateOptions) => {
    opts?.onCapacityWait?.("start");
    await Bun.sleep(80);
    opts?.onCapacityWait?.("end");
    throw new Error("waited: no capacity");
  };
  const result = await runLocal({
    provider,
    providerName: "fake",
    store: slow,
    workflowPath: ".github/workflows/ci.yml",
    workflowYaml:
      "name: t\non: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
    job: "hello",
    event: "push",
    ref: "refs/heads/main",
    sha: "a".repeat(40),
    commitMessage: "m",
    actor: "d",
    headBranch: "main",
    repoTarball,
    image: "unused",
    out: () => {},
    planRoot: join(mkdtempSync(join(tmp, "p-")), "tt"),
    readFile: () => undefined,
    act: { bytes, sha256: sha256Hex(bytes) },
    pollMs: 30,
  });
  const att = (await getAttempt(db, scope, result.attemptId))!;
  expect(att.state).not.toBe("running");
  expect(att.waitingReason).toBeNull();
  expect(JSON.parse(att.waitedMs ?? "{}").provider_capacity).toBeGreaterThanOrEqual(50);
});
