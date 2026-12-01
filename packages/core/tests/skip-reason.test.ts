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
  transitionJob,
  updateAttempt,
  type Db,
} from "../src/db";
import { isInfraCaused, resolveDependents, SUPERSEDED_BY_RUN } from "../src/db/repos";
import { workflowReadiness } from "../src/scheduler";

let db: Db;
beforeEach(() => {
  db = openDatabase(":memory:");
});

describe("skip reason through the real planner and readiness (#669)", () => {
  // [label, b's if: line, b's reason when a skipped itself, b's reason when a failed]. The run is
  // a push to refs/heads/main. b's if: is re-evaluated with a forced to success: true means the
  // needs made it false (needs_*), false means it is b's own (if_false).
  const variants: [string, string, string, string][] = [
    ["no if:", "", "needs_skipped", "needs_failed"],
    [
      "a custom if: that is true on its own",
      "if: github.event_name == 'push'",
      "needs_skipped",
      "needs_failed",
    ],
    [
      "a custom if: that is false on its own",
      "if: github.ref == 'refs/heads/never'",
      "if_false",
      "if_false",
    ],
    ["an explicit if: ${{ success() }}", "if: ${{ success() }}", "needs_skipped", "needs_failed"],
    ["a bare if: success()", "if: success()", "needs_skipped", "needs_failed"],
    ["success ()", "if: ${{ success () }}", "needs_skipped", "needs_failed"],
    ["success() && true", "if: success() && true", "needs_skipped", "needs_failed"],
    [
      "success() && a true ref check",
      "if: ${{ success() && github.ref == 'refs/heads/main' }}",
      "needs_skipped",
      "needs_failed",
    ],
    [
      "success() && a false ref check",
      "if: ${{ success() && github.ref == 'refs/heads/never' }}",
      "if_false",
      "if_false",
    ],
    ["success() || failure()", "if: ${{ success() || failure() }}", "needs_skipped", "ran"],
    [
      "always() && a false ref check",
      "if: ${{ always() && github.ref == 'refs/heads/never' }}",
      "if_false",
      "if_false",
    ],
    ["always()", "if: ${{ always() }}", "ran", "ran"],
    ["failure()", "if: ${{ failure() }}", "if_false", "ran"],
    [
      "!cancelled() && a need output",
      "if: ${{ !cancelled() && needs.a.outputs.go == 'yes' }}",
      "if_false",
      "if_false",
    ],
  ];
  for (const [label, ifLine, selfSkipped, failed] of variants) {
    test(`a dependent of a self-skipped need with ${label} is ${selfSkipped}`, async () => {
      await dependentReason(ifLine, "self-skip", selfSkipped);
    });
    test(`a dependent of a failed need with ${label} is ${failed}`, async () => {
      await dependentReason(ifLine, "failure", failed);
    });
  }
});

/**
 * a -> b (with `ifLine`) -> c. a skips itself (a false if:) or fails. Checks b's reason, and that
 * c, which only needs b, reads the root cause: needs_failed under a failed a, whatever b's if:.
 */
async function dependentReason(
  ifLine: string,
  upstream: "self-skip" | "failure",
  expected: string,
): Promise<void> {
  const wf = `name: CI
on: [push]
jobs:
  a:
    ${upstream === "self-skip" ? "if: github.ref == 'refs/heads/never'" : ""}
    runs-on: ubuntu-latest
    steps:
      - run: echo a
  b:
    needs: a
    __IF__
    runs-on: ubuntu-latest
    steps:
      - run: echo b
  c:
    needs: b
    runs-on: ubuntu-latest
    steps:
      - run: echo c
`.replace("__IF__", ifLine);
  const event = { name: "push", ref: "refs/heads/main" };
  const wp = planWorkflow(wf, event, { readFile: () => undefined });
  const org = await createOrg(db, { slug: "o", name: "o" });
  const project = await createProject(db, { orgId: org.id }, { slug: "p", name: "p" });
  const scope = { orgId: org.id, projectId: project.id };
  const run = await createRun(db, scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "refs/heads/main",
    sha: "a".repeat(40),
    // The github context the scheduler's readiness gives if:.
    plan: JSON.stringify({ github: { event_name: "push", ref: "refs/heads/main" } }),
  });
  const ids: Record<string, string> = {};
  for (const n of wp.jobs) {
    const job = (await createJob(db, scope, {
      runId: run.id,
      jobKey: n.key,
      name: n.name,
      needs: n.needs,
      planned: n,
    }))!;
    await createAttempt(db, scope, { jobId: job.id, provider: "fake" });
    ids[n.key] = job.id;
  }
  if (upstream === "failure") {
    const at = (await listAttempts(db, scope, ids.a!)).at(-1)!;
    await transitionJob(db, scope, ids.a!, "running");
    await updateAttempt(db, scope, at.id, { state: "running" });
    await updateAttempt(db, scope, at.id, { state: "failure", exitCode: 1 });
    await transitionJob(db, scope, ids.a!, "failure", { exitCode: 1 });
  }
  await resolveDependents(db, scope, run.id, workflowReadiness);
  const jobs = await listJobs(db, scope, run.id);
  const reasonOf = async (key: string): Promise<string> => {
    const j = jobs.find((x) => x.jobKey === key)!;
    if (j.state === "queued") return "ran";
    const att = (await listAttempts(db, scope, j.id)).at(-1)!;
    return skipReasonOf(j.state, att.errorClass) ?? j.state;
  };
  expect(await reasonOf("a")).toBe(upstream === "self-skip" ? "if_false" : "failure");
  expect(await reasonOf("b")).toBe(expected);
  if (expected !== "ran") {
    expect(await reasonOf("c")).toBe(upstream === "self-skip" ? "needs_skipped" : "needs_failed");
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
  test("a failed need whose dependent's own if: is false anyway is if_false (#669)", () => {
    expect(skipReasonOf("skipped", "dependency:failure;if_false")).toBe("if_false");
    expect(skipReasonOf("skipped", "dependency:cancelled;if_false")).toBe("if_false");
    // the marker changes only the reported cause: the rerun budget still sees the infra root
    const skipped = { state: "skipped", startedAt: null };
    expect(isInfraCaused({ ...skipped, errorClass: "dependency:infra_error;if_false" })).toBe(true);
    expect(isInfraCaused({ ...skipped, errorClass: "dependency:failure;if_false" })).toBe(false);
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
