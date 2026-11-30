import { expect, test } from "bun:test";
import { createActParser } from "@turntable/act-runner";
import { renderEvent } from "../src/run/render";
import { parseAnnotations, toCheckAnnotation } from "../src/ops/annotations";

const line = (o: Record<string, unknown>): string =>
  `${JSON.stringify({ jobID: "j", stage: "Main", step: "s", stepID: ["1"], time: "t", ...o })}\n`;

test("::group::, lines, ::endgroup:: and ::error:: stay in the rendered (stored) log", () => {
  const act =
    line({ command: "group", arg: "A", raw: "::group::A\n", msg: "  ❓  ::group::A\n" }) +
    line({ raw_output: true, msg: "inside\n" }) +
    line({ command: "endgroup", raw: "::endgroup::\n", msg: "  ❓  ::endgroup::\n" }) +
    line({ command: "error", arg: "boom", raw: "::error::boom\n" }) +
    line({ command: "warning", arg: "careful" }) +
    line({ command: "set-output", arg: "x=1", name: "x" }) +
    line({ command: "add-mask", arg: "hunter2" });
  const text = createActParser().push(act).map(renderEvent).join("");
  expect(text).toBe("::group::A\ninside\n::endgroup::\n::error::boom\n::warning::careful\n");
});

test("annotations parse file, line, title, escapes and levels", () => {
  const a = parseAnnotations(
    "x\n::warning::w\n::error file=src/a.ts,line=4,endLine=6,title=T%2CU::m%0Ab\n::notice::n",
  );
  expect(a.map((x) => x.level)).toEqual(["warning", "error", "notice"]);
  expect(a[1]).toMatchObject({
    file: "src/a.ts",
    line: 4,
    end_line: 6,
    title: "T,U",
    message: "m\nb",
  });
  expect(toCheckAnnotation(a[1]!)).toEqual({
    path: "src/a.ts",
    start_line: 4,
    end_line: 6,
    annotation_level: "failure",
    message: "m\nb",
    title: "T,U",
  });
  expect(toCheckAnnotation(a[0]!)).toMatchObject({ path: ".github", start_line: 1 });
});
