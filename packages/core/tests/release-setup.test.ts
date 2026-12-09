// The release setup batch (#1045): an agent proposes over MCP and reads readiness, a person applies
// the reviewed plan with ONE passkey step-up bound to the plan's digest, and secret values never
// pass through MCP. Real lane file, vault, channel and dispatcher; only the clock and passkey are
// software.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainedAudit } from "../src/db";
import type { Db } from "../src/db";
import { dispatch, registry } from "../src/ops";
import { mcpTools } from "../src/ops/mcp";
import type { SetupPlan } from "../src/ops/definitions/release-setup";
import { AttestationStore } from "../src/release/attest";
import { fileKeyVault } from "../src/release/key-vault";
import { opsHarness, type Harness } from "./release-config-helpers";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant; // the operator org
let b: Tenant;
let attest: AttestationStore;
let dir: string;
let h: Harness;

const PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .publicKey.export({ type: "spki", format: "pem" })
  .toString();
const MARKER = ["mk", randomBytes(12).toString("hex")].join("_");

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  attest = new AttestationStore(":memory:");
  dir = mkdtempSync(join(tmpdir(), "tt-setup-"));
  h = await opsHarness({
    db,
    attest,
    orgId: a.orgId,
    keys: fileKeyVault(join(dir, "keys"), randomBytes(32)),
  });
});
afterEach(() => {
  h.dispose();
  attest.close();
  rmSync(dir, { recursive: true, force: true });
});

const planFor = (t: Tenant, over: Partial<SetupPlan> = {}): SetupPlan => ({
  version: 1,
  org: t.slug,
  project: t.projectSlug,
  expires_at: Date.now() + 20 * 60_000,
  repo: "acme/web",
  signing: { key_name: "release", create_key: true },
  targets: [
    {
      key: "npm",
      kind: "npm",
      package: "@acme/web",
      artifact: "web.tgz",
      secret: "NPM_TOKEN",
      accept_long_lived_token: true,
    },
  ],
  cosign_keys: [
    {
      name: "pinned",
      public_key_pem: PEM,
      signs: "manifest.json",
      output_name: "manifest.json.sig",
      format: "detached-der-p256-sha256",
    },
  ],
  secrets: ["NPM_TOKEN"],
  ...over,
});

async function digestOf(plan: SetupPlan): Promise<string> {
  const { planDigest } = await import("../src/ops/definitions/release-setup");
  return planDigest(plan);
}
const applyInput = async (t: Tenant, plan: SetupPlan, values: Record<string, string>) => ({
  target_org: t.slug,
  target_project: t.projectSlug,
  plan,
  plan_digest: await digestOf(plan),
  secret_values: values,
});
const VALUES = { NPM_TOKEN: "npm-token-value-0123456789" };

describe("one step-up applies the whole reviewed batch", () => {
  test("pin, key, policy, target, co-signing key and credential, in order, from one passkey confirmation", async () => {
    const plan = planFor(a);
    const input = await applyInput(a, plan, VALUES);
    const su = await h.stepUpFor("release_setup_apply", input);
    const r = await h.call("release_setup_apply", input, su);
    expect(r.ok, !r.ok ? r.error.message : "").toBe(true);
    const out = r.ok ? (r.output as { applied: string[]; keyid: string | null }) : undefined;
    expect(out?.applied).toEqual([
      "pin repo",
      "create signing key",
      "set signing policy",
      "target npm",
      "co-signing key pinned",
      "secret NPM_TOKEN",
    ]);
    expect(out?.keyid).toMatch(/^[0-9a-f]{64}$/);
    expect(attest.pinnedRepo(a.orgId, a.projectId)).toBe("acme/web");
    expect(Object.keys(attest.publishTargets(a.orgId, a.projectId))).toEqual(["npm"]);
    expect(attest.cosignKeys(a.orgId, a.projectId).map((k) => k.name)).toEqual(["pinned"]);
    // the credential is set, and the status reads it from the audited batch
    const st = await h.call("release_secret_status", {
      target_org: a.slug,
      target_project: a.projectSlug,
      name: "NPM_TOKEN",
    });
    expect(st.ok && (st.output as { set: boolean }).set).toBe(true);
    // the step-up was spent: the same assertion applies nothing again
    const again = await h.call("release_setup_apply", input, su);
    expect(!again.ok && again.error.details).toEqual({ reason: "step_up_reused" });
  });

  test("the step-up is bound to the exact plan: another plan, another digest, another value is refused", async () => {
    const plan = planFor(a);
    const input = await applyInput(a, plan, VALUES);
    const su = await h.stepUpFor("release_setup_apply", input);
    const v0 = attest.configVersion();
    // another plan (a different pinned repo) with a digest that matches it
    const evil = await applyInput(
      a,
      planFor(a, { repo: "acme/evil", expires_at: plan.expires_at }),
      VALUES,
    );
    const r1 = await h.call("release_setup_apply", evil, su);
    expect(!r1.ok && r1.error.details).toEqual({ reason: "step_up_wrong_action" });
    // the same plan with another credential value
    const r2 = await h.call(
      "release_setup_apply",
      { ...input, secret_values: { NPM_TOKEN: "another-value-123456" } },
      su,
    );
    expect(!r2.ok && r2.error.details).toEqual({ reason: "step_up_wrong_action" });
    // the plan edited but not its digest
    const r3 = await h.call(
      "release_setup_apply",
      { ...input, plan: { ...plan, repo: "acme/evil" } },
      su,
    );
    expect(r3.ok).toBe(false);
    expect(attest.configVersion()).toBe(v0);
    // and the right input still works with it
    expect((await h.call("release_setup_apply", input, su)).ok).toBe(true);
  });

  test("a bad plan is refused before the first write, and an expired one is dead", async () => {
    const v0 = attest.configVersion();
    const bad = planFor(a, {
      targets: [{ key: "npm", kind: "npm", package: "@acme/web", secret: "NPM_TOKEN" }],
    });
    const r = await h.signedCall("release_setup_apply", await applyInput(a, bad, VALUES));
    expect(!r.ok && r.error.code).toBe("invalid_input");
    // a credential no target uses
    const orphan = planFor(a, { secrets: ["NPM_TOKEN", "OTHER"] });
    const r2 = await h.signedCall(
      "release_setup_apply",
      await applyInput(a, orphan, { ...VALUES, OTHER: "other-value-0123456" }),
    );
    expect(!r2.ok && r2.error.message).toContain("no publish target uses the secret OTHER");
    // a value missing for a named secret
    const r3 = await h.signedCall("release_setup_apply", await applyInput(a, planFor(a), {}));
    expect(!r3.ok && r3.error.code).toBe("invalid_input");
    // expired
    const old = planFor(a, { expires_at: Date.now() + 1000 });
    const input = await applyInput(a, old, VALUES);
    const su = await h.stepUpFor("release_setup_apply", input);
    h.clock.now += 6 * 60_000;
    const late = await h.call("release_setup_apply", input, su);
    expect(late.ok).toBe(false);
    expect(attest.configVersion()).toBe(v0);
    expect(attest.pinnedRepo(a.orgId, a.projectId)).toBeUndefined();
  });

  test("a failure after the first write reports exactly what was applied, and a retry completes", async () => {
    // a lane with no release master key: pinning works, creating the signing key cannot
    const bare = await opsHarness({ db, attest, orgId: b.orgId });
    try {
      const input = await applyInput(b, planFor(b), VALUES);
      const r = await bare.signedCall("release_setup_apply", input);
      expect(!r.ok && r.error.details).toMatchObject({
        reason: "partial_apply",
        failed: "create signing key",
        applied: ["pin repo"],
      });
      expect(!r.ok && r.error.message).toContain("applied before it: pin repo");
      expect(attest.pinnedRepo(b.orgId, b.projectId)).toBe("acme/web");
      expect(JSON.stringify(r)).not.toContain(VALUES.NPM_TOKEN);
    } finally {
      bare.dispose();
    }
  });

  test("no secret value is in any output, audit entry or the lane's targets", async () => {
    const input = await applyInput(a, planFor(a), { NPM_TOKEN: MARKER });
    const su = await h.stepUpFor("release_setup_apply", input);
    const r = await h.call("release_setup_apply", input, su);
    expect(r.ok).toBe(true);
    const bad = await h.call("release_setup_apply", input, su);
    expect(JSON.stringify([r, bad, su])).not.toContain(MARKER);
    const audit = await chainedAudit(db, a.orgId, 0, 100);
    expect(JSON.stringify(audit)).not.toContain(MARKER);
    const setup = audit.find((e) => e.op === "release_setup_apply" && e.outcome === "ok");
    expect(setup?.input).toContain("[redacted]");
  });
});

describe("who may apply, and where the passkey must be", () => {
  test("a tenant's owner applies for the tenant with a passkey enrolled in the tenant only", async () => {
    const dana = await h.person({
      login: "dana",
      memberships: [{ orgId: b.orgId, role: "owner" }],
    });
    const input = await applyInput(b, planFor(b), VALUES);
    const su = await h.stepUpFor("release_setup_apply", input, {
      cookie: dana.cookie,
      org: b.slug,
    });
    const r = await h.call("release_setup_apply", input, su, dana.cookie, b.slug);
    expect(r.ok, !r.ok ? r.error.message : "").toBe(true);
    expect(attest.pinnedRepo(b.orgId, b.projectId)).toBe("acme/web");
    // the operator org's owner cannot apply it for B, nor can an owner of A apply B's plan
    const v0 = attest.configVersion();
    const input2 = await applyInput(b, planFor(b, { repo: "acme/other" }), VALUES);
    const ch = await h.call("session_step_up_challenge", {
      action: "release_setup_apply",
      input: { org: a.slug, ...input2, secret_values_sha256: {} },
    });
    expect(ch.ok).toBe(false);
    expect((await h.call("release_setup_apply", input2)).ok).toBe(false);
    expect(attest.configVersion()).toBe(v0);
  });

  test("a person with no approver passkey is told before any write, by the review", async () => {
    const carol = await h.person({
      login: "carol",
      memberships: [{ orgId: a.orgId, role: "owner" }],
      approverIn: [],
    });
    const review = { target_org: a.slug, target_project: a.projectSlug, plan: planFor(a) };
    const r = await h.call("release_setup_review", review, undefined, carol.cookie);
    expect(r.ok).toBe(true);
    const out = r.ok
      ? (r.output as {
          approver_passkey: boolean;
          ready: boolean;
          checks: { name: string; ok: boolean }[];
        })
      : undefined;
    expect(out?.approver_passkey).toBe(false);
    expect(out?.ready).toBe(false);
    expect(out?.checks.find((c) => c.name === "approver passkey")?.ok).toBe(false);
    expect(attest.configVersion()).toBe(0);
    // the one with a passkey is ready, and the dry run wrote nothing
    const ok = await h.call("release_setup_review", review);
    expect(ok.ok && (ok.output as { ready: boolean }).ready).toBe(true);
    expect(attest.configVersion()).toBe(0);
  });

  test("a token, an instance token and MCP cannot apply or review", async () => {
    const tok = (await mintToken(db, { orgId: a.orgId }, "release_operator")).secret;
    const input = await applyInput(a, planFor(a), VALUES);
    for (const name of ["release_setup_apply", "release_setup_review"]) {
      const r = await dispatch(h.env, { kind: "bearer", token: tok }, name, input);
      expect(r.ok, name).toBe(false);
      expect(registry.get(name)!.mcp, name).toBe(false);
      expect(mcpTools(registry).map((t) => t.name)).not.toContain(name);
    }
    expect(attest.configVersion()).toBe(0);
  });
});

describe("an agent proposes and reads, and applies nothing", () => {
  const propose = (tok: string, extra: Record<string, unknown> = {}) =>
    dispatch(h.env, { kind: "bearer", token: tok }, "release_setup_propose", {
      project: a.projectSlug,
      repo: "acme/web",
      signing: { key_name: "release", create_key: true },
      targets: [
        {
          key: "npm",
          kind: "npm",
          package: "@acme/web",
          artifact: "web.tgz",
          secret: "NPM_TOKEN",
          accept_long_lived_token: true,
        },
      ],
      secrets: ["NPM_TOKEN"],
      ...extra,
    });

  test("propose validates, returns a digest and an approval link, and writes nothing", async () => {
    const tok = (await mintToken(db, a.scope, "release_operator")).secret;
    const r = await propose(tok);
    expect(r.ok, !r.ok ? r.error.message : "").toBe(true);
    const out = r.ok ? (r.output as { plan_digest: string; approval_path: string }) : undefined;
    expect(out?.plan_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(out?.approval_path.startsWith(`/${a.slug}/-/release-lane/setup#digest=`)).toBe(true);
    // the link carries the plan whose digest is returned
    const frag = new URLSearchParams(out!.approval_path.split("#")[1]!);
    const plan = JSON.parse(
      Buffer.from(frag.get("plan")!, "base64url").toString("utf8"),
    ) as SetupPlan;
    expect(await digestOf(plan)).toBe(out!.plan_digest);
    expect(plan.org).toBe(a.slug);
    expect(plan.project).toBe(a.projectSlug);
    expect(attest.configVersion()).toBe(0);
    expect(attest.pinnedRepo(a.orgId, a.projectId)).toBeUndefined();
    // the person applies exactly that plan with one step-up
    const input = {
      target_org: a.slug,
      target_project: a.projectSlug,
      plan,
      plan_digest: out!.plan_digest,
      secret_values: VALUES,
    };
    const su = await h.stepUpFor("release_setup_apply", input);
    expect((await h.call("release_setup_apply", input, su)).ok).toBe(true);
  });

  test("propose refuses a reader, a bad plan and a private key, and takes no secret value", async () => {
    const reader = (await mintToken(db, a.scope, "reader")).secret;
    expect((await propose(reader)).ok).toBe(false);
    const tok = (await mintToken(db, a.scope, "release_operator")).secret;
    expect((await propose(tok, { repo: "not a repo" })).ok).toBe(false);
    const priv = await propose(tok, {
      cosign_keys: [
        {
          name: "k",
          public_key_pem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
          signs: "m.json",
          output_name: "m.sig",
        },
      ],
    });
    expect(priv.ok).toBe(false);
    // a value smuggled in is refused (the input is strict) and never echoed in the output
    const smuggle = await propose(tok, { secret_values: { NPM_TOKEN: MARKER }, value: MARKER });
    expect(smuggle.ok).toBe(false);
    expect(JSON.stringify(smuggle)).not.toContain(MARKER);
    const schema = JSON.stringify(registry.get("release_setup_propose")!.input.toJSONSchema());
    expect(schema).not.toContain("secret_values");
    expect(registry.get("release_setup_propose")!.secretInputFields).toEqual([]);
  });

  test("propose and status are MCP tools; apply and review are not", () => {
    const names = mcpTools(registry).map((t) => t.name);
    expect(names).toContain("release_setup_propose");
    expect(names).toContain("release_setup_status");
    expect(names).not.toContain("release_setup_apply");
  });

  test("status reports readiness: nothing, then everything but the credential, then ready", async () => {
    const tok = (await mintToken(db, a.scope, "reader")).secret;
    const status = async () => {
      const r = await dispatch(h.env, { kind: "bearer", token: tok }, "release_setup_status", {
        project: a.projectSlug,
      });
      expect(r.ok, !r.ok ? r.error.message : "").toBe(true);
      return r.ok
        ? (r.output as {
            lane: string;
            ready: boolean;
            pinned_repo: string | null;
            keyid: string | null;
            targets: { key: string; has_credential: boolean }[];
            cosign_keys: { name: string }[];
            checks: { name: string; ok: boolean }[];
          })
        : undefined!;
    };
    const s0 = await status();
    expect(s0.lane).toBe("ok");
    expect(s0.ready).toBe(false);
    expect(s0.pinned_repo).toBeNull();
    // everything except the credential
    await h.signedCall("release_init_key", { target_org: a.slug, name: "release" });
    await h.signedCall("release_set_project_signing", {
      target_org: a.slug,
      target_project: a.projectSlug,
      signing_key: "builtin:release",
    });
    await h.signedCall("release_pin_repo", {
      target_org: a.slug,
      target_project: a.projectSlug,
      repo: "acme/web",
    });
    await h.signedCall("release_publish_target_set", {
      target_org: a.slug,
      target_project: a.projectSlug,
      key: "npm",
      kind: "npm",
      package: "@acme/web",
      artifact: "web.tgz",
      secret: "NPM_TOKEN",
      accept_long_lived_token: true,
    });
    const s1 = await status();
    expect(s1.keyid).toMatch(/^[0-9a-f]{64}$/);
    expect(s1.targets).toMatchObject([{ key: "npm", has_credential: false }]);
    expect(s1.ready).toBe(false);
    expect(s1.checks.find((c) => c.name === "publish credentials")?.ok).toBe(false);
    await h.signedCall("release_secret_set", {
      target_org: a.slug,
      target_project: a.projectSlug,
      name: "NPM_TOKEN",
      value: MARKER,
    });
    const s2 = await status();
    expect(s2.ready).toBe(true);
    expect(JSON.stringify(s2)).not.toContain(MARKER);
  });

  test("status of a lane that is not configured says so instead of failing", async () => {
    const bare = await opsHarness({ db, attest, orgId: b.orgId, lane: false });
    try {
      const tok = (await mintToken(db, b.scope, "reader")).secret;
      const r = await dispatch(bare.env, { kind: "bearer", token: tok }, "release_setup_status", {
        project: b.projectSlug,
      });
      expect(r.ok && (r.output as { lane: string; ready: boolean })).toMatchObject({
        lane: "not_configured",
        ready: false,
      });
    } finally {
      bare.dispose();
    }
  });
});
