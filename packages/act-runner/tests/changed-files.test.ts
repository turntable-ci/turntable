import { describe, expect, test } from "bun:test";
import {
  MAX_CHANGED_FILES,
  MAX_CHANGED_FILES_BYTES,
  TRUNCATED_MARKER,
  buildChangedFiles,
  changedFilesText,
  parseChangedFiles,
} from "../src/changed-files";
import { planJob } from "../src/plan";

const wf =
  "name: t\non: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
const plan = (changedFiles?: ReturnType<typeof buildChangedFiles>) =>
  planJob(wf, "j", {
    workflowPath: ".github/workflows/ci.yml",
    readFile: () => undefined,
    ...(changedFiles ? { changedFiles } : {}),
  });

describe("changed files", () => {
  test("no base is unknown, never an empty list", () => {
    const c = buildChangedFiles(undefined);
    expect(c.status).toBe("unknown");
    expect(changedFilesText(c)).toBe("");
  });
  test("an empty diff is ok and empty", () => {
    expect(buildChangedFiles([]).status).toBe("ok");
  });
  test("dedupes, drops newline paths, one path per line", () => {
    const c = buildChangedFiles(["a.ts", "a.ts", "b/c.ts", "bad\nname"]);
    expect(changedFilesText(c).startsWith("a.ts\nb/c.ts\n")).toBe(true);
    expect(c.status).toBe("truncated");
    expect(c.total).toBe(3);
  });
  test("a path with an escape or a command prefix is left out and the list is truncated", () => {
    const c = buildChangedFiles(["ok.ts", "\x1b[31mred", "a\x00b"]);
    expect(c).toEqual({ status: "truncated", files: ["ok.ts"], total: 3 });
  });
  test("a long list is cut at the byte cap and truncated", () => {
    const long = "d/".repeat(1000);
    const c = buildChangedFiles(Array.from({ length: 400 }, (_, i) => `${long}${i}`));
    expect(c.status).toBe("truncated");
    expect(changedFilesText(c).length).toBeLessThan(MAX_CHANGED_FILES_BYTES + 200);
  });
  test("a large diff is capped with a marker", () => {
    const files = Array.from({ length: MAX_CHANGED_FILES + 5 }, (_, i) => `f${i}`);
    const c = buildChangedFiles(files);
    expect(c.status).toBe("truncated");
    expect(c.files.length).toBe(MAX_CHANGED_FILES);
    expect(c.total).toBe(MAX_CHANGED_FILES + 5);
    const text = changedFilesText(c);
    expect(text.trimEnd().split("\n").pop()).toStartWith(TRUNCATED_MARKER);
  });
  test("a malformed stored value reads as unknown", () => {
    expect(parseChangedFiles({ status: "ok" }).status).toBe("unknown");
    expect(parseChangedFiles("x").status).toBe("unknown");
    expect(parseChangedFiles(buildChangedFiles(["a"]))).toEqual(buildChangedFiles(["a"]));
  });
  test("the job plan passes the path and status as env, and keeps the body", () => {
    const p = plan(buildChangedFiles(["a.ts"]));
    expect(p.argv).toContain(`TURNTABLE_CHANGED_FILES=${p.layout.changedFilesFile}`);
    expect(p.argv).toContain("TURNTABLE_CHANGED_FILES_STATUS=ok");
    expect(p.changedFilesText).toBe("a.ts\n");
  });
  test("a plan without the list is unknown", () => {
    const p = plan();
    expect(p.argv).toContain("TURNTABLE_CHANGED_FILES_STATUS=unknown");
    expect(p.changedFilesText).toBe("");
  });
});
