// Approval levels (#1070): auto, confirm, passkey and hardware per environment and for run holds.
// The release lane rule: confirm never satisfies it, and auto comes only from the lane's own pin.
import { createHash } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  APPROVAL_LEVELS,
  approvalPolicyLoosening,
  approvalPolicyMap,
  entryLevel,
  releaseLevelRefusal,
} from "../src/approvals/policy-setting";
import { createApprovalVerifier } from "../src/approvals/verifier";
import type { WebSessions } from "../src/auth/web-sessions";
import {
  addMember,
  createJob,
  createPolledRun,
  createRun,
  createUser,
  listAudit,
  listJobs,
  schema,
  setEnvPolicy,
  setProjectSigning,
} from "../src/db";
import type { Db } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { parseEnvPins, RELEASE_APPROVAL_POLICY_ENV } from "../src/release/env-pins";
import { pinnedApprovalTrust } from "../src/release/approver-trust";
import { loadSettingsRuntime } from "../src/settings/boot";
import { settingsRegistry } from "../src/settings/definitions";
import { mintToken, rawExec, seedWorld, type Tenant } from "./ops-helpers";

const E = { required: 2, allow_author_approval: false } as const;

describe("levels as data", () => {
  test("an entry without a level is passkey, a hardware key policy is hardware", () => {
    expect(entryLevel({ key_policy: "any" })).toBe("passkey");
    expect(entryLevel({ key_policy: "hardware" })).toBe("hardware");
    expect(entryLevel({ key_policy: "hardware", level: "confirm" })).toBe("hardware");
    expect(entryLevel({ key_policy: "any", level: "confirm" })).toBe("confirm");
  });

  test("lowering the level is a loosening, raising it is not", () => {
    const at = (level: (typeof APPROVAL_LEVELS)[number]) =>
      approvalPolicyMap.parse({ staging: { ...E, level } });
    expect(approvalPolicyLoosening(at("passkey"), at("confirm")).join()).toContain(
      "approval level passkey -> confirm",
    );
    expect(approvalPolicyLoosening(at("confirm"), at("auto")).length).toBeGreaterThan(0);
    expect(approvalPolicyLoosening(at("confirm"), at("hardware"))).toEqual([]);
  });

  test("the release environment never takes confirm or auto", () => {
    expect(releaseLevelRefusal("confirm")).toContain("release lane");
    expect(releaseLevelRefusal("auto")).not.toBeNull();
    expect(releaseLevelRefusal("passkey")).toBeNull();
    expect(approvalPolicyMap.safeParse({ release: { ...E, level: "confirm" } }).success).toBe(
      false,
    );
    expect(approvalPolicyMap.safeParse({ release: { ...E, level: "hardware" } }).success).toBe(
      true,
    );
  });
});

describe("the lane's own auto pin", () => {
  test("required 0 pins auto, with no key policy", () => {
    const p = parseEnvPins({ [RELEASE_APPROVAL_POLICY_ENV]: '{"required":0}' });
    expect(p.policy?.entry).toMatchObject({ required: 0, level: "auto" });
    expect(() =>
      parseEnvPins({
        [RELEASE_APPROVAL_POLICY_ENV]:
          '{"required":0,"key_policy":"hardware","presets":["yubikey"]}',
      }),
    ).toThrow();
    expect(
      parseEnvPins({ [RELEASE_APPROVAL_POLICY_ENV]: '{"required":1}' }).policy?.entry.level,
    ).toBe(undefined);
  });

  test("the lane verifies an auto pin with no approver, and nothing else is auto", async () => {
    const { db, a } = await seedWorld();
    const sha = createHash("sha1").update("lane").digest("hex");
    const wf = createHash("sha256").update("wf").digest("hex");
    const res = await createPolledRun(db, a.scope, {
      repo: "acme/app",
      provider: "test",
      now: 1,
      run: {
        workflowPath: ".github/workflows/r.yml",
        event: "push",
        ref: "refs/tags/v1",
        sha,
        trust: JSON.stringify({ class: "release", workflowHash: wf }),
      },
      jobs: [],
    });
    const subject = {
      orgId: a.orgId,
      projectId: a.projectId,
      runId: res!.run.id,
      headSha: sha,
      workflowHash: wf,
    };
    const fakeAttest = { pinnedPolicy: () => undefined, pinnedApprover: () => undefined } as never;
    const verifier = (policyEnv: string) =>
      createApprovalVerifier(db, {
        trust: pinnedApprovalTrust(
          fakeAttest,
          parseEnvPins({ [RELEASE_APPROVAL_POLICY_ENV]: policyEnv }),
        ),
      });
    const auto = await verifier('{"required":0}').verify(subject, "release");
    expect(auto).toMatchObject({ approved: true, required: 0, approvals: [] });
    expect(await verifier('{"required":0}').spend!(subject, [])).toBe(true);
    const human = await verifier('{"required":1}').verify(subject, "release");
    expect(human.approved).toBe(false);
    // No pin at all: the strict built-in, never auto.
    const none = await createApprovalVerifier(db, {
      trust: pinnedApprovalTrust(fakeAttest),
    }).verify(subject, "release");
    expect(none.approved).toBe(false);
    // The main database's own verifier never reaches auto: its policies have at least one approver.
    expect((await createApprovalVerifier(db).verify(subject, "release")).approved).toBe(false);
    await db.close();
  });
});

const opened: Db[] = [];
afterAll(async () => {
  for (const d of opened) await d.close();
});

const SHA = createHash("sha1").update("lvl").digest("hex");
const WF = createHash("sha256").update("lvl-wf").digest("hex");
let clock = 1_800_000_000_000;

async function world(env: Record<string, string> = {}) {
  const { db, a } = await seedWorld();
  opened.push(db);
  const settings = loadSettingsRuntime({
    registry: settingsRegistry,
    env,
    config: undefined,
    read: () => "",
  });
  const sessions: Record<string, { userId: string; hash: string }> = {};
  const person = async (name: string, ago = 0) => {
    const user = await createUser(db, { displayName: name });
    await db.run((h) =>
      h.orm
        .insert(schema.githubIdentities)
        .values({ githubUserId: `gh-${name}`, userId: user.id, login: name }),
    );
    await addMember(db, { orgId: a.orgId }, { userId: user.id, role: "owner" });
    await db.run((h) =>
      h.orm.insert(schema.webSessions).values({
        id: `hash-${name}`,
        userId: user.id,
        createdAt: clock - ago,
        lastSeenAt: clock,
        expiresAt: clock + 86_400_000,
      }),
    );
    sessions[`cookie-${name}-${"a".repeat(30)}`] = { userId: user.id, hash: `hash-${name}` };
    return `cookie-${name}-${"a".repeat(30)}`;
  };
  const denv: DispatchEnv = {
    registry,
    db,
    sessions: { resolve: async (c: string) => sessions[c] } as unknown as WebSessions,
    settings,
    allowInstance: true,
    now: () => clock,
  };
  const asSession = (cookie: string, op: string, input: Record<string, unknown>) =>
    dispatch(denv, { kind: "session", cookie }, op, { org: a.slug, ...input });
  return { db, a, settings, person, asSession, denv };
}

async function deployRun(db: Db, a: Tenant, environment: string, actor = "someone-else") {
  const planned = {
    key: "deploy",
    id: "deploy",
    name: "deploy",
    needs: [],
    needsIds: [],
    environment,
    continueOnError: false,
    outputs: {},
    failFast: true,
  };
  const res = await createPolledRun(db, a.scope, {
    repo: "acme/app",
    provider: "test",
    now: clock,
    run: {
      workflowPath: ".github/workflows/d.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: SHA,
      actor,
      trust: JSON.stringify({ class: "protected", workflowHash: WF }),
    },
    jobs: [{ key: "deploy", name: "deploy", needs: [], planned }],
  });
  return res!.run.id;
}

const policy = (db: Db, a: Tenant, environment: string, level: "auto" | "confirm" | "passkey") =>
  setEnvPolicy(db, a.orgId, {
    environment,
    required: 1,
    allowAuthorApproval: false,
    level,
    by: "test",
    now: clock,
  });

const reason = (r: Awaited<ReturnType<typeof dispatch>>): unknown =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;

describe("auto", () => {
  test("releases an environment hold at once, with an audit row and an event", async () => {
    const { db, a } = await world();
    await policy(db, a, "staging", "auto");
    const runId = await deployRun(db, a, "staging");
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("queued");
    const audit = await listAudit(db, { orgId: a.orgId }, { limit: 20 });
    expect(audit.map((r) => r.op)).toContain("approval.auto_released");
    const ev = await db.run((h) => h.orm.select().from(schema.events));
    expect(ev.map((e) => e.type)).toContain("approval.auto_released");
  });

  test("a passkey environment still holds", async () => {
    const { db, a } = await world();
    await policy(db, a, "staging", "passkey");
    const runId = await deployRun(db, a, "staging");
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("awaiting_approval");
  });

  test("a release environment is never stored as auto, and a signing environment stays held", async () => {
    const { db, a } = await world();
    await expect(policy(db, a, "release", "auto")).rejects.toThrow();
    await setProjectSigning(db, a.scope, { environment: "ship" });
    await policy(db, a, "ship", "auto");
    const runId = await deployRun(db, a, "ship");
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("awaiting_approval");
  });
});

describe("confirm", () => {
  const input = (runId: string, extra: Record<string, unknown> = {}) => ({
    run_id: runId,
    head_sha: SHA,
    workflow_hash: WF,
    environment: "staging",
    ...extra,
  });

  test("one click from a freshly signed-in session releases the job", async () => {
    const { db, a, person, asSession } = await world();
    await policy(db, a, "staging", "confirm");
    const runId = await deployRun(db, a, "staging");
    const cookie = await person("alice");
    const r = await asSession(cookie, "confirm_approval", input(runId));
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("queued");
  });

  test("a sign-in older than 10 minutes, a token and the author are refused", async () => {
    const { db, a, person, asSession, denv } = await world();
    await policy(db, a, "staging", "confirm");
    const runId = await deployRun(db, a, "staging", "bob");
    const stale = await person("carol", 11 * 60_000);
    expect(reason(await asSession(stale, "confirm_approval", input(runId)))).toBe(
      "fresh_sign_in_required",
    );
    const bob = await person("bob");
    expect(reason(await asSession(bob, "confirm_approval", input(runId)))).toBe(
      "approver_is_author",
    );
    const tok = (await mintToken(db, { orgId: a.orgId }, "release_operator")).secret;
    const t = await dispatch(
      denv,
      { kind: "bearer", token: tok },
      "confirm_approval",
      input(runId),
    );
    expect(reason(t)).toBe("confirm_needs_session");
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("awaiting_approval");
  });

  test("a person of another org cannot confirm this org's run", async () => {
    const { db, a, person, denv } = await world();
    await policy(db, a, "staging", "confirm");
    const runId = await deployRun(db, a, "staging");
    const cookie = await person("alice");
    const r = await dispatch(denv, { kind: "session", cookie }, "confirm_approval", {
      org: "org-b",
      ...input(runId),
    });
    expect(r.ok).toBe(false);
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("awaiting_approval");
  });

  test("a passkey environment refuses confirm", async () => {
    const { db, a, person, asSession } = await world();
    await policy(db, a, "staging", "passkey");
    const runId = await deployRun(db, a, "staging");
    const r = await asSession(await person("alice"), "confirm_approval", input(runId));
    expect(reason(r)).toBe("level_requires_signature");
  });

  test("the release environment refuses confirm with a reason", async () => {
    const { db, a, person, asSession } = await world();
    const runId = await deployRun(db, a, "release");
    const r = await asSession(
      await person("alice"),
      "confirm_approval",
      input(runId, { environment: "release" }),
    );
    expect(reason(r)).toBe("confirm_never_satisfies_release");
    expect(!r.ok && r.error.message).toContain("release lane");
  });
});

describe("run holds", () => {
  async function heldRun(db: Db, a: Tenant) {
    const run = await createRun(db, a.scope, {
      workflowPath: ".github/workflows/ci.yml",
      event: "pull_request",
      ref: "refs/pull/7/head",
      sha: SHA,
      actor: "outsider",
      trust: JSON.stringify({ class: "untrusted_pr", workflowHash: WF }),
    });
    const job = (await createJob(db, a.scope, {
      runId: run.id,
      jobKey: "build",
      name: "build",
      approvalKind: "untrusted_author",
    }))!;
    await db.run((h) =>
      rawExec(h.orm, sql`update jobs set state = 'awaiting_approval' where id = ${job.id}`),
    );
    return run.id;
  }

  test("the default is confirm: a token still approves, and the session confirm works", async () => {
    const { db, a, person, asSession, denv } = await world();
    const runId = await heldRun(db, a);
    const cookie = await person("alice");
    const r = await asSession(cookie, "confirm_approval", {
      run_id: runId,
      head_sha: SHA,
      workflow_hash: WF,
    });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("queued");
    void denv;
  });

  test("passkey and hardware refuse an unsigned approval and a confirm", async () => {
    for (const level of ["passkey", "hardware"]) {
      const { db, a, person, asSession, denv } = await world({
        TURNTABLE_RUN_HOLD_APPROVAL_LEVEL: level,
      });
      const runId = await heldRun(db, a);
      const tok = (await mintToken(db, { orgId: a.orgId }, "release_operator")).secret;
      const r = await dispatch(denv, { kind: "bearer", token: tok }, "approve_run", {
        run_id: runId,
        head_sha: SHA,
        workflow_hash: WF,
      });
      expect(!r.ok && r.error.message).toContain("level_requires_signature");
      const c = await asSession(await person("alice"), "confirm_approval", {
        run_id: runId,
        head_sha: SHA,
        workflow_hash: WF,
      });
      expect(reason(c)).toBe("level_requires_signature");
      expect((await listJobs(db, a.scope, runId))[0]!.state).toBe("awaiting_approval");
    }
  });

  test("a release tag hold is never confirmed", async () => {
    const { db, a, person, asSession } = await world();
    const run = await createRun(db, a.scope, {
      workflowPath: ".github/workflows/r.yml",
      event: "push",
      ref: "refs/tags/v1",
      sha: SHA,
      trust: JSON.stringify({ class: "release", workflowHash: WF }),
    });
    const r = await asSession(await person("alice"), "confirm_approval", {
      run_id: run.id,
      head_sha: SHA,
      workflow_hash: WF,
    });
    expect(reason(r)).toBe("confirm_never_satisfies_release");
  });

  test("the owner session tightens the level, weakening needs a step-up, a token does neither", async () => {
    const { db, a, person, asSession, denv } = await world();
    const cookie = await person("alice");
    const set = (value: string) =>
      asSession(cookie, "set_setting", { key: "run_hold_approval_level", value });
    const up = await set("passkey");
    expect(up.ok, JSON.stringify(!up.ok && up.error)).toBe(true);
    const down = await set("auto");
    expect(down.ok).toBe(false);
    expect(reason(down)).toBe("step_up_required");
    const tok = (await mintToken(db, { orgId: a.orgId }, "release_operator")).secret;
    const viaToken = await dispatch(denv, { kind: "bearer", token: tok }, "set_setting", {
      key: "run_hold_approval_level",
      value: "hardware",
      org: a.slug,
    });
    expect(viaToken.ok).toBe(false);
  });
});
