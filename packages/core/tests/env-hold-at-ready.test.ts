// A job in a protected environment is held only if it would run (#1092): a false `if:` or a skipped
// need resolves it to `skipped` with no approval, and a job that would run is still held.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  ensureLocalTenant,
  listJobs,
  transitionJob,
  openDatabase,
  type Db,
  type Scope,
} from "../src/db";
import { approveRun } from "../src/db/repos/approve";
import { listEvents } from "../src/db/repos/events";
import { setEnvPolicy } from "../src/db/repos/approvals";
import { createPolledRun } from "../src/db/repos/poll";
import { resolveDependents } from "../src/db/repos/readiness";
import { workflowReadiness } from "../src/scheduler/workflow-readiness";
import { SHA } from "./github-stub";

let db: Db;
let scope: Scope;
beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
  await setEnvPolicy(db, scope.orgId, {
    environment: "production",
    required: 1,
    allowAuthorApproval: false,
    by: "t",
    now: 1,
  });
});

const job = (key: string, o: { needs?: string[]; ifExpr?: string; environment?: string } = {}) => ({
  key,
  name: key,
  needs: o.needs ?? [],
  planned: {
    key,
    name: key,
    id: key,
    needs: o.needs ?? [],
    needsIds: o.needs ?? [],
    ...(o.ifExpr === undefined ? {} : { ifExpr: o.ifExpr }),
    ...(o.environment === undefined ? {} : { environment: o.environment }),
  },
});

const create = (jobs: ReturnType<typeof job>[]) =>
  createPolledRun(db, scope, {
    repo: "acme/web",
    provider: "docker",
    readiness: workflowReadiness,
    jobs,
    run: { workflowPath: "w.yml", event: "push", ref: "refs/heads/main", sha: SHA("a") },
  });
const states = async (runId: string) =>
  Object.fromEntries((await listJobs(db, scope, runId)).map((j) => [j.jobKey, j.state]));

describe("environment hold at readiness", () => {
  test("a protected job with a false if: is skipped, never held, and the run succeeds", async () => {
    const res = await create([
      job("build"),
      job("ship", { ifExpr: "false", environment: "production" }),
    ]);
    const st = await states(res!.run.id);
    expect(st.ship).toBe("skipped");
    expect(res!.run.status).not.toBe("awaiting_approval");
    // Never held, so no approval prompt is ever emitted for it.
    const ev = await listEvents(db, scope, { after: 0, limit: 100, types: ["approval.required"] });
    expect(ev).toHaveLength(0);
  });

  test("a protected job whose only need is skipped is skipped with no approval", async () => {
    const res = await create([
      job("gate", { ifExpr: "false" }),
      job("ship", { needs: ["gate"], environment: "production" }),
    ]);
    const st = await states(res!.run.id);
    expect(st.gate).toBe("skipped");
    expect(st.ship).toBe("skipped");
  });

  test("a protected job that would run is still held before any step", async () => {
    const res = await create([job("build"), job("ship", { environment: "production" })]);
    const st = await states(res!.run.id);
    expect(st.ship).toBe("awaiting_approval");
    expect(st.build).toBe("queued");
  });

  test("a held protected job is resolved when its need fails later", async () => {
    const res = await create([
      job("build"),
      job("ship", { needs: ["build"], environment: "production" }),
    ]);
    expect((await states(res!.run.id)).ship).toBe("awaiting_approval");
    const build = (await listJobs(db, scope, res!.run.id)).find((j) => j.jobKey === "build")!;
    await transitionJob(db, scope, build.id, "running");
    await transitionJob(db, scope, build.id, "failure", { exitCode: 1 });
    await resolveDependents(db, scope, res!.run.id, workflowReadiness);
    expect((await states(res!.run.id)).ship).toBe("skipped");
  });

  test("approving a held release run skips a protected job with a false if:", async () => {
    const res = await createPolledRun(db, scope, {
      repo: "acme/web",
      provider: "docker",
      readiness: workflowReadiness,
      hold: true,
      jobs: [job("ship", { ifExpr: "false", environment: "production" })],
      run: {
        workflowPath: "w.yml",
        event: "push",
        ref: "refs/tags/v1",
        sha: SHA("a"),
        trust: JSON.stringify({ class: "release", workflowHash: "h".repeat(8) }),
      },
    });
    expect((await states(res!.run.id)).ship).toBe("awaiting_approval");
    await approveRun(db, scope, res!.run.id, {
      headSha: SHA("a"),
      workflowHash: "h".repeat(8),
      by: "someone",
    });
    expect((await states(res!.run.id)).ship).toBe("skipped");
  });
});
