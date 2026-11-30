// change_project_pr_policy from an owner web session (#812): widening needs a passkey step-up
// bound to the exact change; tightening needs only the session; a token owner is unchanged.
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import type { WebSessions } from "../src/auth/web-sessions";
import {
  addMember,
  createOrg,
  createProject,
  createUser,
  getProjectIngest,
  insertApprover,
  openDatabase,
  schema,
  setProjectIngest,
} from "../src/db";
import type { Db } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";

const RP = { rpId: "ci.example.test", origins: ["https://ci.example.test"] };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const COOKIE = "cookie-owner-aaaaaaaaaaaaaaaaaaaa";

const opened: Db[] = [];
afterAll(async () => {
  for (const db of opened) await db.close();
});

async function harness() {
  const db = openDatabase(":memory:");
  opened.push(db);
  const org = await createOrg(db, { slug: "tenant", name: "Tenant" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
  await setProjectIngest(
    db,
    { orgId: org.id, projectId: project.id },
    JSON.stringify({ defaultBranch: "main", prMode: "allowlist", authors: ["octocat"] }),
  );
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = randomBytes(32).toString("base64url");
  const user = await createUser(db, { displayName: "owner" });
  await db.run((h) =>
    h.orm
      .insert(schema.githubIdentities)
      .values({ githubUserId: "1001", userId: user.id, login: "owner" }),
  );
  await addMember(db, { orgId: org.id }, { userId: user.id, role: "owner" });
  await insertApprover(
    db,
    org.id,
    {
      person: "owner",
      forgeLogin: "owner",
      githubUserId: "1001",
      kind: "webauthn",
      credentialId,
      publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      alg: "ES256",
      createdBy: "test",
    },
    Date.now(),
  );
  const sessions = {
    resolve: async (c: string) =>
      c === COOKIE ? { userId: user.id, hash: "hash-owner" } : undefined,
  } as unknown as WebSessions;
  const env = { registry, db, sessions, webauthn: RP } as DispatchEnv;
  let counter = 0;
  const assert = (challenge: string) => {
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
  const change = (input: Record<string, unknown>) =>
    dispatch(env, { kind: "session", cookie: COOKIE }, "change_project_pr_policy", {
      org: "tenant",
      project: "app",
      ...input,
    });
  async function stepUp(input: Record<string, unknown>) {
    const r = await dispatch(
      env,
      { kind: "session", cookie: COOKIE },
      "session_step_up_challenge",
      {
        org: "tenant",
        action: "change_project_pr_policy",
        input: { org: "tenant", project: "app", ...input },
      },
    );
    if (!r.ok) throw new Error(`challenge refused: ${r.error.message}`);
    const out = r.output as {
      step_up_id: string;
      challenge: string;
      passkeys: { approver: string }[];
    };
    return {
      id: out.step_up_id,
      approver: out.passkeys[0]!.approver,
      signature: assert(out.challenge),
    };
  }
  const stored = async () =>
    JSON.parse((await getProjectIngest(db, { orgId: org.id, projectId: project.id })) as string);
  return { change, stepUp, stored };
}

const reasonOf = (r: Awaited<ReturnType<typeof dispatch>>): unknown =>
  r.ok ? undefined : (r.error.details as { reason?: string } | undefined)?.reason;

describe("change_project_pr_policy from an owner session", () => {
  test("widening the allowlist without a step-up is refused", async () => {
    const h = await harness();
    const r = await h.change({ authors: ["octocat", "mallory"] });
    expect(r.ok).toBe(false);
    expect(reasonOf(r)).toBe("step_up_required");
    expect((await h.stored()).authors).toEqual(["octocat"]);
  });

  test("switching to approval without a step-up is refused", async () => {
    const h = await harness();
    const r = await h.change({ pr_mode: "approval" });
    expect(reasonOf(r)).toBe("step_up_required");
    expect((await h.stored()).prMode).toBe("allowlist");
  });

  test("widening with a step-up for exactly this change works, once", async () => {
    const h = await harness();
    const input = { authors: ["octocat", "newbie"] };
    const su = await h.stepUp(input);
    const r = await h.change({ ...input, step_up: su });
    expect(r.ok && r.output).toMatchObject({ loosened: true });
    expect((await h.stored()).authors).toEqual(["octocat", "newbie"]);
    const again = await h.change({ authors: ["octocat", "newbie", "x"], step_up: su });
    expect(again.ok).toBe(false);
  });

  test("a step-up for another change does not authorize this one", async () => {
    const h = await harness();
    const su = await h.stepUp({ authors: ["octocat", "newbie"] });
    const r = await h.change({ authors: ["octocat", "mallory"], step_up: su });
    expect(reasonOf(r)).toBe("step_up_wrong_action");
    expect((await h.stored()).authors).toEqual(["octocat"]);
  });

  test("tightening needs only the session", async () => {
    const h = await harness();
    const r = await h.change({ authors: [] });
    expect(r.ok && r.output).toMatchObject({ loosened: false });
    expect((await h.stored()).authors).toEqual([]);
  });
});
