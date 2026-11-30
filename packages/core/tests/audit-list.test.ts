// audit_list and instance_audit_list (#896): filters, paging, tenant isolation, refusals.
import { beforeEach, describe, expect, test } from "bun:test";
import { appendAudit, type Db } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { mcpTools } from "../src/ops/mcp";
import * as s from "../src/db/schema";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let b: Tenant;
let env: DispatchEnv;

type Entry = { op: string; org_id: string; input: { run_id?: string }; id: string };
type Out = { entries: Entry[]; next_cursor: string | null };

const put = (t: Tenant, op: string, runId: string, outcome = "ok") =>
  appendAudit(
    db,
    { orgId: t.orgId },
    {
      principalKind: "token",
      principalId: "tok",
      op,
      effect: "destructive",
      outcome,
      input: { run_id: runId },
    },
  );

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  env = { registry, db, allowInstance: true };
  await put(a, "cancel", a.runId);
  await put(a, "cancel", "RUN_A2");
  await put(a, "rerun", a.runId);
  await put(b, "cancel", a.runId);
});

const list = async (t: Tenant, input: Record<string, unknown>): Promise<Out> => {
  const r = await dispatch(
    env,
    { kind: "principal", principal: t.admin } as never,
    "audit_list",
    input,
  );
  expect(r.ok).toBe(true);
  return (r as { output: Out }).output;
};

describe("audit_list", () => {
  test("filters by op and run id, own org only (tenant isolation)", async () => {
    const out = await list(a, { op: "cancel", run_id: a.runId });
    expect(out.entries.length).toBe(1);
    expect(out.entries[0]!.org_id).toBe(a.orgId);
    expect(out.entries[0]!.input.run_id).toBe(a.runId);
    const all = await list(b, {});
    expect(all.entries.every((e) => e.org_id === b.orgId)).toBe(true);
    expect(all.entries.length).toBe(1);
  });

  test("a run id outside the org gives the same page as one that does not exist", async () => {
    // b's own log holds an entry naming a's run id, so a bare text match would differ.
    const ofA = await list(b, { run_id: a.runId });
    const missing = await list(b, { run_id: "01HZZZZZZZZZZZZZZZZZZZZZZZ" });
    expect(ofA).toEqual(missing);
    expect(ofA).toEqual({ entries: [], next_cursor: null });
  });

  test("pages newest first by cursor", async () => {
    const p1 = await list(a, { limit: 2 });
    expect(p1.entries.length).toBe(2);
    expect(p1.entries[0]!.op).toBe("rerun");
    expect(p1.next_cursor).not.toBeNull();
    const p2 = await list(a, { limit: 2, cursor: p1.next_cursor });
    expect(p2.entries.length).toBe(1);
    expect(p2.next_cursor).toBeNull();
  });

  test("reading is not itself audited", async () => {
    await list(a, {});
    const out = await list(a, { op: "audit_list" });
    expect(out.entries.length).toBe(0);
  });

  test("refused for reader and agent tokens, and not an MCP tool", async () => {
    for (const role of s.AGENT_ROLES) {
      const t = (await mintToken(db, { orgId: a.orgId }, role)).secret;
      const r = await dispatch(env, { kind: "bearer", token: t }, "audit_list", {});
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe("forbidden");
    }
    expect(mcpTools(registry).map((t) => t.name)).not.toContain("audit_list");
  });
});

describe("instance_audit_list", () => {
  test("filters by org, and spans orgs without the filter", async () => {
    const { secret } = await createInstanceTokenFromCli(db, { name: "ops" });
    const call = async (input: Record<string, unknown>): Promise<Out> => {
      const r = await dispatch(
        env,
        { kind: "bearer", token: secret },
        "instance_audit_list",
        input,
      );
      expect(r.ok).toBe(true);
      return (r as { output: Out }).output;
    };
    const onlyB = await call({ target_org: b.slug });
    expect(onlyB.entries.length).toBe(1);
    expect(onlyB.entries[0]!.org_id).toBe(b.orgId);
    const all = await call({ op: "cancel" });
    expect(new Set(all.entries.map((e) => e.org_id))).toEqual(new Set([a.orgId, b.orgId]));
    expect((await call({ target_org: "nope" })).entries.length).toBe(0);
  });

  test("refused for org tokens of every role", async () => {
    for (const role of s.AGENT_ROLES) {
      const t = (await mintToken(db, { orgId: a.orgId }, role)).secret;
      const r = await dispatch(env, { kind: "bearer", token: t }, "instance_audit_list", {});
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe("forbidden");
    }
    const r = await dispatch(
      env,
      { kind: "principal", principal: a.admin } as never,
      "instance_audit_list",
      {},
    );
    expect(r.ok).toBe(false);
  });
});
