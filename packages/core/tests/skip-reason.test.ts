import { beforeEach, describe, expect, test } from "bun:test";
import { planWorkflow } from "@turntable/act-runner";
import { skipReasonOf } from "../src/checks/skip-reason";
import {
  createAttempt,
  createJob,
  createOrg,
  createProject,
  createRun,
  listAttempts,
  listJobs,
  openDatabase,
  type Db,
} from "../src/db";
import { resolveDependents, SUPERSEDED_BY_RUN } from "../src/db/repos";
import { workflowReadiness } from "../src/scheduler";

let db: Db;
beforeEach(() => {
  db = openDatabase(":memory:");
});

describe("skip reason through the real planner and readiness (#669)", () => {
  const variants: [string, string, string][] = [
    ["no if:", "", "needs_skipped"],
    ["a custom if: that is true on its own", "if: github.event_name == 'push'", "needs_skipped"],
    ["an explicit if: ${{ success() }}", "if: ${{ success() }}", "needs_skipped"],
    ["a bare if: success()", "if: success()", "needs_skipped"],
    ["success() && x stays the user's own expression", "if: success() && true", "if_false"],
  ];
  for (const [label, ifLine, expected] of variants) {
    test(`a dependent of a self-skipped need with ${label} is ${expected}`, async () => {
      await dependentReason(ifLine, expected);
    });
  }
  test("a dependent of a job that skipped itself is needs_skipped, not if_false", async () => {
    await dependentReason("", "needs_skipped");
  });
});

async function dependentReason(ifLine: string, expected: string): Promise<void> {
  {
    const wf = `name: CI
on: [push]
jobs:
  a:
    if: github.ref == 'refs/heads/never'
    runs-on: ubuntu-latest
    steps:
      - run: echo a
  b:
    needs: a
    __IF__
    runs-on: ubuntu-latest
    steps:
      - run: echo b
`.replace("__IF__", ifLine);
    const wp = planWorkflow(
      wf,
      { name: "push", ref: "refs/heads/main" },
      { readFile: () => undefined },
    );
    const org = await createOrg(db, { slug: "o", name: "o" });
    const project = await createProject(db, { orgId: org.id }, { slug: "p", name: "p" });
    const scope = { orgId: org.id, projectId: project.id };
    const run = await createRun(db, scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
    });
    for (const n of wp.jobs) {
      const job = (await createJob(db, scope, {
        runId: run.id,
        jobKey: n.key,
        name: n.name,
        needs: n.needs,
        planned: n,
      }))!;
      await createAttempt(db, scope, { jobId: job.id, provider: "fake" });
    }
    await resolveDependents(db, scope, run.id, workflowReadiness);
    const jobs = await listJobs(db, scope, run.id);
    const reasonOf = async (key: string) => {
      const j = jobs.find((x) => x.jobKey === key)!;
      expect(j.state).toBe("skipped");
      const att = (await listAttempts(db, scope, j.id)).at(-1)!;
      return skipReasonOf(j.state, att.errorClass);
    };
    expect(await reasonOf("a")).toBe("if_false");
    expect(await reasonOf("b")).toBe(expected as never);
  }
}

describe("skipReasonOf (#669)", () => {
  test("a false if: is if_false", () => {
    expect(skipReasonOf("skipped", "skipped: if: github.ref == 'x' is false")).toBe("if_false");
  });
  test("a need that skipped itself gives needs_skipped, not if_false", () => {
    expect(skipReasonOf("skipped", "skipped: if: success() is false")).toBe("needs_skipped");
  });
  test("an if: that cannot be evaluated is if_error", () => {
    expect(skipReasonOf("skipped", "skipped: cannot evaluate if: foo(")).toBe("if_error");
  });
  test("no recorded cause is unknown, not satisfied", () => {
    expect(skipReasonOf("skipped", null)).toBe("unknown");
    expect(skipReasonOf("skipped", "")).toBe("unknown");
  });
  test("a missing need is needs_failed", () => {
    expect(skipReasonOf("skipped", "dependency:missing")).toBe("needs_failed");
  });
  test("a path filter is path_filter", () => {
    expect(skipReasonOf("skipped", "skipped: no shard paths changed: a (b)")).toBe("path_filter");
  });
  test("a dependent of a failed or infra_error job is needs_failed", () => {
    expect(skipReasonOf("skipped", "dependency:failure")).toBe("needs_failed");
    expect(skipReasonOf("skipped", "dependency:infra_error")).toBe("needs_failed");
  });
  test("needs skipped and cancelled", () => {
    expect(skipReasonOf("skipped", "dependency:skipped")).toBe("needs_skipped");
    expect(skipReasonOf("skipped", "dependency:cancelled")).toBe("needs_cancelled");
  });
  test("cancelled and superseded", () => {
    expect(skipReasonOf("cancelled", "cancelled by token:x")).toBe("cancelled");
    expect(skipReasonOf("cancelled", `${SUPERSEDED_BY_RUN} r1 (concurrency group "g")`)).toBe(
      "superseded",
    );
  });
  test("a job that ran has none", () => {
    expect(skipReasonOf("success", null)).toBeNull();
    expect(skipReasonOf("failure", "dependency:failure")).toBeNull();
  });
});
