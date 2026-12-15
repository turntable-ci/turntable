// `cancel_protected` (#894, default loosened to operators in #1090): an agent token may cancel a
// protected or release run by default; `humans` and `agents_with_reason` tighten it. // and every cancel records who did it as `cancelled by token:<id>` (the #895 format). Runs on both dialects.
import { beforeEach, describe, expect, test } from "bun:test";
import { createJob, createAttempt, createRun, type Db, listAudit } from "../src/db";
import { putStoredSetting } from "../src/db/repos/settings";
import { type DispatchEnv, dispatch, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { loadSettingsRuntime } from "../src/settings/boot";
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
  test("the definition: project scope, default operators, not MCP-editable", () => {
    expect(settingsRegistry.get("cancel_protected")).toMatchObject({
      scope: "project",
      default: "operators",
      mcpEditable: false,
      toml: "cancel_protected",
    });
    expect(CANCEL_PROTECTED).toEqual(["humans", "agents_with_reason", "operators", "any"]);
  });

  test("with no stored value an agent cancels a release run with no reason, audited", async () => {
    const id = await runOf("release");
    const r = await cancel("agent", id);
    expect(r.ok).toBe(true);
    const audit = await listAudit(db, { orgId: a.orgId });
    expect(audit.some((e) => e.op === "cancel" && e.outcome === "ok")).toBe(true);
  });

  test("an agent token is refused on a protected push run, and the refusal is audited", async () => {
    await setPolicy("humans");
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
    await setPolicy("humans");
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
    await setPolicy("humans");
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
    expect(JSON.stringify(run.ok && run.output)).toContain(`cancelled by token:${lastTokenId}`);
  });
});

describe("loosening cancel_protected (#1090)", () => {
  const rt = () => loadSettingsRuntime({ registry: settingsRegistry, env: {} });
  const asInstance = async (input: Record<string, unknown>) => {
    const { secret } = await createInstanceTokenFromCli(db, { name: "ops" });
    return dispatch(
      { registry, db, settings: rt(), allowInstance: true } as DispatchEnv,
      { kind: "bearer", token: secret },
      "instance_set_setting",
      { key: "cancel_protected", target_org: "org-a", target_project: a.projectSlug, ...input },
    );
  };
  const asOwner = (value: string) =>
    dispatch(
      { registry, db, settings: rt() },
      { kind: "principal", principal: { kind: "member", id: "o", orgId: a.orgId, role: "owner" } },
      "set_setting",
      { key: "cancel_protected", project: a.projectSlug, value },
    );

  test("the definition is instance-admin only, not tighten_only, and names each loosening", () => {
    const d = settingsRegistry.get("cancel_protected")!;
    expect(d.trust).toBeUndefined();
    expect(d.instanceAdminOnly).toBe(true);
    expect(d.loosens!("humans", "agents_with_reason").length).toBe(1);
    expect(d.loosens!("humans", "operators").length).toBe(1);
    expect(d.loosens!("humans", "any").length).toBe(1);
    expect(d.loosens!("operators", "agents_with_reason")).toEqual([]);
    expect(d.loosens!("any", "humans")).toEqual([]);
  });

  test("the instance administrator needs a reason, and the audit row carries it", async () => {
    await setPolicy("humans");
    const no = await asInstance({ value: "agents_with_reason" });
    expect(no.ok).toBe(false);
    expect(no.ok ? "" : no.error.message).toContain("reason");
    const r = await asInstance({ value: "agents_with_reason", reason: "unattended agents" });
    expect(r.ok).toBe(true);
    const audit = await listAudit(db, { orgId: a.orgId });
    const by = audit.find((x) => x.op === "cancel_protected.loosened_by_instance")!;
    expect(JSON.parse(by.input)).toMatchObject({
      from: "humans",
      to: "agents_with_reason",
      reason: "unattended agents",
    });
    expect(by.input).toContain("agent token may cancel");
  });

  test("the instance administrator loosens humans to operators with a reason only", async () => {
    await setPolicy("humans");
    expect((await asInstance({ value: "operators" })).ok).toBe(false);
    expect(
      (await asInstance({ value: "operators", reason: "agents cancel what they run" })).ok,
    ).toBe(true);
  });

  test("an org owner may tighten but not loosen; an agent token cannot loosen", async () => {
    expect((await asOwner("agents_with_reason")).ok).toBe(true);
    expect((await asOwner("operators")).ok).toBe(false);
    expect((await asInstance({ value: "any", reason: "r" })).ok).toBe(true);
    expect((await asOwner("humans")).ok).toBe(true);
    expect((await asOwner("operators")).ok).toBe(false);
    const t = await mintToken(db, a.scope, "release_operator", { kind: "agent", name: "bot" });
    const r = await dispatch(
      { registry, db, settings: rt() },
      { kind: "bearer", token: t.secret },
      "set_setting",
      { key: "cancel_protected", project: a.projectSlug, value: "any" },
    );
    expect(r.ok).toBe(false);
  });

  test("after an instance loosening, an agent cancels a release run only with a reason", async () => {
    await setPolicy("humans");
    expect((await asInstance({ value: "agents_with_reason", reason: "r" })).ok).toBe(true);
    const id = await runOf("release");
    expect((await cancel("agent", id)).ok).toBe(false);
    expect((await cancel("agent", id, "bot", "superseded")).ok).toBe(true);
  });
});
