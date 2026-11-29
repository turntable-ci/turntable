// One timing line per checkout (#830): slot wait, fetch, pack, bytes, repo and short sha. The
// token and the clone URL never appear in it.
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRepoSource } from "../src/scheduler";
import { CHECKOUT_COMMAND, serveGitRepo } from "./git-http-server";

const base = mkdtempSync(join(tmpdir(), "ls-cotiming-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const ENV = {
  PATH: process.env.PATH ?? "",
  HOME: base,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" });

test("a checkout logs one timing line without credentials", async () => {
  const dir = join(base, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  const sha = git(dir, "rev-parse", "HEAD").trim();
  const token = `tt-marker-${crypto.randomUUID().replaceAll("-", "")}`;
  const server = serveGitRepo(dir, {});
  const lines: string[] = [];
  try {
    const src = gitRepoSource({
      cloneUrl: () => server.url,
      allowHosts: ["127.0.0.1"],
      command: CHECKOUT_COMMAND,
      installationToken: async () => token,
      log: (m) => lines.push(m),
    });
    const co = await src.checkout({ sha } as never, {
      owner: "acme",
      repo: "web",
      installationId: "inst-1",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`checkout acme/web@${sha.slice(0, 8)}: `);
    expect(lines[0]).toMatch(
      new RegExp(
        `slot wait \\d+ms, fetch \\d+ms, pack inline, ${co.tarball.byteLength} bytes, total \\d+ms$`,
      ),
    );
    expect(lines[0]).not.toContain(token);
    expect(lines[0]).not.toContain("http");
  } finally {
    server.stop();
  }
});

test("a failed checkout still logs one line, without the error text", async () => {
  const lines: string[] = [];
  const sha = "a".repeat(40);
  const src = gitRepoSource({
    cloneUrl: () => "http://127.0.0.1:1/none.git",
    allowHosts: ["127.0.0.1"],
    command: CHECKOUT_COMMAND,
    log: (m) => lines.push(m),
  });
  await expect(
    src.checkout({ sha } as never, { owner: "acme", repo: "web", installationId: null }),
  ).rejects.toThrow();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(
    new RegExp(
      `^checkout acme/web@${sha.slice(0, 8)}: failed after \\d+ms \\(slot wait \\d+ms\\)$`,
    ),
  );
});
