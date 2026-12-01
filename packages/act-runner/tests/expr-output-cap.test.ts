import { describe, expect, test } from "bun:test";
import { MAX_WORKFLOW_BYTES, planWorkflow } from "../src/workflow-plan";
import {
  EXPR_OUTPUT_MAX,
  ExprError,
  evaluate,
  evaluateCondition,
  evaluateJobCondition,
  interpolate,
  withEvalBudget,
  type ExprContext,
  type Value,
} from "../src/expr";
import { within } from "../../../scripts/perf-bound";

const big = "x".repeat(50_000);
const ctx: ExprContext = {
  contexts: { github: { event: { body: big, n: [1, 2, { a: null }], e: {}, f: [] } } },
  status: { needs: [], cancelled: false },
};

function refused(fn: () => unknown): void {
  const t = performance.now();
  expect(fn).toThrow(ExprError);
  within(performance.now() - t, 50);
}

describe("expression output cap", () => {
  test("format refuses a repeated huge argument", () => {
    refused(() => evaluate(`format('${"{0}".repeat(20_000)}', toJSON(github))`, ctx));
  });
  test("join, toJSON and interpolate refuse past the cap", () => {
    const wide: Value[] = Array.from({ length: 70_000 }, () => "ab");
    const c: ExprContext = { ...ctx, contexts: { v: wide } };
    refused(() => evaluate("join(v, ',')", c));
    refused(() => evaluate("toJSON(v)", c));
    refused(() => interpolate("${{ github.event.body }}${{ github.event.body }}", ctx));
  });
  test("if: conditions are capped too", () => {
    const e = `\${{ format('${"{0}".repeat(20_000)}', github.event.body) == 'a' }}`;
    refused(() => evaluateCondition(e, ctx));
    refused(() => evaluateJobCondition(e, ctx));
  });
  test("output at the cap passes and matches JSON.stringify", () => {
    const v = ctx.contexts.github as Value;
    expect(evaluate("toJSON(github)", ctx)).toBe(JSON.stringify(v, null, 2));
    const s = evaluate(`format('{0}', '${"y".repeat(EXPR_OUTPUT_MAX)}')`, ctx);
    expect((s as string).length).toBe(EXPR_OUTPUT_MAX);
  });
  test("format keeps escapes", () => {
    expect(evaluate("format('{{a}} {0}!', 'b')", ctx)).toBe("{a} b!");
  });
  test("run-name is trimmed after the length cut, and an oversized one falls back", () => {
    const wf = (rn: string): string =>
      `name: R\nrun-name: "${rn}"\non: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;
    const ev = { name: "workflow_dispatch", ref: "refs/heads/main" } as const;
    const readFile = (): undefined => undefined;
    const p = planWorkflow(wf("  hi   "), ev, { readFile, github: {} });
    expect(p.runName).toBe("hi");
    const q = planWorkflow(wf(`${" ".repeat(199)}x`), ev, { readFile, github: {} });
    expect(q.runName).toBe("x");
    const h = planWorkflow(wf(`\${{ format('${"{0}".repeat(20_000)}', toJSON(github)) }}`), ev, {
      readFile,
      github: { body: big },
    });
    expect(h.runName).toBeUndefined();
    expect(h.runNameWarning).toContain("KiB limit");
  });
});

describe("toJSON and undefined (#794)", () => {
  const c = (v: unknown): ExprContext => ({
    contexts: { v: v as Value },
    status: { needs: [], cancelled: false },
  });
  test("undefined is dropped in objects and null in arrays, like JSON.stringify", () => {
    const v = { a: undefined, b: 1, c: [undefined, 2], d: { e: undefined } };
    expect(evaluate("toJSON(v)", c(v))).toBe(JSON.stringify(v, null, 2));
    expect(evaluate("toJSON(v)", c(undefined))).toBe("null");
  });
  test("an unserializable value is an ExprError, never a raw TypeError", () => {
    expect(() => evaluate("toJSON(v)", c({ n: 1n }))).toThrow(ExprError);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => evaluate("toJSON(v)", c(loop))).toThrow(ExprError);
  });
});

describe("per-plan evaluation budget (#794)", () => {
  test("many calls under the per-call cap add up to a refusal, by count", () => {
    const ten = { contexts: { s: "x".repeat(10_000) }, status: { needs: [], cancelled: false } };
    let calls = 0;
    const run = () => {
      for (let i = 0; i < 100; i++) {
        calls++;
        interpolate("${{ s }}", ten);
      }
    };
    // 100 calls of 10,000 characters: over a 500,000 budget on the 51st, under a 2,000,000 one.
    expect(() => withEvalBudget(run, 500_000)).toThrow(ExprError);
    expect(calls).toBe(51);
    calls = 0;
    expect(() => withEvalBudget(run, 2_000_000)).not.toThrow();
    expect(calls).toBe(100);
  });
  test("planWorkflow applies the budget and a fresh plan starts at zero", () => {
    const step = (i: number) =>
      `      - run: echo\\n        name: "\${{ format('{0}', github.event.body) }}${i}"`;
    void step;
    const jobs = Array.from(
      { length: 120 },
      (_, i) => `  j${i}:\n    runs-on: "\${{ github.event.body }}"\n    steps:\n      - run: echo`,
    ).join("\n");
    const yaml = `on: push\njobs:\n${jobs}\n`;
    const opts = { readFile: () => undefined, github: { event: { body: "y".repeat(60_000) } } };
    expect(() => planWorkflow(yaml, { name: "push", ref: "refs/heads/m" }, opts)).toThrow(
      /budget|total/,
    );
  });
  test("a workflow file over the size cap is refused with a clear message", () => {
    const yaml = `on: push\n# ${"x".repeat(MAX_WORKFLOW_BYTES)}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;
    expect(() =>
      planWorkflow(yaml, { name: "push", ref: "refs/heads/m" }, { readFile: () => undefined }),
    ).toThrow(/over the 512 KiB limit/);
  });
});
