import { describe, expect, test } from "bun:test";
import { hasStatusFunction } from "../src/expr";
import { jobReadiness, type NeedStatus } from "../src/readiness";
import { planWorkflow } from "../src/workflow-plan";

const wf = `on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps: []
  m:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1, 2]
    outputs:
      x: \${{ steps.s.outputs.x }}
    steps: []
  plain:
    needs: a
    runs-on: ubuntu-latest
    steps: []
  gate:
    needs: [a, m]
    if: \${{ !cancelled() && needs.m.outputs.x == 'go' }}
    runs-on: ubuntu-latest
    steps: []
  cleanup:
    needs: a
    if: \${{ always() }}
    runs-on: ubuntu-latest
    steps: []
  onfail:
    needs: a
    if: \${{ failure() }}
    runs-on: ubuntu-latest
    steps: []
  docs:
    needs: a
    if: \${{ needs.a.outputs.docs_only != 'true' }}
    runs-on: ubuntu-latest
    steps: []
  mixed:
    needs: a
    if: \${{ contains(github.ref, 'main') && !cancelled() }}
    runs-on: ubuntu-latest
    steps: []
  literal:
    needs: a
    if: true
    runs-on: ubuntu-latest
    steps: []
  dock:
    runs-on: ubuntu-latest
    steps:
      - run: docker ps
  never:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps: []
`;
const plan = planWorkflow(
  wf,
  { name: "push", ref: "refs/heads/main" },
  { readFile: () => undefined },
);
const job = (id: string) => plan.jobs.find((j) => j.id === id)!;
const ok = (outputs: Record<string, string> = {}): NeedStatus => ({ state: "success", outputs });
const st = (state: NeedStatus["state"], extra: Partial<NeedStatus> = {}): NeedStatus => ({
  state,
  ...extra,
});

describe("jobReadiness", () => {
  test("waits until every need is terminal", () => {
    expect(jobReadiness(job("plain"), { a: st("running") }).decision).toBe("wait");
    expect(jobReadiness(job("plain"), { a: st("queued") }).decision).toBe("wait");
    expect(jobReadiness(job("plain"), {}).decision).toBe("wait");
  });

  test("default if is success(): ready after success, skipped after anything else", () => {
    expect(jobReadiness(job("plain"), { a: ok() }).decision).toBe("ready");
    for (const s of ["failure", "infra_error", "cancelled", "skipped"] as const) {
      expect(jobReadiness(job("plain"), { a: st(s) })).toMatchObject({ decision: "skip" });
    }
  });

  test("continue-on-error: a failed need counts as success", () => {
    expect(
      jobReadiness(job("plain"), { a: st("failure", { continueOnError: true }) }).decision,
    ).toBe("ready");
  });

  test("always() and failure() see the needs results", () => {
    expect(jobReadiness(job("cleanup"), { a: st("failure") }).decision).toBe("ready");
    expect(jobReadiness(job("onfail"), { a: st("failure") }).decision).toBe("ready");
    expect(jobReadiness(job("onfail"), { a: ok() })).toMatchObject({ decision: "skip" });
  });

  test("outputs of every leg of a matrix need are injected", () => {
    const needs = { a: ok(), "m[0]": ok({ x: "" }), "m[1]": ok({ x: "go" }) };
    expect(jobReadiness(job("gate"), needs).decision).toBe("ready");
    expect(jobReadiness(job("gate"), { ...needs, "m[1]": ok({ x: "stop" }) })).toMatchObject({
      decision: "skip",
    });
  });

  test("a cancelled run cancels queued jobs; unsupported and static skips skip", () => {
    expect(jobReadiness(job("plain"), { a: ok() }, { cancelled: true })).toMatchObject({
      decision: "cancel",
    });
    // an unsupported job is ready: the runner fails it with the reason, it is never skipped
    expect(jobReadiness(job("dock"), {})).toMatchObject({ decision: "ready" });
    expect(jobReadiness(job("never"), {})).toMatchObject({ decision: "skip" });
  });

  test("an if: without a status function gets an implicit success() (#607)", () => {
    expect(jobReadiness(job("docs"), { a: ok() }).decision).toBe("ready");
    for (const s of ["failure", "infra_error", "cancelled", "skipped"] as const) {
      expect(jobReadiness(job("docs"), { a: st(s) })).toMatchObject({ decision: "skip" });
      expect(jobReadiness(job("literal"), { a: st(s) })).toMatchObject({ decision: "skip" });
    }
    expect(jobReadiness(job("literal"), { a: ok() }).decision).toBe("ready");
    expect(
      jobReadiness(job("docs"), { a: st("failure", { continueOnError: true }) }).decision,
    ).toBe("ready");
  });

  test("a skip the needs caused names success(), not the user's if: (#669)", () => {
    const implicit = {
      decision: "skip",
      reason: "if: success() is false",
      cause: "needs",
    } as const;
    expect(jobReadiness(job("docs"), { a: st("skipped") })).toEqual(implicit);
    expect(jobReadiness(job("literal"), { a: st("skipped") })).toEqual(implicit);
    expect(jobReadiness(job("plain"), { a: st("skipped") })).toEqual(implicit);
    // the needs passed, so the user's own expression is the cause
    expect(jobReadiness(job("docs"), { a: ok({ docs_only: "true" }) })).toEqual({
      decision: "skip",
      reason: "if: \${{ needs.a.outputs.docs_only != 'true' }} is false",
      cause: "if",
    });
    // false even with a forced to success (no github.ref here): the expression is the cause
    expect(jobReadiness(job("mixed"), { a: st("failure") })).toEqual({
      decision: "skip",
      reason: "if: \${{ contains(github.ref, 'main') && !cancelled() }} is false",
      cause: "if",
    });
    // a plan-time false if: is the job's own
    expect(jobReadiness(job("never"), {})).toMatchObject({ decision: "skip", cause: "if" });
  });

  describe("a false if: is re-evaluated with every need forced to success (#669)", () => {
    // [b's if:, a's state, expected]: `needs` when the counterfactual is true, `if` when it is
    // false, `ready` when b runs. github.ref is refs/heads/main.
    const rows: [string, NeedStatus["state"], "needs" | "if" | "ready"][] = [
      ["${{ success() && github.ref == 'refs/heads/main' }}", "skipped", "needs"],
      ["${{ success() && github.ref == 'refs/heads/main' }}", "failure", "needs"],
      ["${{ success() && github.ref == 'refs/heads/never' }}", "skipped", "if"],
      ["${{ success() && github.ref == 'refs/heads/never' }}", "failure", "if"],
      ["${{ success() && true }}", "skipped", "needs"],
      ["${{ success() || failure() }}", "skipped", "needs"],
      ["${{ success() || failure() }}", "cancelled", "needs"],
      ["${{ success() || failure() }}", "failure", "ready"],
      ["${{ success () }}", "skipped", "needs"],
      ["${{ success() }}", "infra_error", "needs"],
      ["success()", "skipped", "needs"],
      ["${{ always() }}", "failure", "ready"],
      ["${{ always() && github.ref == 'refs/heads/never' }}", "failure", "if"],
      ["${{ always() && needs.a.outputs.go == 'yes' }}", "failure", "if"],
      ["${{ !cancelled() && github.ref == 'refs/heads/main' }}", "cancelled", "ready"],
      ["${{ failure() }}", "cancelled", "if"],
      ["${{ failure() }}", "success", "if"],
      ["${{ needs.a.result == 'success' }}", "skipped", "needs"],
      ["github.ref == 'refs/heads/main'", "skipped", "needs"],
      ["${{ needs.a.outputs.go == 'yes' }}", "failure", "if"],
    ];
    const ctx = { contexts: { github: { ref: "refs/heads/main" } } };
    for (const [cond, state, expected] of rows) {
      test(`${cond} with a ${state} need: ${expected}`, () => {
        const yaml = `on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps: []
  b:
    needs: a
    if: ${JSON.stringify(cond)}
    runs-on: ubuntu-latest
    steps: []
`;
        const p = planWorkflow(
          yaml,
          { name: "push", ref: "refs/heads/main" },
          {
            readFile: () => undefined,
          },
        );
        const b = p.jobs.find((j) => j.id === "b")!;
        const verdict = jobReadiness(b, { a: st(state) }, ctx);
        if (expected === "ready") expect(verdict).toEqual({ decision: "ready" });
        else expect(verdict).toMatchObject({ decision: "skip", cause: expected });
      });
    }
  });

  test("a status function anywhere in the if: disables the implicit success()", () => {
    expect(jobReadiness(job("mixed"), { a: st("failure") }).decision).toBe("skip");
    expect(
      jobReadiness(job("gate"), { a: st("failure"), "m[0]": ok(), "m[1]": ok() }),
    ).toMatchObject({ decision: "skip" });
    expect(jobReadiness(job("cleanup"), { a: st("cancelled") }).decision).toBe("ready");
    expect(jobReadiness(job("onfail"), { a: st("failure") }).decision).toBe("ready");
  });
});

describe("hasStatusFunction", () => {
  test("parses the expression", () => {
    expect(hasStatusFunction("always()")).toBe(true);
    expect(hasStatusFunction("a == 1 && !Cancelled()")).toBe(true);
    expect(hasStatusFunction("contains(x, 'success()')")).toBe(false);
    expect(hasStatusFunction("needs.a.outputs.success == 'x'")).toBe(false);
  });
});
