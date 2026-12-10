// Approving a run held for an untrusted author from the web run page (#668): a signed-in owner or
// admin session with a fresh passkey step-up bound to the run, its head sha and its workflow hash.
// Under `human` that step-up is the signed approval; a token alone, an agent above all, stays out.
import { afterAll, describe, expect, test } from "bun:test";
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { sql } from "drizzle-orm";
import type { WebSessions } from "../src/auth/web-sessions";
import {
  addMember,
  createJob,
  createOrg,
  createProject,
  createRun,
  createUser,
  getRun,
  insertApprover,
  listAudit,
  listJobs,
  openDatabase,
  schema,
  setApproveRunMinRole,
  setProjectSandboxSettings,
} from "../src/db";
import type { Db } from "../src/db";
import type { UntrustedRunApproval } from "../src/db/schema";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { mintToken, rawExec } from "./ops-helpers";

const RP = { rpId: "ci.example.test", origins: ["https://ci.example.test"] };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

const opened: Db[] = [];
afterAll(async () => {
  for (const db of opened) await db.close();
});

type PersonOpts = {
  login: string;
  githubId: string;
  role: "owner" | "admin" | "member";
  /** Enrol a passkey for them; `forgeLogin: null` enrols one with no forge login. */
  passkey?: { forgeLogin: string | null } | false;
};

async function harness(policy: UntrustedRunApproval = "no_agents") {
  const db = openDatabase(":memory:");
  opened.push(db);
  const org = await createOrg(db, { slug: "tenant", name: "Tenant" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  const scope = { orgId: org.id, projectId: project.id };
  await setProjectSandboxSettings(db, scope, { untrustedRunApproval: policy });
  const cookies = new Map<string, { userId: string; hash: string }>();
  const sessions = {
    resolve: async (c: string) => cookies.get(c),
  } as unknown as WebSessions;
  const env = { registry, db, sessions, webauthn: RP, transport: "rest" } as DispatchEnv;

  async function person(o: PersonOpts) {
    const user = await createUser(db, { displayName: o.login });
    await db.run((h) =>
      h.orm
        .insert(schema.githubIdentities)
        .values({ githubUserId: o.githubId, userId: user.id, login: o.login }),
    );
    await addMember(db, { orgId: org.id }, { userId: user.id, role: o.role });
    const cookie = `cookie-${o.login}-${randomBytes(8).toString("hex")}`;
    cookies.set(cookie, { userId: user.id, hash: `hash-${o.login}` });
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const credentialId = randomBytes(32).toString("base64url");
    let approverId: string | undefined;
    if (o.passkey !== false) {
      const row = await insertApprover(
        db,
        org.id,
        {
          person: o.login,
          forgeLogin: o.passkey === undefined ? o.login : o.passkey.forgeLogin,
          githubUserId: o.githubId,
          kind: "webauthn",
          credentialId,
          publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
          alg: "ES256",
          createdBy: "test",
        },
        Date.now(),
      );
      approverId = row.id;
    }
    let counter = 0;
    const assertion = (challenge: string) => {
      counter += 1;
      const clientData = Buffer.from(
        JSON.stringify({ type: "webauthn.get", challenge, origin: RP.origins[0] }),
      );
      const c = Buffer.alloc(4);
      c.writeUInt32BE(counter);
      const authData = Buffer.concat([sha256(RP.rpId), Buffer.from([0x05]), c]);
      const sig = createSign("sha256")
        .update(Buffer.concat([authData, sha256(clientData)]))
        .sign(privateKey as KeyObject);
      return {
        credential_id: credentialId,
        client_data_json: clientData.toString("base64url"),
        authenticator_data: authData.toString("base64url"),
        signature: sig.toString("base64url"),
      };
    };
    const session = (op: string, input: Record<string, unknown>) =>
      dispatch(env, { kind: "session", cookie }, op, { org: "tenant", ...input });
    /** A step-up for approve_run with exactly `input`, signed by this person's passkey. */
    async function stepUp(input: Record<string, unknown>) {
      const r = await session("session_step_up_challenge", {
        action: "approve_run",
        input: { org: "tenant", ...input },
      });
      if (!r.ok) throw new Error(`challenge refused: ${r.error.message}`);
      const out = r.output as {
        step_up_id: string;
        challenge: string;
        passkeys: { approver: string }[];
      };
      return {
        id: out.step_up_id,
        approver: out.passkeys[0]!.approver,
        signature: assertion(out.challenge),
      };
    }
    return { approverId, session, stepUp };
  }

  let seq = 0;
  /** A run held for an untrusted author. */
  async function held(actor = "mallory") {
    seq += 1;
    const sha = createHash("sha1").update(`web-${seq}`).digest("hex");
    const workflowHash = createHash("sha256").update(`wf-web-${seq}`).digest("hex");
    const run = await createRun(db, scope, {
      workflowPath: ".github/workflows/ci.yml",
      event: "pull_request",
      ref: "refs/pull/7/head",
      sha,
      actor,
      trust: JSON.stringify({ class: "untrusted_pr", workflowHash }),
    });
    const job = (await createJob(db, scope, {
      runId: run.id,
      jobKey: "build",
      name: "build",
      approvalKind: "untrusted_author",
    }))!;
    await db.run((h) =>
      rawExec(h.orm, sql`update jobs set state = 'awaiting_approval' where id = ${job.id}`),
    );
    return { run_id: run.id, head_sha: sha, workflow_hash: workflowHash };
  }
  const states = async (runId: string) => (await listJobs(db, scope, runId)).map((j) => j.state);
  const audit = async () => listAudit(db, { orgId: org.id }, { limit: 50 });
  return { db, env, org, scope, person, held, states, audit };
}

type Result = Awaited<ReturnType<typeof dispatch>>;
const reasonOf = (r: Result): unknown =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;
const code = (r: Result) => (r.ok ? "ok" : r.error.code);

describe("approve_run from a web session", () => {
  test("an owner with a step-up approves, the run keeps its trust class, and the audit says via web", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const stepUp = await owner.stepUp(run);
    const r = await owner.session("approve_run", { ...run, step_up: stepUp });
    expect(r.ok).toBe(true);
    expect(r.ok && r.output).toMatchObject({
      run_id: run.run_id,
      state: "queued",
      released_jobs: 1,
      head_sha: run.head_sha,
      workflow_hash: run.workflow_hash,
      statement_hash: null,
      signed_by: owner.approverId,
      via: "web",
    });
    expect(await h.states(run.run_id)).toEqual(["queued"]);
    const stored = (await getRun(h.db, h.scope, run.run_id))!;
    // Approval never raises the class: still untrusted, so no secrets and no write token.
    expect(JSON.parse(stored.trust!).class).toBe("untrusted_pr");
    expect(JSON.parse(stored.approval!).by).toContain(`passkey of approver ${owner.approverId}`);
    const row = (await h.audit()).find((x) => x.op === "approve_run" && x.outcome === "ok")!;
    expect(row.principalKind).toBe("session");
    expect(JSON.parse(row.input)).toMatchObject({
      run_id: run.run_id,
      via: "web",
      signed_approver: owner.approverId,
      step_up_id: stepUp.id,
    });
    expect(row.input).not.toContain(stepUp.signature.signature);
  });

  test("an admin session approves too", async () => {
    const h = await harness();
    const admin = await h.person({ login: "admin", githubId: "1002", role: "admin" });
    const run = await h.held();
    const r = await admin.session("approve_run", { ...run, step_up: await admin.stepUp(run) });
    expect(code(r)).toBe("ok");
  });

  test("without a step-up the session is refused and the refusal is audited", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const r = await owner.session("approve_run", run);
    expect(code(r)).toBe("forbidden");
    expect(reasonOf(r)).toBe("step_up_required");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
    expect(
      (await h.audit()).some((x) => x.op === "approve_run" && x.outcome === "error:forbidden"),
    ).toBe(true);
  });

  test("a step-up for a different sha or workflow hash is refused", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const other = await h.held();
    for (const signed of [
      { ...run, head_sha: other.head_sha },
      { ...run, workflow_hash: other.workflow_hash },
      { ...other },
    ]) {
      const r = await owner.session("approve_run", {
        ...run,
        step_up: await owner.stepUp(signed),
      });
      expect(code(r)).toBe("forbidden");
      expect(reasonOf(r)).toBe("step_up_wrong_action");
    }
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("a step-up and a call that both name another sha or workflow are refused by the run's binding", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    for (const wrong of [
      { ...run, head_sha: "f".repeat(40) },
      { ...run, workflow_hash: "e".repeat(64) },
    ]) {
      const r = await owner.session("approve_run", {
        ...wrong,
        step_up: await owner.stepUp(wrong),
      });
      expect(code(r)).toBe("conflict");
    }
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("a step-up is single-use", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const stepUp = await owner.stepUp(run);
    expect(code(await owner.session("approve_run", { ...run, step_up: stepUp }))).toBe("ok");
    const again = await owner.session("approve_run", { ...run, step_up: stepUp });
    expect(reasonOf(again)).toBe("step_up_reused");
  });

  test("another person's step-up does not carry over to this session", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const admin = await h.person({ login: "admin", githubId: "1002", role: "admin" });
    const run = await h.held();
    const r = await admin.session("approve_run", { ...run, step_up: await owner.stepUp(run) });
    expect(code(r)).toBe("forbidden");
    expect(reasonOf(r)).toBe("step_up_unknown");
  });

  test("the run's author cannot approve their own run", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held("Owner");
    const r = await owner.session("approve_run", { ...run, step_up: await owner.stepUp(run) });
    expect(code(r)).toBe("forbidden");
    expect(reasonOf(r)).toBe("approver_is_author");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("a member session is refused even when the org lowered approve_run to operator", async () => {
    const h = await harness();
    await setApproveRunMinRole(h.db, h.scope.orgId, "operator");
    const member = await h.person({ login: "member", githubId: "1003", role: "member" });
    const run = await h.held();
    const r = await member.session("approve_run", { ...run, step_up: await member.stepUp(run) });
    expect(code(r)).toBe("forbidden");
    expect(reasonOf(r)).toBe("web_requires_admin");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("a member below the approve role is refused even with a step-up", async () => {
    const h = await harness();
    const member = await h.person({ login: "member", githubId: "1003", role: "member" });
    const run = await h.held();
    const r = await member.session("approve_run", { ...run, step_up: await member.stepUp(run) });
    expect(code(r)).toBe("forbidden");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("a session cannot relay a statement instead of stepping up", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const r = await owner.session("approve_run", {
      ...run,
      statement: {},
      signature: {},
      step_up: await owner.stepUp(run),
    });
    expect(code(r)).not.toBe("ok");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });
});

describe("approve_run from a web session under the human policy", () => {
  test("an enrolled approver's step-up is the signed approval", async () => {
    const h = await harness("human");
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const r = await owner.session("approve_run", { ...run, step_up: await owner.stepUp(run) });
    expect(r.ok && r.output).toMatchObject({ state: "queued", via: "web" });
    expect(await h.states(run.run_id)).toEqual(["queued"]);
  });

  test("a non-approver's session is refused: no passkey, no step-up, no approval", async () => {
    const h = await harness("human");
    const admin = await h.person({
      login: "admin",
      githubId: "1002",
      role: "admin",
      passkey: false,
    });
    const run = await h.held();
    const challenge = await admin.session("session_step_up_challenge", {
      action: "approve_run",
      input: { org: "tenant", ...run },
    });
    expect(challenge.ok).toBe(false);
    const r = await admin.session("approve_run", run);
    expect(code(r)).toBe("forbidden");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("a passkey that does not count as an approver (no forge login) is refused", async () => {
    const h = await harness("human");
    const owner = await h.person({
      login: "owner",
      githubId: "1001",
      role: "owner",
      passkey: { forgeLogin: null },
    });
    const run = await h.held();
    const r = await owner.session("approve_run", { ...run, step_up: await owner.stepUp(run) });
    expect(code(r)).toBe("forbidden");
    expect(reasonOf(r)).toBe("approval_requires_human");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });

  test("tokens are still refused, an agent's above all", async () => {
    const h = await harness("human");
    await h.person({ login: "owner", githubId: "1001", role: "owner" });
    for (const kind of ["agent", "person"] as const) {
      const run = await h.held();
      const tok = (await mintToken(h.db, { orgId: h.org.id }, "release_operator", { kind })).secret;
      const r = await dispatch(h.env, { kind: "bearer", token: tok }, "approve_run", run);
      expect(code(r)).toBe("forbidden");
      expect(!r.ok && r.error.message).toMatch(/approval_requires_human/);
      expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
    }
  });
});

describe("an agent token is still refused", () => {
  test("over REST and MCP, and it cannot carry a step-up", async () => {
    const h = await harness();
    const owner = await h.person({ login: "owner", githubId: "1001", role: "owner" });
    const run = await h.held();
    const agent = (
      await mintToken(h.db, { orgId: h.org.id }, "release_operator", { kind: "agent" })
    ).secret;
    for (const transport of ["rest", "mcp"] as const) {
      const r = await dispatch(
        { ...h.env, transport },
        { kind: "bearer", token: agent },
        "approve_run",
        run,
      );
      expect(code(r)).toBe("forbidden");
      expect(!r.ok && r.error.message).toMatch(/agents_may_not_approve/);
    }
    // A person's step-up is a session's: a bearer token cannot present one.
    const r = await dispatch(h.env, { kind: "bearer", token: agent }, "approve_run", {
      ...run,
      step_up: await owner.stepUp(run),
    });
    expect(code(r)).toBe("invalid_input");
    expect(await h.states(run.run_id)).toEqual(["awaiting_approval"]);
  });
});
