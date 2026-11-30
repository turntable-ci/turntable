import { repoTarballBytes } from "@turntable/act-runner";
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
        `slot wait \\d+ms, fetch \\d+ms, pack inline, ${repoTarballBytes(co.tarball)} bytes, total \\d+ms$`,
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

test("a checkout with submodules logs the submodule time, and a throwing sink does not fail it", async () => {
  const mk = (name: string, files: Record<string, string>, links: [string, string][] = []) => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    for (const [p, text] of Object.entries(files)) writeFileSync(join(dir, p), text);
    if (links.length > 0) {
      writeFileSync(
        join(dir, ".gitmodules"),
        links
          .map(([path]) => `[submodule "${path}"]\n\tpath = ${path}\n\turl = ../lib.git\n`)
          .join(""),
      );
    }
    git(dir, "add", "-A");
    for (const [path, sha] of links)
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${sha},${path}`);
    git(dir, "commit", "-q", "-m", "one");
    return { dir, sha: git(dir, "rev-parse", "HEAD").trim() };
  };
  const lib = mk("lib", { "l.txt": "lib\n" });
  const web = mk("web", { "a.txt": "a\n" }, [["deps/lib", lib.sha]]);
  const servers = { web: serveGitRepo(web.dir, {}), lib: serveGitRepo(lib.dir, {}) };
  const lines: string[] = [];
  try {
    const mkSrc = (log: (m: string) => void) =>
      gitRepoSource({
        cloneUrl: (_owner, repo) => (repo === "lib" ? servers.lib.url : servers.web.url),
        allowHosts: ["127.0.0.1"],
        command: CHECKOUT_COMMAND,
        installationToken: async () => "unused",
        log,
      });
    const bound = { owner: "acme", repo: "web", installationId: "inst-1" };
    const opts = { submodules: "true" as const, submoduleCredentials: true };
    await mkSrc((m) => lines.push(m)).checkout({ sha: web.sha } as never, bound, opts);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/fetch \d+ms, submodules \d+ms, pack \d+ms, \d+ bytes, total \d+ms$/);
    // A sink that throws neither fails the checkout nor adds a second line.
    let throwingCalls = 0;
    const co = await mkSrc(() => {
      throwingCalls += 1;
      throw new Error("sink down");
    }).checkout({ sha: web.sha } as never, bound, opts);
    expect(repoTarballBytes(co.tarball)).toBeGreaterThan(0);
    expect(throwingCalls).toBe(1);
  } finally {
    servers.web.stop();
    servers.lib.stop();
  }
});
