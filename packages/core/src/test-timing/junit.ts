// A bounded, safe reader for the JUnit XML a job uploads (`upload_test_timings`, #1039). The
// content is untrusted, so this is a small scanner and not an XML library: it never resolves a
// DOCTYPE, an external entity or a custom entity (only the five predefined ones and numeric
// references are decoded, in attribute values; anything else stays literal), never builds a tree,
// and stops at fixed caps on size, tags, depth, attribute length and files. It reads only what
// the split needs: each `<testcase>`'s time, attributed to a test file. No test or case name is
// kept.

export const JUNIT_MAX_BYTES = 1_000_000;
export const JUNIT_MAX_TAGS = 200_000;
export const JUNIT_MAX_DEPTH = 64;
export const JUNIT_MAX_FILES = 5_000;
export const FILE_MAX_CHARS = 512;
const ATTR_MAX_CHARS = 2_048;
const MAX_TAG_CHARS = 8_192;

export type JunitFile = { file: string; durationMs: number };
export type JunitResult = {
  files: JunitFile[];
  /** Test cases read. */
  tests: number;
  /** Test cases with no usable file (no `file` attribute and no path-like class or suite name). */
  unattributed: number;
};

export class JunitError extends Error {}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(v: string): string {
  if (!v.includes("&")) return v;
  return v.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (m, body: string) => {
    if (body.startsWith("#")) {
      const cp = body[1] === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return cp > 0x1f && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
        ? String.fromCodePoint(cp)
        : "";
    }
    return ENTITIES[body] ?? m;
  });
}

function attrs(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const v = m[2] ?? m[3] ?? "";
    if (v.length <= ATTR_MAX_CHARS && !out.has(m[1]!)) out.set(m[1]!, v);
  }
  return out;
}

/** A relative, forward-slash path, or null when the text is not one. */
export function cleanTestPath(raw: string): string | null {
  let p = decode(raw).trim().replaceAll("\\", "/");
  if (p === "" || p.length > FILE_MAX_CHARS * 2 || /[\u0000-\u001f\u007f]/.test(p)) return null;
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/{2,}/g, "/");
  if (p.split("/").includes("..")) return null;
  if (p.length > FILE_MAX_CHARS) return null;
  return p === "" ? null : p;
}

/** Path-like: no spaces, and a directory separator or a source file extension (not `com.acme.Thing`). */
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|exs?|scala|dart|c|cc|cpp)$/;
const pathLike = (s: string): boolean => !/\s/.test(s) && (s.includes("/") || SOURCE_EXT.test(s));

function seconds(v: string | undefined): number {
  if (v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 86_400) : 0;
}

export function parseJunit(xml: string): JunitResult {
  if (Buffer.byteLength(xml, "utf8") > JUNIT_MAX_BYTES) {
    throw new JunitError(`JUnit XML is over ${JUNIT_MAX_BYTES} bytes`);
  }
  const totals = new Map<string, number>();
  let tests = 0;
  let unattributed = 0;
  let tags = 0;
  // The file named by each open <testsuite>, innermost last (null: that suite names none).
  const suites: (string | null)[] = [];
  const stack: string[] = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    if (xml.startsWith("<!--", lt)) {
      const e = xml.indexOf("-->", lt + 4);
      if (e < 0) throw new JunitError("unterminated comment");
      i = e + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const e = xml.indexOf("]]>", lt + 9);
      if (e < 0) throw new JunitError("unterminated CDATA section");
      i = e + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const e = xml.indexOf("?>", lt + 2);
      if (e < 0) throw new JunitError("unterminated processing instruction");
      i = e + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      // A DOCTYPE (internal subset included) is skipped whole and never interpreted.
      if (!/^<!DOCTYPE/i.test(xml.slice(lt, lt + 9))) throw new JunitError("unexpected markup");
      let depth = 0;
      let j = lt + 2;
      let quote = "";
      for (; j < xml.length; j++) {
        const c = xml[j]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
        if (j - lt > MAX_TAG_CHARS) throw new JunitError("DOCTYPE too long");
      }
      if (j >= xml.length) throw new JunitError("unterminated DOCTYPE");
      i = j + 1;
      continue;
    }
    // A tag: find its end, honouring quotes in attribute values.
    let j = lt + 1;
    let quote = "";
    for (; j < xml.length; j++) {
      const c = xml[j]!;
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
      if (j - lt > MAX_TAG_CHARS) throw new JunitError("tag too long");
    }
    if (j >= xml.length) throw new JunitError("unterminated tag");
    if (++tags > JUNIT_MAX_TAGS) throw new JunitError("too many elements");
    const inner = xml.slice(lt + 1, j);
    i = j + 1;
    if (inner.startsWith("/")) {
      const name = inner.slice(1).trim();
      if (stack.pop() !== name) throw new JunitError("mismatched closing tag");
      if (name === "testsuite") suites.pop();
      continue;
    }
    const selfClose = inner.endsWith("/");
    const body = selfClose ? inner.slice(0, -1) : inner;
    const nameMatch = /^[A-Za-z_][\w.:-]*/.exec(body);
    if (!nameMatch) throw new JunitError("bad element name");
    const name = nameMatch[0];
    const rest = body.slice(name.length);
    if (name === "testsuite" && !selfClose) {
      const a = attrs(rest);
      const f = a.get("file");
      const n = a.get("name");
      const own =
        f !== undefined
          ? cleanTestPath(f)
          : n !== undefined && pathLike(n)
            ? cleanTestPath(n)
            : null;
      // An inner suite (a describe block) without its own path inherits the file's.
      suites.push(own ?? suites[suites.length - 1] ?? null);
    } else if (name === "testcase") {
      const a = attrs(rest);
      tests++;
      const f = a.get("file");
      const c = a.get("classname");
      let file: string | null = f !== undefined ? cleanTestPath(f) : null;
      if (file === null) file = suites[suites.length - 1] ?? null;
      if (file === null && c !== undefined && pathLike(c)) file = cleanTestPath(c);
      if (file === null) unattributed++;
      else {
        if (!totals.has(file) && totals.size >= JUNIT_MAX_FILES) {
          throw new JunitError(`more than ${JUNIT_MAX_FILES} test files`);
        }
        totals.set(file, (totals.get(file) ?? 0) + seconds(a.get("time")) * 1000);
      }
    }
    if (!selfClose) {
      stack.push(name);
      if (stack.length > JUNIT_MAX_DEPTH) throw new JunitError("elements nested too deeply");
    }
  }
  if (stack.length > 0) throw new JunitError("unclosed element");
  if (tags === 0) throw new JunitError("no XML elements found");
  return {
    files: [...totals].map(([file, ms]) => ({ file, durationMs: Math.round(ms) })),
    tests,
    unattributed,
  };
}
