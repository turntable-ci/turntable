// The job result cache key (#870, slice 1): same inputs give the same key, each input changes it,
// an unreferenced context value does not, and no secret or vars value is stored in clear.
import { describe, expect, test } from "bun:test";
import {
  canonicalJson,
  computeResultKey,
  expressionBodies,
  type KeyInputs,
  referencedContext,
  referencedValues,
  storableInputs,
  stripVolatile,
} from "../src/result-cache/key";

const TREE = "a".repeat(40);
const WF = `
name: ci
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ github.event_name }} \${{ vars.REGION }}"
      - if: github.event.pull_request.number == 3
        run: ./test.sh
`;

const base = (): KeyInputs => ({
  plan: {
    planned: { key: "test", id: "test", name: "test" },
    files: [{ path: "w.yml", sha256: "x" }],
  },
  workflowBlob: "b".repeat(40),
  image: "sha256:" + "c".repeat(64),
  needsOutputs: { build: { out: "1" } },
  ctx: { "github.event_name": "push" },
  tree: TREE,
});
const key = (i: KeyInputs) => computeResultKey(i).key;

describe("computeResultKey", () => {
  test("same inputs give the same key, whatever the member order", () => {
    const a = base();
    const b: KeyInputs = {
      tree: TREE,
      ctx: { "github.event_name": "push" },
      needsOutputs: { build: { out: "1" } },
      image: a.image,
      workflowBlob: a.workflowBlob,
      plan: {
        files: [{ sha256: "x", path: "w.yml" }],
        planned: { name: "test", id: "test", key: "test" },
      },
    };
    expect(key(a)).toBe(key(b));
    expect(key(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("each listed input changing changes the key", () => {
    const k = key(base());
    const changed: KeyInputs[] = [
      { ...base(), plan: { planned: { key: "test", id: "test", name: "other" }, files: [] } },
      { ...base(), workflowBlob: "d".repeat(40) },
      { ...base(), image: "sha256:" + "e".repeat(64) },
      { ...base(), needsOutputs: { build: { out: "2" } } },
      { ...base(), needsOutputs: {} },
      { ...base(), ctx: { "github.event_name": "merge_group" } },
      { ...base(), ctx: {} },
      { ...base(), tree: "f".repeat(40) },
    ];
    const keys = new Set([k, ...changed.map(key)]);
    expect(keys.size).toBe(changed.length + 1);
  });

  test("the key version is part of the encoding", () => {
    expect(computeResultKey(base()).canonical).toContain('"v":1');
  });

  test("known volatile plan fields are stripped by path", () => {
    const a = {
      ...base(),
      plan: { planned: { id: "t", run_id: "r1", created_at: 1, nested: { x: 1 } } },
    };
    const b = {
      ...base(),
      plan: { planned: { id: "t", run_id: "r2", created_at: 2, nested: { x: 1 } } },
    };
    expect(key(a)).toBe(key(b));
    expect(stripVolatile({ planned: { run_id: "r", keep: 1 }, id_token: "t" })).toEqual({
      planned: { keep: 1 },
    });
  });

  test("a matrix key named like a volatile field stays in the key", () => {
    const leg = (attempt: number, now: string) => ({
      ...base(),
      plan: { planned: { id: "t", matrix: { attempt, now, timestamp: attempt, run_id: now } } },
    });
    expect(key(leg(1, "x"))).not.toBe(key(leg(2, "x")));
    expect(key(leg(1, "x"))).not.toBe(key(leg(1, "y")));
    expect(stripVolatile({ planned: { matrix: { attempt: 2 } } })).toEqual({
      planned: { matrix: { attempt: 2 } },
    });
  });

  test("a missing image digest or a bad tree cannot be keyed", () => {
    expect(() => computeResultKey({ ...base(), image: "" })).toThrow();
    expect(() => computeResultKey({ ...base(), tree: "nope" })).toThrow();
  });

  test("canonical JSON sorts keys and has no whitespace", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe('{"a":[2,{"d":1}],"b":1}');
  });
});

describe("referenced context", () => {
  test("only the paths the job reads are in the key; an unreferenced value does not change it", () => {
    const refs = referencedContext(expressionBodies(WF));
    expect(refs.paths.github).toEqual(["event.pull_request.number", "event_name"]);
    expect(refs.paths.vars).toEqual(["REGION"]);
    expect(refs.whole).toEqual({ github: false, vars: false, inputs: false });
    const mk = (github: Record<string, unknown>, vars: Record<string, string>) =>
      referencedValues(refs, { github, vars, inputs: {}, unresolved: "run1" });
    const one = mk(
      { event_name: "push", sha: "1", ref: "refs/heads/a", run_id: "7" },
      { REGION: "eu", OTHER: "1" },
    );
    const two = mk(
      { event_name: "push", sha: "2", ref: "refs/heads/b", run_id: "8" },
      { REGION: "eu", OTHER: "2" },
    );
    expect(one).toEqual(two);
    expect(mk({ event_name: "merge_group" }, { REGION: "eu" })).not.toEqual(one);
    expect(mk({ event_name: "push" }, { REGION: "us" })).not.toEqual(one);
  });

  test("referencing github.sha or run_id puts it in the key", () => {
    const refs = referencedContext(
      expressionBodies("a: ${{ github.sha }}\nb: ${{ github.run_id }}"),
    );
    const mk = (sha: string, run: string) =>
      referencedValues(refs, { github: { sha }, vars: {}, inputs: {}, unresolved: run });
    expect(mk("1", "r")).not.toEqual(mk("2", "r"));
    // run_id is not known to the plan: it counts as a run-specific value, never shared.
    expect(mk("1", "r1")).not.toEqual(mk("1", "r2"));
  });

  test("a bare or indexed context counts as the whole context; literals are ignored", () => {
    expect(referencedContext(["toJSON(github)"]).whole.github).toBe(true);
    expect(referencedContext(["github[format('x')]"]).whole.github).toBe(true);
    const lit = referencedContext(["contains('github.sha vars.x', matrix.os)"]);
    expect(lit.paths.github).toEqual([]);
    expect(lit.whole.github).toBe(false);
    expect(referencedContext(["secrets.TOKEN != ''"]).secrets).toBe(true);
  });
});

describe("no secret or vars value in clear", () => {
  const SECRET = "known-secret-value-12345";
  const VAR = "known-vars-value-67890";
  const NEED = "known-needs-output-abcde";

  test("stored inputs hold hashes of vars and needs outputs", () => {
    const refs = referencedContext(["vars.TOKEN_URL", "vars.OTHER"]);
    const ctx = referencedValues(refs, {
      github: {},
      vars: { TOKEN_URL: VAR, OTHER: SECRET },
      inputs: {},
      unresolved: "r",
    });
    const i: KeyInputs = { ...base(), ctx, needsOutputs: { build: { out: NEED } } };
    const text = JSON.stringify(storableInputs(i));
    for (const v of [SECRET, VAR, NEED]) expect(text).not.toContain(v);
    // The key still depends on them.
    expect(key(i)).not.toBe(key({ ...i, needsOutputs: { build: { out: "other" } } }));
  });

  test("a whole vars context is hashed leaf by leaf", () => {
    const refs = referencedContext(["toJSON(vars)"]);
    const ctx = referencedValues(refs, {
      github: {},
      vars: { A: VAR },
      inputs: {},
      unresolved: "r",
    });
    expect(JSON.stringify(storableInputs({ ...base(), ctx }))).not.toContain(VAR);
  });
});
