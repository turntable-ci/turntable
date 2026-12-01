// feedback_send, feedback_list and feedback_triage (#732): the write, the per-token rate limit,
// tenant scoping of run ids, the instance-only reads and the CLI.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, schema } from "../src/db";
import { dispatch, type DispatchEnv, registry } from "../src/ops";
import {
  FEEDBACK_LIMIT,
  FEEDBACK_ORG_LIMIT,
  FEEDBACK_WINDOW_MS,
  feedbackSends,
} from "../src/ops/definitions/feedback";
import { createInstanceTokenFromCli } from "../src/ops/instance-token-cli";
import { mcpTools } from "../src/ops/mcp";
import { feedbackCommand } from "../src/feedback/cli";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let b: Tenant;
let env: DispatchEnv;
let t0 = Date.now();

beforeEach(async () => {
  ({ db, a, b } = await seedWorld());
  t0 += 10 * FEEDBACK_WINDOW_MS; // a fresh window for the process-wide limiter
  env = { registry, db, allowInstance: true, now: () => t0 };
});

const as = (token: string) => ({ kind: "bearer", token }) as const;
const tokenFor = async (t: Tenant, role: "reader" | "operator" = "reader") =>
  (await mintToken(db, { orgId: t.orgId }, role)).secret;
const instanceToken = async () => (await createInstanceTokenFromCli(db, { name: "ops" })).secret;

describe("feedback_send", () => {
  test("any token stores a note in its own org, and the text is redacted", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const r = await dispatch(env, as(await tokenFor(a)), "feedback_send", {
      kind: "bug",
      text: `it broke, token ${secret}`,
      run_id: a.runId,
    });
    expect(r.ok).toBe(true);
    const rows = await db.run((h) => h.orm.select().from(schema.feedback));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orgId: a.orgId, kind: "bug", status: "new", runId: a.runId });
    expect(rows[0]!.text).not.toContain(secret);
  });

  test("a run id of another org is not_found and nothing is stored", async () => {
    const r = await dispatch(env, as(await tokenFor(b)), "feedback_send", {
      kind: "idea",
      text: "x",
      run_id: a.runId,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("not_found");
    expect(await db.run((h) => h.orm.select().from(schema.feedback))).toHaveLength(0);
  });

  test("it is rate limited per token", async () => {
    const t1 = await tokenFor(a);
    const t2 = await tokenFor(a, "operator");
    const send = (t: string) =>
      dispatch(env, as(t), "feedback_send", { kind: "other", text: "hello" });
    for (let n = 0; n < FEEDBACK_LIMIT; n++) expect((await send(t1)).ok).toBe(true);
    const over = await send(t1);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.code).toBe("rate_limited");
      expect(over.error.details).toHaveProperty("retry_after_seconds");
    }
    expect((await send(t2)).ok, "another token is not limited").toBe(true);
    t0 += FEEDBACK_WINDOW_MS + 1;
    expect((await send(t1)).ok, "the window passes").toBe(true);
    expect(feedbackSends).toBeDefined();
  });

  test("minting more tokens does not lift the per-org cap", async () => {
    let sent = 0;
    for (let n = 0; n < FEEDBACK_ORG_LIMIT / FEEDBACK_LIMIT; n++) {
      const t = await tokenFor(a);
      for (let k = 0; k < FEEDBACK_LIMIT; k++, sent++) {
        const r = await dispatch(env, as(t), "feedback_send", { kind: "other", text: "x" });
        expect(r.ok).toBe(true);
      }
    }
    expect(sent).toBe(FEEDBACK_ORG_LIMIT);
    const over = await dispatch(env, as(await tokenFor(a)), "feedback_send", {
      kind: "other",
      text: "x",
    });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe("rate_limited");
    const other = await dispatch(env, as(await tokenFor(b)), "feedback_send", {
      kind: "other",
      text: "x",
    });
    expect(other.ok, "another org is not limited").toBe(true);
  });

  test("a not_found does not use a rate-limit slot", async () => {
    const t = await tokenFor(b);
    for (let n = 0; n < FEEDBACK_LIMIT + 2; n++) {
      const r = await dispatch(env, as(t), "feedback_send", {
        kind: "idea",
        text: "x",
        run_id: a.runId,
      });
      if (!r.ok) expect(r.error.code).toBe("not_found");
    }
    const ok = await dispatch(env, as(t), "feedback_send", { kind: "idea", text: "x" });
    expect(ok.ok).toBe(true);
  });

  test("carriage returns are normalized to newlines before storing", async () => {
    await dispatch(env, as(await tokenFor(a)), "feedback_send", {
      kind: "bug",
      text: "one\r\ntwo\rthree",
    });
    const rows = await db.run((h) => h.orm.select().from(schema.feedback));
    expect(rows[0]!.text).toBe("one\ntwo\nthree");
  });

  test("a job id alone stores the job's run", async () => {
    const r = await dispatch(env, as(await tokenFor(a)), "feedback_send", {
      kind: "bug",
      text: "x",
      job_id: a.jobId,
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const rows = await db.run((h) => h.orm.select().from(schema.feedback));
    expect(rows[0]).toMatchObject({ jobId: a.jobId, runId: a.runId });
  });

  test("it is an MCP tool", () => {
    expect(mcpTools(registry).map((t) => t.name)).toContain("feedback_send");
  });
});

describe("feedback_list and feedback_triage", () => {
  const send = async (t: Tenant, text: string) => {
    const r = await dispatch(env, as(await tokenFor(t)), "feedback_send", { kind: "bug", text });
    expect(r.ok).toBe(true);
    return (r as { output: { id: string } }).output.id;
  };

  test("the instance administrator reads every org and triages", async () => {
    const ida = await send(a, "from a");
    await send(b, "from b");
    const inst = as(await instanceToken());
    const all = await dispatch(env, inst, "feedback_list", {});
    expect(all.ok, JSON.stringify(all)).toBe(true);
    const entries = (all as { output: { entries: { org: string; id: string }[] } }).output.entries;
    expect(new Set(entries.map((e) => e.org))).toEqual(new Set([a.slug, b.slug]));

    const done = await dispatch(env, inst, "feedback_triage", {
      id: ida,
      status: "triaged",
      note: "seen",
    });
    expect(done.ok).toBe(true);
    const fresh = await dispatch(env, inst, "feedback_list", { status: "new" });
    expect((fresh as { output: { entries: unknown[] } }).output.entries).toHaveLength(1);
    const miss = await dispatch(env, inst, "feedback_triage", { id: "nope", status: "triaged" });
    expect(miss.ok).toBe(false);
  });

  test("no org token of any role can list or triage, and neither is an MCP tool", async () => {
    const id = await send(a, "x");
    for (const role of schema.AGENT_ROLES) {
      const t = as(await tokenFor(a, role as "reader"));
      for (const [op, input] of [
        ["feedback_list", {}],
        ["feedback_triage", { id, status: "dismissed" }],
      ] as const) {
        const r = await dispatch(env, t, op, input);
        expect(r.ok, `${op} ${role}`).toBe(false);
      }
    }
    const names = mcpTools(registry).map((t) => t.name);
    expect(names).not.toContain("feedback_list");
    expect(names).not.toContain("feedback_triage");
  });
});

describe("turntable feedback list and triage", () => {
  test("lists and triages against the data dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tt-feedback-"));
    try {
      const { openDatabase } = await import("../src/db");
      const { resolveData } = await import("../src/release/lane-layout");
      const cdb = openDatabase(resolveData(dir).dbPath);
      const org = await cdb.run((h) =>
        h.orm.insert(schema.orgs).values({ id: "O1", slug: "o1", name: "O1" }).returning(),
      );
      const { insertFeedback } = await import("../src/db/repos");
      const row = await insertFeedback(
        cdb,
        { orgId: org[0]!.id },
        {
          principalKind: "token",
          principalId: "t",
          kind: "idea",
          text: "line one\u001b[31m red\u009b2J \u202eevil\u200b",
          now: 1,
        },
      );
      cdb.close();
      const lines: string[] = [];
      const log = console.log;
      console.log = (m: string) => void lines.push(String(m));
      try {
        expect(await feedbackCommand(["list", "--data-dir", dir])).toBe(0);
        expect(
          await feedbackCommand(["triage", row.id, "--status", "dismissed", "--data-dir", dir]),
        ).toBe(0);
      } finally {
        console.log = log;
      }
      expect(lines[0]).toContain("new");
      expect(lines[0]).not.toContain("\u001b");
      expect(lines[0]).not.toMatch(/[\u0080-\u009f\u200b-\u200f\u202a-\u202e]/);
      expect(lines[1]).toBe(`${row.id} dismissed`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
