// Compatibility fixtures (#728): YAML anchors, aliases and merge keys are expanded before the
// planner and trigger routing read a workflow, and `case()` works in `if:` and `with:`.
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { planJob } from "../src/plan";
import { matchTrigger } from "../src/triggers";
import { evaluateCondition, interpolate } from "../src/expr";

const WF = `name: anchors
on: &triggers
  push:
    branches: &main [main]
  pull_request:
    branches: *main
defaults: &defs
  run:
    shell: bash
x-steps: &common
  - run: echo one
  - run: echo two
jobs:
  base: &job
    runs-on: ubuntu-latest
    defaults: *defs
    steps:
      - &first
        name: first
        run: echo first
      - *first
      - run: echo third
  copy:
    <<: *job
    steps: *common
  other:
    <<: *job
    runs-on: ubuntu-22.04
`;

const opts = { workflowPath: ".github/workflows/ci.yml", readFile: (): undefined => undefined };

describe("YAML anchors and aliases", () => {
  test("jobs and steps plan after expansion", () => {
    for (const id of ["base", "copy", "other"]) {
      const p = planJob(WF, id, opts);
      expect(p.argv[p.argv.indexOf("-j") + 1]).toBe(id);
    }
  });
  test("trigger routing sees the expanded `on:` and branch aliases", () => {
    const on = (parse(WF, { merge: true }) as { on: unknown }).on;
    expect(
      matchTrigger(on, { name: "pull_request", ref: "refs/heads/main", baseRef: "main" } as never)
        .matched,
    ).toBe(true);
    expect(matchTrigger(on, { name: "push", ref: "refs/heads/dev" } as never).matched).toBe(false);
    expect(matchTrigger(on, { name: "push", ref: "refs/heads/main" } as never).matched).toBe(true);
  });
  test("merge keys carry job fields", () => {
    const doc = parse(WF, { merge: true }) as {
      jobs: Record<string, { steps: unknown[]; "runs-on": string }>;
    };
    expect(doc.jobs.copy?.["runs-on"]).toBe("ubuntu-latest");
    expect(doc.jobs.copy?.steps).toHaveLength(2);
    expect(doc.jobs.other?.steps).toHaveLength(3);
    expect(doc.jobs.other?.["runs-on"]).toBe("ubuntu-22.04");
    expect(doc.jobs.base?.steps[1]).toEqual(doc.jobs.base?.steps[0]);
  });
});

describe("case() in conditions and strings", () => {
  const c = {
    contexts: { github: { ref: "refs/heads/main" } },
    status: { needs: [], cancelled: false },
  };
  test("if: and interpolation", () => {
    expect(evaluateCondition("${{ case(github.ref == 'refs/heads/main', true, false) }}", c)).toBe(
      true,
    );
    expect(interpolate("v-${{ case(github.ref == 'refs/heads/main', 'prod', 'dev') }}", c)).toBe(
      "v-prod",
    );
  });
});
