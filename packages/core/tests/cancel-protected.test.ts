// `cancel_protected` (#894): an agent token may not cancel a protected or release run by default,
// and every cancel records who did it as `cancelled by token:<id>` (the #895 format). Runs on both dialects.
import { beforeEach, describe, expect, test } from "bun:test";
import { createJob, createAttempt, createRun, type Db, listAudit } from "../src/db";
import { putStoredSetting } from "../src/db/repos/settings";
import { dispatch, registry } from "../src/ops";
import { CANCEL_PROTECTED, settingsRegistry } from "../src/settings/definitions";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
const REFUSED =
  "agent tokens may not cancel protected or release runs in this project (cancel_protected)";

beforeEach(async () => {
  ({ db, a } = await seedWorld());
});

async function runOf(trustClass: string) {
  const run = await createRun(db, a.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: trustClass === "trusted_pr" ? "pull_request" : "push",
    ref: "refs/heads/main",
    sha: "b".repeat(40),
    trust: JSON.stringify({
      class: trustClass,
      workflowHash: "h",
      reasons: [],
      facts: {},
      decidedAt: 1_800_000_000_000,
    }),
  });
  const job = (await createJob(db, a.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
  await createAttempt(db, a.scope, { jobId: job.id, provider: "test" });
  return run.id;
}
let lastTokenId = "";
const cancel = async (kind: "agent" | "person", runId: string, name = "bot", reason?: string) => {
  const t = await mintToken(db, a.scope, "operator", { kind, name });
  lastTokenId = t.id;
  return dispatch({ registry, db }, { kind: "bearer", token: t.secret }, "cancel", {
    run_id: runId,
    ...(reason === undefined ? {} : { reason }),
  });
};
const reader = async (runId: string) => {
  const t = await mintToken(db, a.scope, "reader", { kind: "person", name: "viewer" });
  return dispatch({ registry, db }, { kind: "bearer", token: t.secret }, "get_run", {
    run_id: runId,
  });
};
const setPolicy = (v: string) =>
  putStoredSetting(
    db,
    { kind: "project", id: a.projectId, orgId: a.orgId },
    "cancel_protected",
    v,
    "t",
    1,
  );

describe("cancel_protected", () => {
  test("the definition: project scope, default humans, not MCP-editable", () => {
    expect(settingsRegistry.get("cancel_protected")).toMatchObject({
      scope: "project",
      default: "humans",
      mcpEditable: false,
      toml: "cancel_protected",
    });
    expect(CANCEL_PROTECTED).toEqual(["humans", "agents_with_reason", "operators", "any"]);
  });

  test("an agent token is refused on a protected push run, and the refusal is audited", async () => {
    const id = await runOf("protected");
    const r = await cancel("agent", id);
    expect(!r.ok && r.error.code).toBe("forbidden");
    expect(!r.ok && r.error.message).toBe(REFUSED);
    const audit = await listAudit(db, { orgId: a.orgId });
    expect(audit.some((e) => e.op === "cancel" && e.outcome !== "ok")).toBe(true);
    const run = await reader(id);
    expect(run.ok && JSON.stringify(run.output)).not.toContain("cancelled by");
  });

  test("a release run is refused for an agent likewise", async () => {
    const r = await cancel("agent", await runOf("release"));
    expect(!r.ok && r.error.message).toBe(REFUSED);
  });

  test("an agent token still cancels a trusted_pr run", async () => {
    const r = await cancel("agent", await runOf("trusted_pr"));
    expect(r.ok).toBe(true);
  });

  test("a person token cancels a protected run by default", async () => {
    expect((await cancel("person", await runOf("protected"))).ok).toBe(true);
  });

  test("operators and any let an agent token cancel a protected run", async () => {
    for (const mode of ["operators", "any"]) {
      await setPolicy(mode);
      expect((await cancel("agent", await runOf("protected"))).ok).toBe(true);
    }
  });

  test("agents_with_reason: refused without a reason, allowed with one and shown", async () => {
    await setPolicy("agents_with_reason");
    const id = await runOf("protected");
    for (const r of [await cancel("agent", id), await cancel("agent", id, "bot", "   ")]) {
      expect(!r.ok && r.error.code).toBe("forbidden");
      expect(!r.ok && r.error.message).toContain("must give a reason");
    }
    expect((await cancel("agent", id, "bot", "superseded by hotfix")).ok).toBe(true);
    const run = await reader(id);
    expect(JSON.stringify(run.ok && run.output)).toContain(
      `cancelled by token:${lastTokenId}: superseded by hotfix`,
    );
  });

  test("agents_with_reason: a person needs no reason, and a reason over 500 characters is invalid", async () => {
    await setPolicy("agents_with_reason");
    expect((await cancel("person", await runOf("protected"))).ok).toBe(true);
    const r = await cancel("agent", await runOf("protected"), "bot", "x".repeat(501));
    expect(r.ok).toBe(false);
  });

  test("humans set explicitly still refuses an agent", async () => {
    await setPolicy("humans");
    const r = await cancel("agent", await runOf("protected"));
    expect(!r.ok && r.error.message).toBe(REFUSED);
  });
});

describe("the recorded cause", () => {
  test("get_run cancel_reason names the cancelling principal", async () => {
    const id = await runOf("trusted_pr");
    expect((await cancel("agent", id, "ci-agent")).ok).toBe(true);
    const run = await reader(id);
    if (!run.ok) throw new Error(run.error.message);
    const attempts = (
      run.output as { jobs: { attempts: { cancel_reason: string | null }[] }[] }
    ).jobs.flatMap((j) => j.attempts);
    expect(attempts.map((x) => x.cancel_reason)).toEqual([`cancelled by token:${lastTokenId}`]);
  });

  test("a person token is named by its id", async () => {
    const id = await runOf("protected");
    expect((await cancel("person", id, "alice-laptop")).ok).toBe(true);
    const run = await reader(id);
    expect(JSON.stringify(run.ok && run.output)).toContain(
      `cancelled by token:${lastTokenId}`,
    );
  });
});
