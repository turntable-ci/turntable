import { describe, expect, test } from "bun:test";
import { refusalKind } from "../../core/src/poll/workflow-preview";
import { planWorkflow } from "../src/workflow-plan";

const push = { name: "push", ref: "refs/heads/main" } as const;
const readFile = (): undefined => undefined;

const wf = (step: string): string =>
  `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo one\n${step}\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo plain\n`;

describe("parallel steps are refused at plan time (#727)", () => {
  const cases: [string, string][] = [
    [
      "background",
      "      - id: s\n        name: bg\n        run: sleep 1\n        background: true",
    ],
    ["wait", "      - wait: [s]"],
    ["wait-all", "      - wait-all: true"],
    ["cancel", "      - cancel: s"],
    ["parallel", "      - parallel:\n          - run: echo x\n          - run: echo y"],
  ];
  for (const [key, step] of cases) {
    test(key, () => {
      const plan = planWorkflow(wf(step), push, { readFile });
      const a = plan.jobs.find((j) => j.id === "a");
      expect(a?.unsupported).toContain(`uses ${key}, and`);
      expect(a?.unsupported).toContain("parallel steps are not supported yet");
      // Other jobs in the workflow are unaffected.
      expect(plan.jobs.find((j) => j.id === "b")?.unsupported).toBeUndefined();
    });
  }
});

describe("background false and reason text (#727)", () => {
  test("a literal background: false step runs as a normal step", () => {
    const plan = planWorkflow(wf("      - run: echo x\n        background: false"), push, {
      readFile,
    });
    expect(plan.jobs.find((j) => j.id === "a")?.unsupported).toBeUndefined();
  });
  test("a background expression is still refused", () => {
    const plan = planWorkflow(wf("      - run: echo x\n        background: ${{ vars.BG }}"), push, {
      readFile,
    });
    expect(plan.jobs.find((j) => j.id === "a")?.unsupported).toContain("uses background, and");
  });
  test("the reason has no stray colon", () => {
    const plan = planWorkflow(
      wf("      - name: bg\n        run: x\n        background: true"),
      push,
      {
        readFile,
      },
    );
    expect(plan.jobs.find((j) => j.id === "a")?.unsupported).toBe(
      "step bg uses background, and parallel steps are not supported yet",
    );
  });
  test("a blank step name falls back to the step number", () => {
    const plan = planWorkflow(wf('      - name: ""\n        wait-all: true'), push, { readFile });
    expect(plan.jobs.find((j) => j.id === "a")?.unsupported).toBe(
      "step #2 uses wait-all, and parallel steps are not supported yet",
    );
  });
  test("a step name that looks like another refusal does not change the kind", () => {
    const plan = planWorkflow(wf("      - name: docker build\n        wait-all: true"), push, {
      readFile,
    });
    const why = plan.jobs.find((j) => j.id === "a")?.unsupported ?? "";
    expect(refusalKind(why)).toBe("other");
  });
});
