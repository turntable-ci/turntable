// The docs-only rule of the `changes` job (scripts/ci-docs-only.sh): a table of file lists, and a
// real git repository for the rename case (--no-renames lists both sides of a rename).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDocsOnlyPath } from "./ci-classify";

const script = join(import.meta.dir, "ci-docs-only.sh");

function rule(files: string[]): string {
  const r = Bun.spawnSync(["bash", script], { stdin: new TextEncoder().encode(files.join("\n")) });
  return r.stdout.toString().trim();
}

describe("docs-only rule", () => {
  const table: Array<[string, string[], string]> = [
    ["readme only", ["README.md"], "true"],
    ["docs tree and mdx", ["docs/a/b.mdx", "docs/img/x.png", "CHANGELOG.md"], "true"],
    ["hand-written docs page", ["docs/quickstart.mdx"], "true"],
    ["generated configuration doc", ["docs/configuration.mdx"], "false"],
    ["generated agent-interface doc", ["README.md", "docs/agent-interface.mdx"], "false"],
    ["generated openapi", ["docs/openapi.json"], "false"],
    ["generated mcp tools", ["docs/mcp-tools.json"], "false"],
    ["generated compatibility doc", ["docs/compatibility.mdx"], "false"],
    ["doc a test reads", ["docs/log-store.mdx"], "false"],
    ["docs config file", ["docs/package.json", "docs/bun.lock", "docs/worker.ts"], "false"],
    ["skill", ["skills/foo/SKILL.md"], "false"],
    ["workflow markdown", [".github/x.md"], "false"],
    ["lane config markdown", [".longshore/x.md"], "false"],
    ["package readme", ["packages/core/README.md"], "false"],
    ["example markdown", ["examples/a/README.md"], "false"],
    ["empty list", [], "false"],
    ["source file", ["README.md", "packages/core/src/a.ts"], "false"],
    [".github", ["README.md", ".github/workflows/ci.yml"], "false"],
    ["package.json", ["package.json"], "false"],
    ["bun.lock", ["docs/a.md", "bun.lock"], "false"],
    ["scripts", ["scripts/ci-classify.ts"], "false"],
    ["docs lookalike", ["docsify/a.ts"], "false"],
    ["md lookalike", ["notes.md.ts"], "false"],
  ];
  for (const [name, files, want] of table) {
    test(name, () => expect(rule(files)).toBe(want));
  }

  test("the shell rule and ci-classify.ts agree on every table path", () => {
    for (const [, files] of table) {
      for (const f of files) expect([f, rule([f])]).toEqual([f, String(isDocsOnlyPath(f))]);
    }
  });

  test("a rename of source into docs/ is not docs-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-only-"));
    try {
      const git = (...a: string[]) => {
        const r = Bun.spawnSync(["git", "-C", dir, ...a]);
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString();
      };
      git("init", "-q");
      mkdirSync(join(dir, "src"));
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n".repeat(20));
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "base");
      const base = git("rev-parse", "HEAD").trim();
      git("mv", "src/a.ts", "docs/a.md");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "move");
      const files = git("diff", "--no-renames", "--name-only", base, "HEAD").trim().split("\n");
      expect(files.sort()).toEqual(["docs/a.md", "src/a.ts"]);
      expect(rule(files)).toBe("false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
