// A signed-in web session approves a held run (#1048), but only by relaying a turntable.approve_run.v1
// statement signed with the person's own enrolled passkey. A bare session, another person's key,
// a role that is too low and a sha or workflow mismatch are all refused.
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { WebSessions } from "../src/auth/web-sessions";
import {
  addMember,
  createJob,
  createRun,
  createUser,
  type Db,
  insertApprover,
  listJobs,
  schema,
  setProjectSandboxSettings,
} from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { rawExec, seedWorld, type Tenant } from "./ops-helpers";

const RP = { rpId: "ci.example.test", origins: ["https://ci.example.test"] };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

function passkey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = randomBytes(32);
  let counter = 0;
  return {
    credentialId: credentialId.toString("base64url"),
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    assert(challenge: string) {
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
        kind: "webauthn" as const,
        credential_id: credentialId.toString("base64url"),
        client_data_json: clientData.toString("base64url"),
        authenticator_data: authData.toString("base64url"),
        signature: sig.toString("base64url"),
      };
    },
  };
}

let db: Db;
let t: Tenant;
let env: DispatchEnv;
let seq = 0;

type Person = { cookie: string; dev: ReturnType<typeof passkey>; approver: string };

async function person(login: string, ghId: string, role: "admin" | "member") {
  const user = await createUser(db, { displayName: login });
  await db.run((h) =>
    h.orm.insert(schema.githubIdentities).values({ githubUserId: ghId, userId: user.id, login }),
  );
  await addMember(db, { orgId: t.orgId }, { userId: user.id, role });
  const dev = passkey();
  const row = await insertApprover(
    db,
    t.orgId,
    {
      person: login,
      forgeLogin: login,
      githubUserId: ghId,
      kind: "webauthn",
      credentialId: dev.credentialId,
      publicKey: dev.spki,
      alg: "ES256",
      createdBy: "test",
    },
    Date.now(),
  );
  return { cookie: `cookie-${login}-aaaaaaaaaaaaaaaaaaaaaaaa`, dev, approver: row.id, user };
}

let people: Record<string, Person & { user: { id: string } }>;

async function held(cls = "untrusted_pr", ref = "refs/pull/7/head") {
  seq += 1;
  const sha = createHash("sha1").update(`sess-${seq}`).digest("hex");
  const workflowHash = createHash("sha256").update(`wf-sess-${seq}`).digest("hex");
  const run = await createRun(db, t.scope, {
    workflowPath: ".github/workflows/ci.yml",
    event: "pull_request",
    ref,
    sha,
    trust: JSON.stringify({ class: cls, workflowHash }),
  });
  const job = (await createJob(db, t.scope, {
    runId: run.id,
    jobKey: "build",
    name: "build",
    approvalKind: "untrusted_author",
  }))!;
  await db.run((h) =>
    rawExec(h.orm, sql`update jobs set state = 'awaiting_approval' where id = ${job.id}`),
  );
  return { runId: run.id, sha, workflowHash };
}
type Held = Awaited<ReturnType<typeof held>>;

const as = (p: Person, op: string, input: Record<string, unknown>) =>
  dispatch(env, { kind: "session", cookie: p.cookie }, op, { org: t.slug, ...input });
const states = async (runId: string) => (await listJobs(db, t.scope, runId)).map((j) => j.state);

async function signed(p: Person, h: Held, key = p) {
  const c = await as(p, "approve_run_challenge", { run_id: h.runId, approver: key.approver });
  if (!c.ok) throw new Error(`challenge: ${c.error.message}`);
  const out = c.output as { statement: Record<string, unknown>; challenge: string };
  return { statement: out.statement, signature: key.dev.assert(out.challenge) };
}
const approve = (p: Person, h: Held, extra: Record<string, unknown>) =>
  as(p, "approve_run", {
    run_id: h.runId,
    head_sha: h.sha,
    workflow_hash: h.workflowHash,
    ...extra,
  });

beforeEach(async () => {
  ({ db, a: t } = (await seedWorld()) as unknown as { db: Db; a: Tenant });
  people = {};
  for (const [login, id, role] of [
    ["alice", "2001", "admin"],
    ["bob", "2002", "admin"],
    ["vera", "2003", "member"],
  ] as const)
    people[login] = (await person(login, id, role)) as (typeof people)[string];
  const sessions = {
    resolve: async (c: string) => {
      for (const p of Object.values(people))
        if (p.cookie === c) return { userId: p.user.id, hash: `hash-${c}` };
      return undefined;
    },
  } as unknown as WebSessions;
  env = { registry, db, sessions, webauthn: RP, now: () => Date.now() } as DispatchEnv;
});

describe("session approve_run", () => {
  test("succeeds with the person's own signed statement, under the human policy too", async () => {
    await setProjectSandboxSettings(db, t.scope, { untrustedRunApproval: "human" });
    const h = await held();
    const r = await approve(people.alice!, h, await signed(people.alice!, h));
    expect(r.ok).toBe(true);
    expect(await states(h.runId)).not.toContain("awaiting_approval");
  });

  test("a bare session is refused (step_up_required), even under the any policy", async () => {
    await setProjectSandboxSettings(db, t.scope, { untrustedRunApproval: "any" });
    const h = await held();
    const r = await approve(people.alice!, h, {});
    expect(!r.ok && r.error.code).toBe("forbidden");
    expect(!r.ok && r.error.message).toContain("step_up_required");
    expect(await states(h.runId)).toContain("awaiting_approval");
  });

  test("another person's passkey is refused", async () => {
    const h = await held();
    const c = await as(people.alice!, "approve_run_challenge", {
      run_id: h.runId,
      approver: people.bob!.approver,
    });
    expect(!c.ok && c.error.message).toContain("approver_not_yours");
    const bobs = await signed(people.bob!, h);
    const r = await approve(people.alice!, h, bobs);
    expect(!r.ok && r.error.message).toContain("approver_not_yours");
    expect(await states(h.runId)).toContain("awaiting_approval");
  });

  test("a member below release_operator is refused the role", async () => {
    const h = await held();
    const c = await as(people.vera!, "approve_run_challenge", {
      run_id: h.runId,
      approver: people.vera!.approver,
    });
    expect(!c.ok && c.error.code).toBe("forbidden");
  });

  test("a wrong head sha or workflow hash is refused with 409", async () => {
    const h = await held();
    const bad = await approve(
      people.alice!,
      { ...h, sha: "0".repeat(40) },
      await signed(people.alice!, h),
    );
    expect(!bad.ok && bad.error.code).toBe("conflict");
    const h2 = await held();
    const bad2 = await approve(
      people.alice!,
      { ...h2, workflowHash: "1".repeat(64) },
      await signed(people.alice!, h2),
    );
    expect(!bad2.ok && bad2.error.code).toBe("conflict");
    expect(await states(h.runId)).toContain("awaiting_approval");
  });

  test("a statement is single-use", async () => {
    const h = await held();
    const s = await signed(people.alice!, h);
    expect((await approve(people.alice!, h, s)).ok).toBe(true);
    const again = await approve(people.alice!, h, s);
    expect(again.ok).toBe(false);
  });

  test("a release tag run needs release_operator, a lower role is refused", async () => {
    const h = await held("release", "refs/tags/v1.0.0");
    const r = await approve(people.vera!, h, await signed(people.alice!, h));
    expect(!r.ok && r.error.code).toBe("forbidden");
  });
});
