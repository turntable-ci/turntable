// Opt-in step retry (#741): off by default, and a retry shows in job_steps and the check summary.
import { beforeEach, describe, expect, test } from "bun:test";
import { createAttempt, createJob, createRun, type Db, upsertStep } from "../src/db";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import { retriedStepsLine, summaryFor } from "../src/checks/mapping";
import { stepInputOf } from "../src/run/store";
import { ambientSettings } from "../src/settings/ambient";
import { effectiveStepRetry } from "../src/ops/setting-guard";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;
let env: DispatchEnv;
let tok: string;

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  env = { registry, db };
  tok = (await mintToken(db, { orgId: a.orgId }, "release_operator")).secret;
});

async function op<T = any>(name: string, input: unknown): Promise<T> {
  const res = await dispatch(env, { kind: "bearer", token: tok }, name, input);
  if (!res.ok) throw new Error(`${name}: ${res.error.code} ${res.error.message}`);
  return res.output as T;
}

describe("step_retry (#741)", () => {
  test("is off by default", async () => {
    expect(await effectiveStepRetry(ambientSettings(), db, a.orgId, a.scope.projectId)).toBe(false);
  });

  test("a retried step shows `retries` in job_steps, and an untouched one shows 0", async () => {
    const run = await createRun(db, a.scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
    });
    const job = (await createJob(db, a.scope, { runId: run.id, jobKey: "j", name: "j" }))!;
    const attempt = await createAttempt(db, a.scope, { jobId: job.id, provider: "test" });
    const base = { stepKey: "1", stage: "Main", index: 0, name: "install", logOffset: 0 };
    await upsertStep(
      db,
      a.scope,
      stepInputOf(attempt!.id, { ...base, result: "success", retries: 1 }),
    );
    await upsertStep(
      db,
      a.scope,
      stepInputOf(attempt!.id, {
        ...base,
        stepKey: "2",
        index: 1,
        name: "test",
        result: "success",
      }),
    );
    const out = await op("job_steps", { job_id: job.id });
    expect(out.steps.map((s: any) => [s.name, s.retries])).toEqual([
      ["install", 1],
      ["test", 0],
    ]);
  });
});

describe("check summary (#741)", () => {
  const input = { mode: "live", result: "success", runUrl: undefined } as const;

  test("names the retried steps", () => {
    const text = summaryFor({ ...input, retriedSteps: ["install", "build"] });
    expect(text).toContain("**Retried steps:**");
    expect(text).toContain("- install");
    expect(text).toContain("- build");
  });

  test("says nothing when no step was retried", () => {
    expect(summaryFor({ ...input, retriedSteps: [] })).not.toContain("Retried");
    expect(summaryFor(input)).not.toContain("Retried");
  });

  test("caps the list and keeps a step name inert", () => {
    const names = Array.from({ length: 13 }, (_, i) => `s${i}`);
    expect(retriedStepsLine(names)).toContain("- and 3 more");
    expect(retriedStepsLine(["`[x](http://e)`"])).not.toContain("`[x]");
  });
});

describe("runner records the retry (#741)", () => {
  // With `step_retry` off a step can still echo the marker: it must not become a record.
  test.each([
    [true, 1],
    [false, 0],
  ])(
    "a marker line with step_retry %p gives retries %p on that step only, never more than 1",
    async (stepRetry, want) => {
      const { FakeWorld } = await import("@turntable/provider-sdk/testing");
      const { SecretRegistry } = await import("@turntable/redact");
      const { RETRY_MARKER } = await import("@turntable/act-runner");
      const { executeJob } = await import("../src/run/job-exec");
      const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const line = (o: object) =>
        JSON.stringify({
          jobID: "j",
          job: "CI/j",
          level: "info",
          time: "2026-11-22T10:00:00Z",
          ...o,
        });
      const step = (id: string, name: string, extra: object[], result = "success") => [
        line({ msg: `⭐ Run Main ${name}`, stage: "Main", step: name, stepID: [id] }),
        ...extra.map((e) =>
          line({ raw_output: true, stage: "Main", step: name, stepID: [id], ...e }),
        ),
        line({ msg: "done", stage: "Main", step: name, stepID: [id], stepResult: result }),
      ];
      const marker = { msg: `${RETRY_MARKER} the step failed with a transient error\n` };
      const lines = [
        ...step("0", "install", [marker, marker, { msg: "ok\n" }]),
        ...step("1", "test", [{ msg: "ok\n" }]),
        line({ jobResult: "success" }),
      ];
      const dir = mkdtempSync(join(tmpdir(), "tt-stream-"));
      const file = join(dir, "act.jsonl");
      writeFileSync(file, `${lines.join("\n")}\n`);
      const world = new FakeWorld();
      try {
        const provider = world.provider();
        const sb = await provider.create({
          name: "job",
          labels: {},
          ttlSeconds: 600,
          network: { egress: "none" },
        });
        const { execId } = await provider.exec.start(sb.id, {
          argv: ["cat", file],
          timeoutSeconds: 30,
        });
        const recorded: any[] = [];
        const store = {
          setSandbox: async () => {},
          setExec: async () => {},
          resetOutput: async () => {},
          appendLog: async () => {},
          recordStep: async (_id: string, s: unknown) => void recorded.push(s),
          finishJob: async () => {},
        } as any;
        await executeJob(
          {
            provider,
            store,
            out: () => {},
            registry: new SecretRegistry(),
            pollMs: 25,
            idleFlushMs: 20,
            ...(stepRetry ? { stepRetry: true } : {}),
          },
          { runId: "r", jobId: "j", attemptId: "a" },
          undefined,
          { sandboxId: sb.id, execId },
        );
        const done = (name: string) => recorded.findLast((s) => s.name === name && s.result);
        expect(done("install").retries ?? 0).toBe(want);
        expect(done("test").retries ?? 0).toBe(0);
      } finally {
        world.dispose();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("step_retry setting (#741)", () => {
  test("an agent cannot turn it on: it re-runs steps with side effects", async () => {
    const { stepRetrySetting } = await import("../src/settings/definitions");
    expect(stepRetrySetting.mcpEditable).toBe(false);
  });
});
