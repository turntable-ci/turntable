import { describe, expect, test } from "bun:test";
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
      expect(a?.unsupported).toContain(`uses ${key}:`);
      expect(a?.unsupported).toContain("not supported yet");
      // Other jobs in the workflow are unaffected.
      expect(plan.jobs.find((j) => j.id === "b")?.unsupported).toBeUndefined();
    });
  }
});
