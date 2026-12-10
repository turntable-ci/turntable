// Who may configure the release lane (#541, #1044): ONLY a signed-in web session of an owner of
// the org being configured, acting in that org, with a fresh passkey step-up from that org's
// approvers. An instance token, an org token, MCP, an owner of another org and a non-owner member
// are all refused, for every op. The operator org's owner may read another org's lane, not write it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db";
import { dispatch, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { AttestationStore } from "../src/release/attest";
import { fileKeyVault } from "../src/release/key-vault";
import { opsHarness, type Harness } from "./release-config-helpers";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant; // the operator org
let b: Tenant; // a tenant
let attest: AttestationStore;
let dir: string;
let h: Harness;

const P = (t: Tenant) => ({ target_org: t.slug, target_project: t.projectSlug });
const COSIGN_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .publicKey.export({ type: "spki", format: "pem" })
  .toString();

type Case = { op: string; input: (t: Tenant) => Record<string, unknown> };
const WRITES: Case[] = [
  { op: "release_pin_repo", input: (t) => ({ ...P(t), repo: "acme/web" }) },
  {
    op: "release_publish_target_set",
    input: (t) => ({
      ...P(t),
      key: "npm",
      kind: "npm",
      package: "@acme/web",
      artifact: "web.tgz",
      secret: "NPM_TOKEN",
      accept_long_lived_token: true,
    }),
  },
  {
    op: "release_secret_set",
    input: (t) => ({ ...P(t), name: "NPM_TOKEN", value: "tok-value-0123456789" }),
  },
  { op: "release_init_key", input: (t) => ({ target_org: t.slug, name: "release" }) },
  {
    op: "release_set_project_signing",
    input: (t) => ({ ...P(t), signing_key: "builtin:release" }),
  },
  { op: "release_publish_target_delete", input: (t) => ({ ...P(t), key: "npm" }) },
  {
    op: "release_cosign_key_set",
    input: (t) => ({
      ...P(t),
      name: "pinned",
      public_key_pem: COSIGN_PEM,
      signs: "manifest.json",
      output_name: "manifest.json.sig",
    }),
  },
  { op: "release_cosign_key_remove", input: (t) => ({ ...P(t), name: "pinned" }) },
];
const PIN_B = () => ({ ...P(b), repo: "acme/web" });
const READS: Case[] = [
  { op: "release_publish_target_list", input: P },
  { op: "release_cosign_key_list", input: P },
  { op: "release_key_show", input: (t) => ({ target_org: t.slug, name: "release" }) },
  { op: "release_secret_status", input: (t) => ({ ...P(t), name: "NPM_TOKEN" }) },
];

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  attest = new AttestationStore(":memory:");
  dir = mkdtempSync(join(tmpdir(), "tt-owner-"));
  const keys = fileKeyVault(join(dir, "keys"), randomBytes(32));
  h = await opsHarness({ db, attest, orgId: a.orgId, keys });
});
afterEach(() => {
  h.dispose();
  attest.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The state a write could change: the lane's version moves on every accepted one. */
const version = () => attest.configVersion();

describe("the operator org's owner, with a step-up", () => {
  test("every write succeeds (set up in order), and every read answers", async () => {
    for (const c of WRITES) {
      // the secret needs its target declared; set_project_signing needs the key and tenant ownership
      const r = await h.signedCall(c.op, c.input(a));
      if (c.op === "release_cosign_key_remove") {
        // removing a co-sign key is the lane's own CLI, never the channel (the lane answers lane_cli_only and main surfaces it)
        expect(!r.ok && JSON.stringify(r.error), c.op).toContain("lane_cli_only");
        continue;
      }
      expect(r.ok, `${c.op}: ${!r.ok ? r.error.message : ""}`).toBe(true);
    }
    for (const c of READS) {
      const r = await h.call(c.op, c.input(a));
      expect(r.ok, `${c.op}: ${!r.ok ? r.error.message : ""}`).toBe(true);
    }
  });
});

describe("a tenant's own owner configures the tenant's lane (#1044)", () => {
  // dana owns tenant B and holds her passkey as an approver in B only (none in the operator org)
  const dana = () => h.person({ login: "dana", memberships: [{ orgId: b.orgId, role: "owner" }] });

  test("every write works for B's owner acting in B, stepped up by B's approvers", async () => {
    const d = await dana();
    for (const c of WRITES) {
      const input = c.input(b);
      const su = await h.stepUpFor(c.op, input, { cookie: d.cookie, org: b.slug });
      const r = await h.call(c.op, input, su, d.cookie, b.slug);
      if (c.op === "release_cosign_key_remove") {
        expect(!r.ok && JSON.stringify(r.error), c.op).toContain("lane_cli_only");
        continue;
      }
      expect(r.ok, `${c.op}: ${!r.ok ? r.error.message : ""}`).toBe(true);
    }
    for (const c of READS) {
      const r = await h.call(c.op, c.input(b), undefined, d.cookie, b.slug);
      expect(r.ok, `${c.op}: ${!r.ok ? r.error.message : ""}`).toBe(true);
    }
    // the writes are audited in B's chain, and the secret's status reads them there
    const st = await h.call(
      "release_secret_status",
      { ...P(b), name: "NPM_TOKEN" },
      undefined,
      d.cookie,
      b.slug,
    );
    expect(st.ok && (st.output as { set: boolean }).set).toBe(true);
  });

  test("an owner of org A cannot configure org B, naming either org, with any step-up", async () => {
    const d = await dana();
    const eve = await h.person({ login: "eve", memberships: [{ orgId: a.orgId, role: "owner" }] });
    const v0 = version();
    for (const c of WRITES) {
      // eve (owner of A, acting in A) names B: refused by the gate, and no challenge is issued
      const ch = await h.call(
        "session_step_up_challenge",
        { action: c.op, input: { org: a.slug, ...c.input(b) } },
        undefined,
        eve.cookie,
        a.slug,
      );
      expect(ch.ok, `challenge ${c.op}`).toBe(false);
      const own = await h.stepUpFor(c.op, c.input(a), { cookie: eve.cookie, org: a.slug });
      for (const org of [a.slug, b.slug]) {
        const r = await h.call(c.op, c.input(b), own, eve.cookie, org);
        expect(r.ok, `${c.op} ${org}`).toBe(false);
      }
      // dana (owner of B) names A
      const r2 = await h.call(c.op, c.input(a), undefined, d.cookie, b.slug);
      expect(!r2.ok && r2.error.details, c.op).toEqual({ reason: "lane_owner_only" });
    }
    expect(version()).toBe(v0);
  });

  test("a step-up from the operator org's approvers does not serve a tenant's write", async () => {
    // erin owns B and is an approver in the operator org only: no passkey in B, so no step-up there
    const erin = await h.person({
      login: "erin",
      memberships: [
        { orgId: a.orgId, role: "member" },
        { orgId: b.orgId, role: "owner" },
      ],
      approverIn: [a.orgId],
    });
    const none = await h.call(
      "session_step_up_challenge",
      { action: "release_pin_repo", input: { org: b.slug, ...PIN_B() } },
      undefined,
      erin.cookie,
      b.slug,
    );
    expect(none.ok).toBe(false);
  });

  test("the operator org's owner may read a tenant's lane state but never write it", async () => {
    const d = await dana();
    await h.call(
      "release_pin_repo",
      PIN_B(),
      await h.stepUpFor("release_pin_repo", PIN_B(), { cookie: d.cookie, org: b.slug }),
      d.cookie,
      b.slug,
    );
    const v0 = version();
    const read = await h.call("release_publish_target_list", P(b));
    expect(read.ok && (read.output as { pinned_repo: string }).pinned_repo).toBe("acme/web");
    for (const c of WRITES) {
      const su = await h.stepUpFor(c.op, c.input(a));
      const r = await h.call(c.op, c.input(b), su);
      expect(r.ok, c.op).toBe(false);
    }
    expect(version()).toBe(v0);
  });
});

describe("refusals, for every op", () => {
  test("no step-up: step_up_required, nothing changed", async () => {
    const v0 = version();
    for (const c of WRITES) {
      const r = await h.call(c.op, c.input(a));
      expect(!r.ok && r.error.code, c.op).toBe("forbidden");
      expect(!r.ok && r.error.details, c.op).toEqual({ reason: "step_up_required" });
    }
    expect(version()).toBe(v0);
  });

  test("a tti_ instance token is refused, with or without a step-up", async () => {
    const tti = (await createInstanceTokenFromCli(db, { name: "ops laptop" })).secret;
    const v0 = version();
    for (const c of [...WRITES, ...READS]) {
      const bare = await dispatch(h.env, { kind: "bearer", token: tti }, c.op, c.input(a));
      expect(bare.ok, c.op).toBe(false);
    }
    for (const c of WRITES.slice(0, 5)) {
      const su = await h.stepUpFor(c.op, c.input(a));
      const withSu = await dispatch(h.env, { kind: "bearer", token: tti }, c.op, {
        ...c.input(a),
        step_up: su,
      });
      expect(withSu.ok, c.op).toBe(false);
    }
    expect(version()).toBe(v0);
  });

  test("an org token (any role) and an in-process principal are refused", async () => {
    const v0 = version();
    for (const role of ["operator", "release_operator", "reader"] as const) {
      const tok = (await mintToken(db, { orgId: a.orgId }, role)).secret;
      for (const c of [...WRITES, ...READS]) {
        const r = await dispatch(h.env, { kind: "bearer", token: tok }, c.op, c.input(a));
        expect(r.ok, `${role} ${c.op}`).toBe(false);
      }
    }
    for (const c of [...WRITES, ...READS]) {
      const r = await dispatch(h.env, { kind: "principal", principal: a.admin }, c.op, c.input(a));
      expect(r.ok, c.op).toBe(false);
    }
    expect(version()).toBe(v0);
  });

  test("a non-owner member of the operator org is refused, even with a valid step-up of their own", async () => {
    const v0 = version();
    for (const role of ["admin", "member", "viewer"] as const) {
      const m = await h.person({ login: `m-${role}`, memberships: [{ orgId: a.orgId, role }] });
      for (const c of WRITES) {
        const ch = await h.call(
          "session_step_up_challenge",
          { action: c.op, input: { org: a.slug, ...c.input(a) } },
          undefined,
          m.cookie,
        );
        expect(ch.ok, `challenge ${role} ${c.op}`).toBe(false);
        const r = await h.call(c.op, c.input(a), undefined, m.cookie);
        expect(r.ok, `${role} ${c.op}`).toBe(false);
      }
      // a step-up the owner obtained is no use to the member
      const su = await h.stepUpFor("release_pin_repo", WRITES[0]!.input(a));
      const stolen = await h.call("release_pin_repo", WRITES[0]!.input(a), su, m.cookie);
      expect(stolen.ok, `${role} stolen step-up`).toBe(false);
      for (const c of READS) {
        const r = await h.call(c.op, c.input(a), undefined, m.cookie);
        expect(r.ok, `${role} ${c.op}`).toBe(false);
      }
    }
    expect(version()).toBe(v0);
  });

  test("the registry knows every op and none is on MCP", () => {
    for (const c of [...WRITES, ...READS]) {
      expect(registry.get(c.op)?.mcp, c.op).toBe(false);
      expect(registry.get(c.op)?.auth.type, c.op).toBe("token");
    }
  });
});
