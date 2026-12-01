// Compatibility fixtures (#728): anchors in ingest, and a dispatch with 25 inputs.
import { describe, expect, test } from "bun:test";
import { describeWorkflow } from "../src/poll/ingest";
import { describeDispatchInputs, validateDispatchInputs } from "../src/poll/dispatch-inputs";

const inputs = (n: number): string =>
  Array.from(
    { length: n },
    (_, i) => `      in${i}:\n        type: string\n        default: d${i}\n`,
  ).join("");

describe("anchors in ingest", () => {
  const YAML = `name: A
on: &t
  workflow_dispatch:
    inputs: &ins
      who:
        default: x
  push:
jobs:
  a: &job
    runs-on: ubuntu-latest
    steps: &steps
      - run: echo
  b:
    <<: *job
    needs: [a]
    steps: *steps
`;
  test("jobs expand and needs survive merge keys", () => {
    const d = describeWorkflow(YAML);
    expect(d?.jobs.map((j) => j.key)).toEqual(["a", "b"]);
    expect(d?.jobs[1]?.needs).toEqual(["a"]);
  });
  test("dispatch inputs read through aliases", () => {
    expect(describeDispatchInputs(YAML)?.map((i) => i.name)).toEqual(["who"]);
    const r = validateDispatchInputs(YAML, {});
    expect(r.ok).toBe(true);
  });
});

describe("dispatch with 25 inputs", () => {
  const yaml = (n: number): string =>
    `on:\n  workflow_dispatch:\n    inputs:\n${inputs(n)}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;
  test("25 declared and given inputs validate", () => {
    const given = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`in${i}`, `v${i}`]));
    const r = validateDispatchInputs(yaml(25), given);
    expect(r.ok).toBe(true);
    expect(describeDispatchInputs(yaml(25))).toHaveLength(25);
  });
  test("defaults fill all 25", () => {
    const r = validateDispatchInputs(yaml(25), {});
    expect(r.ok).toBe(true);
  });
  test("26 given inputs are refused", () => {
    const given = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`in${i}`, "v"]));
    expect(validateDispatchInputs(yaml(26), given).ok).toBe(false);
  });
});
