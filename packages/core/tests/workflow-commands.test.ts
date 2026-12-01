import { expect, test } from "bun:test";
import { createActParser } from "@turntable/act-runner";
import { SecretRegistry, redactString } from "@turntable/redact";
import { renderEvent } from "../src/run/render";
import { parseAnnotations, toCheckAnnotation } from "../src/ops/annotations";
import { within } from "../../../scripts/perf-bound";

const line = (o: Record<string, unknown>): string =>
  `${JSON.stringify({ jobID: "j", stage: "Main", step: "s", stepID: ["1"], time: "t", ...o })}\n`;

test("::group::, lines, ::endgroup:: and ::error:: stay in the rendered (stored) log", () => {
  const act =
    line({ command: "group", arg: "A", raw: "::group::A\n", msg: "  ❓  ::group::A\n" }) +
    line({ raw_output: true, msg: "inside\n" }) +
    line({ command: "endgroup", raw: "::endgroup::\n", msg: "  ❓  ::endgroup::\n" }) +
    line({ command: "error", arg: "boom", raw: "::error::boom\n", msg: "  ❗  ::error::boom\n" }) +
    line({ command: "warning", arg: "careful", msg: "  ❓  ::warning::careful\n" }) +
    line({ command: "set-output", arg: "x=1", name: "x", msg: "  ❓  ::set-output::x=1" }) +
    line({ command: "add-mask", arg: "hunter2", msg: "  ❓  ::add-mask::***" });
  const text = createActParser().push(act).map(renderEvent).join("");
  expect(text).toBe("::group::A\ninside\n::endgroup::\n::error::boom\n::warning::careful\n");
});

test("an ::add-mask:: value in act's unmasked raw and arg never reaches the stored log or annotations", () => {
  const secret = ["runtime", "minted", String(42)].join("-");
  const act =
    line({ command: "add-mask", arg: secret, msg: "  ❓  ::add-mask::***" }) +
    line({
      command: "error",
      arg: `auth failed for ${secret}`,
      raw: `::error::auth failed for ${secret}\n`,
      msg: "  ❗  ::error::auth failed for ***\n",
    }) +
    line({ command: "warning", arg: secret, raw: `::warning::${secret}` });
  const text = createActParser().push(act).map(renderEvent).join("");
  expect(text).toBe("::error::auth failed for ***\n");
  expect(text).not.toContain(secret);
  expect(JSON.stringify(parseAnnotations(text))).not.toContain(secret);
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

// What `@actions/core` prints for a secret: escaped, and act masks only the unescaped value.
const esc = (v: string, prop = false): string => {
  const d = v.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  return prop ? d.replaceAll(":", "%3A").replaceAll(",", "%2C") : d;
};
/** The stored text of an act stream: render, then the job's redactor with its registry. */
function stored(act: string, registry: SecretRegistry): string {
  return redactString(createActParser().push(act).map(renderEvent).join(""), registry);
}

test("a secret printed in its escaped form never reaches the stored log or annotations", () => {
  const cases: { secret: string; cmd: (e: string) => string }[] = [
    { secret: ["ab%cd", "efgh+ijkl"].join("/"), cmd: (e) => `::error::login failed with ${e}` },
    { secret: ["svc", "p@ss-9876"].join(":"), cmd: (e) => `::error title=${e}::boom` },
    { secret: ["first-line-9", "second-line-9"].join("\n"), cmd: (e) => `::error::${e}` },
  ];
  for (const { secret, cmd } of cases) {
    const registry = new SecretRegistry({ warn: () => {} });
    registry.register(secret);
    const e = esc(secret, cmd("").includes("title="));
    const text = stored(line({ command: "error", msg: `  ❗  ${cmd(e)}\n` }), registry);
    expect(text).not.toContain(e);
    expect(text).not.toContain(secret);
    const annotations = parseAnnotations(text);
    expect(annotations).toHaveLength(1);
    for (const a of annotations) {
      expect(a.message.includes(secret)).toBe(false);
      expect((a.title ?? "").includes(secret)).toBe(false);
      const c = toCheckAnnotation(a);
      expect(c.message.includes(secret)).toBe(false);
      expect((c.title ?? "").includes(secret)).toBe(false);
    }
  }
});

test("a short add-mask value is redacted in its escaped data and property forms", () => {
  const v = ["p%ss", "1"].join(":");
  const reg = new SecretRegistry({ warn: () => {} });
  reg.registerMasked(v);
  const stored = redactString(`::error::pw p%25ss:1\n::error title=p%25ss%3A1::boom\n`, reg);
  expect(stored).not.toContain("p%25ss");
  const ann = parseAnnotations(stored);
  expect(JSON.stringify(ann)).not.toContain(v);
});

test("registering thousands of add-mask values stays within a time budget", () => {
  const reg = new SecretRegistry({ warn: () => {} });
  const t = Date.now();
  for (let i = 0; i < 1000; i++) reg.registerMasked(`value-${i}-%${"x".repeat(20)}`);
  for (let i = 0; i < 50; i++) redactString("a line of ordinary output\n", reg);
  within(Date.now() - t, 5000);
});

test("command lines are only recognised at the start of a line", () => {
  const secret = ["svc", "p@ss-9876"].join(":");
  const text = `::error::real\n  ::error::${esc(secret)}\n`;
  const a = parseAnnotations(text);
  expect(a.map((x) => x.message)).toEqual(["real"]);
});

test("a short escaped add-mask form made only of escapes is not registered", () => {
  const reg = new SecretRegistry({ warn: () => {} });
  reg.registerMasked("%%");
  reg.registerMasked("%");
  expect(redactString("100%25 and %25%25 done", reg)).toBe("100%25 and %25%25 done");
});

test("an escaped credential URL in an annotation file property is dropped, not posted as a path", () => {
  const pw = ["hunter", "2"].join("");
  const url = `https%3A//deploy%3A${pw}@git.example.com/x.ts`;
  const [a] = parseAnnotations(`::error file=${url},title=t::boom\n`);
  expect(a!.file).toBeNull();
  expect(JSON.stringify(a)).not.toContain(pw);
  expect(toCheckAnnotation(a!).path).toBe(".github");
});
