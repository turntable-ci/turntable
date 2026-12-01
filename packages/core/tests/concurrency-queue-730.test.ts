// #730: `concurrency_queue_max` queues pending runs of a concurrency group in order instead of
// replacing the older one (GitHub's rule). Off (0, the default), behaviour is unchanged.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  createPolledRun,
  type Db,
  getRun,
  groupBlocked,
  putStoredSetting,
  setRunStatus,
} from "../src/db";
import { effectiveConcurrencyQueueMax } from "../src/ops/setting-guard";
import { seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let t: Tenant;

beforeEach(async () => {
  ({ db, a: t } = await seedWorld());
});

async function push(n: number): Promise<string> {
  const queueMax = await effectiveConcurrencyQueueMax(undefined, db, t.orgId, t.projectId);
  const res = await createPolledRun(db, t.scope, {
    repo: "acme/app",
    provider: "test",
    queueMax,
    run: {
      workflowPath: ".github/workflows/q.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: String(n).padStart(40, "0"),
      concurrencyGroup: "deploy",
    },
    jobs: [{ key: "j", name: "j", needs: [] }],
  });
  return res!.run.id;
}

const statusOf = async (id: string) => (await getRun(db, t.scope, id))?.status;

async function setMax(n: number): Promise<void> {
  await putStoredSetting(
    db,
    { kind: "project", id: t.projectId, orgId: t.orgId },
    "concurrency_queue_max",
    n,
    "test",
    Date.now(),
  );
}

describe("concurrency_queue_max (#730)", () => {
  test("off by default: a newer pending run replaces the older pending one", async () => {
    expect(await effectiveConcurrencyQueueMax(undefined, db, t.orgId, t.projectId)).toBe(0);
    const r1 = await push(1);
    await setRunStatus(db, t.scope, r1, "running");
    const r2 = await push(2);
    const r3 = await push(3);
    expect(await statusOf(r1)).toBe("running");
    expect(await statusOf(r2)).toBe("cancelled");
    expect(await statusOf(r3)).toBe("queued");
  });

  test("on: three pushes to one group wait in order, none replaced", async () => {
    await setMax(5);
    const r1 = await push(1);
    await setRunStatus(db, t.scope, r1, "running");
    const r2 = await push(2);
    const r3 = await push(3);
    const r4 = await push(4);
    expect(await statusOf(r2)).toBe("queued");
    expect(await statusOf(r3)).toBe("queued");
    expect(await statusOf(r4)).toBe("queued");
    // Each waits for every older run, so they start r1, r2, r3, r4.
    const blocked = async (id: string) => groupBlocked(db, (await getRun(db, t.scope, id))!);
    expect(await blocked(r2)).toBe(true);
    await setRunStatus(db, t.scope, r1, "success");
    expect(await blocked(r2)).toBe(false);
    expect(await blocked(r3)).toBe(true);
    await setRunStatus(db, t.scope, r2, "success");
    expect(await blocked(r3)).toBe(false);
    expect(await blocked(r4)).toBe(true);
  });

  test("on: the cap cancels the oldest waiting run, never the running one", async () => {
    await setMax(2);
    const r1 = await push(1);
    await setRunStatus(db, t.scope, r1, "running");
    const r2 = await push(2);
    const r3 = await push(3);
    const r4 = await push(4);
    expect(await statusOf(r1)).toBe("running");
    expect(await statusOf(r2)).toBe("cancelled");
    expect(await statusOf(r3)).toBe("queued");
    expect(await statusOf(r4)).toBe("queued");
  });

  test("on: with nothing started, the run next to start keeps its place", async () => {
    await setMax(1);
    const r1 = await push(1);
    const r2 = await push(2);
    const r3 = await push(3);
    expect(await statusOf(r1)).toBe("queued");
    expect(await statusOf(r2)).toBe("cancelled");
    expect(await statusOf(r3)).toBe("queued");
  });
});
