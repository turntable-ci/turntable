// Named approval gates (#816): a job bound to a gate waits, or fails, until a person approves the
// run's exact sha; a new sha needs a new approval; only a person with the role approves.
import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  claimNextAttempt,
  createOrg,
  createPolledRun,
  createProject,
  type Db,
  getJob,
  listAttempts,
  listJobs,
  openDatabase,
  schema,
  type Scope,
  listEvents,
} from "../src/db";
import { approveRun } from "../src/db/repos/approve";
import { rerunJobs } from "../src/db/repos/rerun";
import { dispatch, type DispatchEnv, registry, type Principal } from "../src/ops";
import { mintToken } from "./ops-helpers";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
let db: Db;
let orgId: string;
let scope: Scope;
let env: DispatchEnv;
let admin: Principal;
let t = 1_700_000_000_000;

const planned = (environment: string) => ({
  key: "migrate",
  id: "migrate",
  name: "migrate",
  needs: [],
  needsIds: [],
  environment,
  continueOnError: false,
  outputs: {},
  failFast: true,
});

async function makeRun(sha: string, environment = "migration-approval") {
  t += 1000;
  const res = await createPolledRun(db, scope, {
    repo: "acme/app",
    provider: "test",
    now: t,
    run: {
      workflowPath: `.github/workflows/ci-${t}.yml`,
      event: "pull_request",
      ref: "refs/pull/1/merge",
      sha,
      actor: "octo",
    },
    jobs: [{ key: "migrate", name: "migrate", needs: [], planned: planned(environment) }],
  });
  return res!.run.id;
}

const person = (role: "member" | "admin" | "owner" = "admin"): Principal => ({
  kind: "member",
  id: "user-1",
  orgId,
  role,
});
const as = (principal: Principal, op: string, input: Record<string, unknown>) =>
  dispatch(env, { kind: "principal", principal }, op, { project: "app", ...input });
async function ok<T = any>(principal: Principal, op: string, input: Record<string, unknown>) {
  const r = await as(principal, op, input);
  if (!r.ok) throw new Error(`${op}: ${r.error.code} ${r.error.message}`);
  return r.output as T;
}
const jobOf = async (runId: string) => (await listJobs(db, scope, runId))[0]!;

beforeEach(async () => {
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "acme", name: "Acme" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  orgId = org.id;
  scope = { orgId, projectId: project.id };
  env = { registry, db, now: () => t };
  admin = person("admin");
  await ok(admin, "set_approval_gate", { name: "migration-approval" });
});

describe("a job bound to a gate", () => {
  test("waits with waiting_reason approval until its sha is approved", async () => {
    const runId = await makeRun(SHA_A);
    const job = await jobOf(runId);
    expect(job.state).toBe("awaiting_approval");
    expect(job.approvalKind).toBe("gate");
    const [attempt] = await listAttempts(db, scope, job.id);
    expect(attempt!.waitingReason).toBe("approval");
    // Not claimable while it waits.
    expect(
      await claimNextAttempt(db, {
        owner: "w1",
        now: t,
        leaseMs: 60_000,
        globalCap: 9,
        perOrgCap: 9,
      }),
    ).toBeUndefined();

    const r = await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    expect(r).toMatchObject({ created: true, released: 1 });
    expect((await getJob(db, scope, job.id))!.state).toBe("queued");
    const claimed = await claimNextAttempt(db, {
      owner: "w1",
      now: t,
      leaseMs: 60_000,
      globalCap: 9,
      perOrgCap: 9,
    });
    expect(claimed?.job.id).toBe(job.id);
  });

  test("a new push needs a new approval: the approval is bound to the exact sha", async () => {
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    const sameSha = await jobOf(await makeRun(SHA_A));
    expect(sameSha.state).toBe("queued");

    const newPush = await jobOf(await makeRun(SHA_B));
    expect(newPush.state).toBe("awaiting_approval");
    // Approving the old sha again does not release the new one.
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    expect((await getJob(db, scope, newPush.id))!.state).toBe("awaiting_approval");
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_B });
    expect((await getJob(db, scope, newPush.id))!.state).toBe("queued");
  });

  test("a revoked approval holds the next run at that sha again", async () => {
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    const r = await ok(admin, "revoke_gate", { gate: "migration-approval", sha: SHA_A });
    expect(r.revoked).toBe(1);
    expect((await jobOf(await makeRun(SHA_A))).state).toBe("awaiting_approval");
    const listed = await ok(admin, "approval_gates", { sha: SHA_A });
    expect(listed.gates[0]).toMatchObject({ name: "migration-approval", approved: false });
    expect(listed.approvals[0].revoked_at).not.toBeNull();
  });

  test("revoking matches the gate name case-insensitively", async () => {
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    const r = await ok(admin, "revoke_gate", { gate: "Migration-Approval", sha: SHA_A });
    expect(r.revoked).toBe(1);
    expect((await jobOf(await makeRun(SHA_A))).state).toBe("awaiting_approval");
  });

  test("fails fast with a clear reason when the gate says fail", async () => {
    await ok(admin, "set_approval_gate", { name: "migration-approval", on_unapproved: "fail" });
    const runId = await makeRun(SHA_A);
    const job = await jobOf(runId);
    expect(job.state).toBe("failure");
    const [attempt] = await listAttempts(db, scope, job.id);
    expect(attempt!.errorClass).toBe("approval_gate:migration-approval: sha not approved");
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    expect((await jobOf(await makeRun(SHA_A))).state).toBe("queued");
  });

  test("an environment that is not a gate runs as before", async () => {
    expect((await jobOf(await makeRun(SHA_A, "staging"))).state).toBe("queued");
  });
});

describe("who may approve", () => {
  test("a token, even release_operator, is refused: it is a person's call", async () => {
    const tok = (await mintToken(db, { orgId }, "release_operator")).secret;
    const r = await dispatch(env, { kind: "bearer", token: tok }, "approve_gate", {
      project: "app",
      gate: "migration-approval",
      sha: SHA_A,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("forbidden");
    expect((await jobOf(await makeRun(SHA_A))).state).toBe("awaiting_approval");
  });

  test("the gate's min_role decides: a member cannot approve an admin gate", async () => {
    const r = await as(person("member"), "approve_gate", {
      gate: "migration-approval",
      sha: SHA_A,
    });
    expect(r.ok).toBe(false);
    await ok(admin, "set_approval_gate", { name: "migration-approval", min_role: "member" });
    const again = await as(person("member"), "approve_gate", {
      gate: "migration-approval",
      sha: SHA_A,
    });
    expect(again.ok).toBe(true);
  });

  test("a web session without a passkey step-up is refused", async () => {
    const r = await as(
      { kind: "session", id: "user-1", orgId, role: "owner", sessionHash: "x".repeat(16) },
      "approve_gate",
      { gate: "migration-approval", sha: SHA_A },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("step_up_required");
  });

  test("an unknown gate and a protected environment name are refused", async () => {
    const r = await as(admin, "approve_gate", { gate: "nope", sha: SHA_A });
    expect(r.ok).toBe(false);
    const p = await as(admin, "set_approval_gate", { name: "production" });
    expect(p.ok).toBe(false);
  });
});

describe("review fixes", () => {
  test("approving a held run does not release a gate-bound job without the gate's approval", async () => {
    for (const cls of ["untrusted_pr", "untrusted_author"]) {
      t += 1000;
      const made = (await createPolledRun(db, scope, {
        repo: "acme/app",
        provider: "test",
        now: t,
        run: {
          workflowPath: `.github/workflows/held-${t}.yml`,
          event: "pull_request",
          ref: "refs/pull/2/merge",
          sha: SHA_A,
          actor: "octo",
          trust: JSON.stringify({ class: cls, workflowHash: "h".repeat(8) }),
        },
        jobs: [
          { key: "migrate", name: "migrate", needs: [], planned: planned("migration-approval") },
        ],
        hold: true,
      }))!;
      await approveRun(db, scope, made.run.id, {
        headSha: SHA_A,
        workflowHash: "h".repeat(8),
        by: "label",
      });
      const job = await jobOf(made.run.id);
      expect(job.state).toBe("awaiting_approval");
      expect(job.approvalKind).toBe("gate");
    }
    // The gate's own approval then releases them.
    const r = await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    expect(r.released).toBe(2);
  });

  test("rerunning a held run's gate job waits for the hold again, then for the gate", async () => {
    t += 1000;
    const made = (await createPolledRun(db, scope, {
      repo: "acme/app",
      provider: "test",
      now: t,
      run: {
        workflowPath: `.github/workflows/held-${t}.yml`,
        event: "pull_request",
        ref: "refs/pull/2/merge",
        sha: SHA_A,
        actor: "octo",
        trust: JSON.stringify({ class: "untrusted_pr", workflowHash: "h".repeat(8) }),
      },
      jobs: [
        { key: "migrate", name: "migrate", needs: [], planned: planned("migration-approval") },
      ],
      hold: true,
    }))!;
    const runId = made.run.id;
    const hold = { headSha: SHA_A, workflowHash: "h".repeat(8), by: "label" };
    await approveRun(db, scope, runId, hold);
    await ok(admin, "approve_gate", { gate: "migration-approval", sha: SHA_A });
    expect((await jobOf(runId)).state).toBe("queued");
    await db.orm
      .update(schema.jobs)
      .set({ state: "failure" } as never)
      .where(eq(schema.jobs.id, (await jobOf(runId)).id));
    const r = await rerunJobs(db, scope, { runId, jobs: ["migrate"], reason: "again" });
    expect(r?.reruns[0]?.state).toBe("awaiting_approval");
    expect((await jobOf(runId)).approvalKind).toBe("untrusted_author");
    // The hold's approval comes first, then the gate (already approved at this sha).
    await approveRun(db, scope, runId, hold);
    expect((await jobOf(runId)).state).toBe("queued");
  });

  test("approving a held run announces the gate hold once for its jobs", async () => {
    t += 1000;
    const made = (await createPolledRun(db, scope, {
      repo: "acme/app",
      provider: "test",
      now: t,
      run: {
        workflowPath: `.github/workflows/held-${t}.yml`,
        event: "pull_request",
        ref: "refs/pull/2/merge",
        sha: SHA_A,
        actor: "octo",
        trust: JSON.stringify({ class: "untrusted_pr", workflowHash: "h".repeat(8) }),
      },
      jobs: [
        { key: "m1", name: "m1", needs: [], planned: planned("migration-approval") },
        { key: "m2", name: "m2", needs: [], planned: planned("migration-approval") },
      ],
      hold: true,
    }))!;
    const runId = made.run.id;
    // An org-wide caller (approve_run) must still emit project-scoped events.
    await approveRun(db, { orgId: scope.orgId }, runId, {
      headSha: SHA_A,
      workflowHash: "h".repeat(8),
      by: "label",
    });
    const evs = await listEvents(db, scope, { after: 0, limit: 500, types: ["approval.required"] });
    expect(
      evs
        .filter((e) => e.runId === runId && e.type === "approval.required")
        .every((e) => e.projectId === scope.projectId),
    ).toBe(true);
    const mine = evs
      .map((e) => JSON.parse(e.payload))
      .filter((p) => String(p.hold_key).startsWith(runId));
    expect(mine.map((p) => [p.hold_key, p.approval_kind]).sort()).toEqual([
      [runId, "untrusted_author"],
      [`${runId}:migration-approval`, "gate"],
    ]);
  });

  test("a web session needs a step-up to define or delete a gate", async () => {
    const owner: Principal = { kind: "session", id: "u", orgId, role: "owner" };
    for (const [op, input] of [
      ["set_approval_gate", { name: "x-gate" }],
      ["delete_approval_gate", { name: "migration-approval" }],
    ] as const) {
      const r = await as(owner, op, input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).toContain("step-up");
    }
  });

  test("environment names match case-insensitively", async () => {
    const runId = await makeRun(SHA_A, "Migration-Approval");
    expect((await jobOf(runId)).state).toBe("awaiting_approval");
    expect((await as(admin, "set_approval_gate", { name: "Production" })).ok).toBe(false);
    const r = await ok(admin, "approve_gate", { gate: "MIGRATION-approval", sha: SHA_A });
    expect(r.released).toBe(1);
  });
});
