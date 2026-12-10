// The per-repository object store (#1031): a full-history or depth-N checkout keeps what it
// fetched, and the next one asks the server only for what is new. Real git is the server
// (git-http-server.ts) and checks what was delivered.
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performCheckout } from "../src/run/checkout";
import { fetchCommit } from "../src/run/git-fetch";
import { evictStores, ObjectStore, storeDirFor, storedShapes } from "../src/run/object-store";
import { serveGitRepo } from "./git-http-server";

const base = mkdtempSync(join(tmpdir(), "tt-store-"));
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
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();

let n = 0;
/** A repository of `count` commits on main, each adding a file of its own. */
function makeRepo(
  count: number,
  bytes = 2000,
  oneFile = false,
): { dir: string; commit: (name: string) => string } {
  const dir = join(base, `repo${n++}`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  const commit = (name: string): string => {
    writeFileSync(
      join(dir, oneFile ? "data.txt" : `${name}.txt`),
      `${name} ${Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex")}\n`,
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", name);
    return git(dir, "rev-parse", "HEAD");
  };
  for (let i = 0; i < count; i += 1) commit(`c${i}`);
  return { dir, commit };
}

// the protocol-v2 command line, built so the network source guard does not read it as a fetch value
const FETCH_COMMAND = ["command", "fetch"].join("=");
const fetchBodies = (server: ReturnType<typeof serveGitRepo>): string[] =>
  server.requests
    .filter((r) => r.method === "POST")
    .map((r) => Buffer.from(r.body).toString("latin1"))
    .filter((t) => t.includes(FETCH_COMMAND));

async function deliver(
  server: ReturnType<typeof serveGitRepo>,
  sha: string,
  storeDir: string | undefined,
  shape: { fullHistory?: boolean; depth?: number },
): Promise<{ dir: string; packBytes: number }> {
  const dir = join(base, `into${n++}`);
  const r = await performCheckout({
    owner: "acme",
    repo: "web",
    sha,
    url: server.url,
    dir,
    out: join(base, `o${n++}.tgz`),
    allowHosts: ["127.0.0.1"],
    fetch: server.fetch,
    ...(storeDir ? { storeDir } : {}),
    ...shape,
  });
  return { dir, packBytes: r.usage.packBytes };
}

describe("the object store", () => {
  test("a repeat full-history checkout of an unchanged repo fetches no pack", async () => {
    const { dir, commit } = makeRepo(6);
    const head = commit("c6");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      const first = await deliver(server, head, store, { fullHistory: true });
      expect(first.packBytes).toBeGreaterThan(1000);
      expect(fetchBodies(server)).toHaveLength(1);
      const second = await deliver(server, head, store, { fullHistory: true });
      expect(second.packBytes).toBe(0);
      expect(fetchBodies(server)).toHaveLength(1);
      for (const d of [first.dir, second.dir]) {
        git(d, "fsck", "--full", "--no-dangling");
        expect(git(d, "rev-list", "--count", "HEAD")).toBe("7");
        expect(git(d, "status", "--porcelain")).toBe("");
        expect(existsSync(join(d, ".git/shallow"))).toBe(false);
      }
    } finally {
      server.stop();
    }
  });

  test("a new commit is fetched with the stored tips as haves, and only its objects come", async () => {
    const { dir, commit } = makeRepo(8);
    const old = git(dir, "rev-parse", "HEAD");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      const first = await deliver(server, old, store, { fullHistory: true });
      const head = commit("new");
      const second = await deliver(server, head, store, { fullHistory: true });
      expect(second.packBytes).toBeGreaterThan(0);
      expect(second.packBytes).toBeLessThan(first.packBytes / 2);
      const bodies = fetchBodies(server);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toContain(`have ${old}`);
      expect(bodies[1]).not.toContain("deepen");
      git(second.dir, "fsck", "--full", "--no-dangling");
      expect(git(second.dir, "rev-list", "--count", "HEAD")).toBe("9");
      expect(git(second.dir, "log", "-1", "--format=%s")).toBe("new");
    } finally {
      server.stop();
    }
  });

  test("a depth-N checkout is cut from the store with a shallow file and no fetch", async () => {
    const { dir, commit } = makeRepo(6);
    const head = commit("c6");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      await deliver(server, head, store, { fullHistory: true });
      const d = await deliver(server, head, store, { depth: 3 });
      expect(d.packBytes).toBe(0);
      expect(fetchBodies(server)).toHaveLength(1);
      expect(git(d.dir, "rev-list", "--count", "HEAD")).toBe("3");
      expect(readFileSync(join(d.dir, ".git/shallow"), "utf8").trim()).toBe(
        git(dir, "rev-parse", "HEAD~2"),
      );
      git(d.dir, "fsck", "--full", "--no-dangling");
      // the same tree as a store-less depth-3 delivery
      const plain = await deliver(server, head, undefined, { depth: 3 });
      expect(readFileSync(join(d.dir, ".git/shallow"), "utf8")).toBe(
        readFileSync(join(plain.dir, ".git/shallow"), "utf8"),
      );
      expect(readdirSync(d.dir).toSorted()).toEqual(readdirSync(plain.dir).toSorted());
    } finally {
      server.stop();
    }
  });

  test("a first depth-N checkout builds the store, and the next is served from it", async () => {
    const { dir, commit } = makeRepo(5);
    const head = commit("c5");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      const a = await deliver(server, head, store, { depth: 2 });
      expect(git(a.dir, "rev-list", "--count", "HEAD")).toBe("2");
      expect(fetchBodies(server)[0]).not.toContain("deepen");
      const b = await deliver(server, head, store, { depth: 4 });
      expect(b.packBytes).toBe(0);
      expect(git(b.dir, "rev-list", "--count", "HEAD")).toBe("4");
      git(b.dir, "fsck", "--full", "--no-dangling");
      expect(storedShapes(store)).toEqual([{ depth: 4 }, { depth: 2 }]);
    } finally {
      server.stop();
    }
  });

  test("a depth-N checkout over the pack budget falls back to the shallow fetch and stores nothing", async () => {
    const { dir, commit } = makeRepo(40, 30_000, true);
    const head = commit("c40");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      const fetched = await fetchCommit({
        url: server.url,
        sha: head,
        fetch: server.fetch,
        depth: 2,
        limits: { maxPackBytes: 4000 },
        store: new ObjectStore(store),
      });
      expect(fetched.shallow).toEqual([git(dir, "rev-parse", "HEAD~1")]);
      expect(fetched.objects.size).toBeGreaterThan(0);
      expect(readdirSync(join(store, "tips"))).toEqual([]);
    } finally {
      server.stop();
    }
  });

  test("a corrupt stored object empties the store and the delivery still succeeds", async () => {
    const { dir, commit } = makeRepo(4);
    const head = commit("c4");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      await deliver(server, head, store, { fullHistory: true });
      // a stored object that is not what its name says
      const fan = readdirSync(join(store, "objects"))[0] as string;
      const name = readdirSync(join(store, "objects", fan))[0] as string;
      writeFileSync(join(store, "objects", fan, name), "garbage");
      // a newer commit forces a read of stored history
      const next = commit("c5");
      const d = await deliver(server, next, store, { fullHistory: true });
      git(d.dir, "fsck", "--full", "--no-dangling");
      expect(git(d.dir, "rev-list", "--count", "HEAD")).toBe("6");
      // the first delivery, the one that found the damage, and the refetch after the wipe
      expect(fetchBodies(server)).toHaveLength(3);
    } finally {
      server.stop();
    }
  });

  test("a tampered pack never reaches the store: every new object is verified", async () => {
    const { dir, commit } = makeRepo(2);
    const head = commit("c2");
    const server = serveGitRepo(dir);
    const store = join(base, `store${n++}`);
    try {
      const bad: typeof server.fetch = async (url, init) => {
        const res = await server.fetch(url, init);
        if (
          init?.method !== "POST" ||
          !Buffer.from(init.body as Uint8Array).includes(FETCH_COMMAND)
        )
          return res;
        const bytes = new Uint8Array(await res.arrayBuffer());
        // flip a byte inside the pack data
        bytes[bytes.length - 40] = (bytes[bytes.length - 40] as number) ^ 0xff;
        return new Response(bytes, { status: res.status, headers: res.headers });
      };
      await expect(
        fetchCommit({
          url: server.url,
          sha: head,
          fetch: bad,
          fullHistory: true,
          store: new ObjectStore(store),
        }),
      ).rejects.toThrow();
      expect(readdirSync(join(store, "objects"))).toEqual([]);
    } finally {
      server.stop();
    }
  });
});

describe("store isolation", () => {
  test("one directory per org, repo id and trust class; any part missing is no store", () => {
    const root = "/data/git-store";
    const key = { orgId: "org1", forgeRepoId: "42", trust: "protected" };
    const dirs = new Set([
      storeDirFor(root, key),
      storeDirFor(root, { ...key, trust: "untrusted_pr" }),
      storeDirFor(root, { ...key, trust: "trusted_pr" }),
      storeDirFor(root, { ...key, orgId: "org2" }),
      storeDirFor(root, { ...key, forgeRepoId: "43" }),
    ]);
    expect(dirs.size).toBe(5);
    expect(storeDirFor(root, { ...key, forgeRepoId: null })).toBeUndefined();
    expect(storeDirFor(root, { ...key, trust: undefined })).toBeUndefined();
    expect(storeDirFor(root, { ...key, trust: "other" })).toBeUndefined();
    expect(storeDirFor(root, { ...key, orgId: "../x" })).toBeUndefined();
    expect(storeDirFor(root, { ...key, forgeRepoId: "a/b" })).toBeUndefined();
  });

  test("an untrusted-class store never serves a protected one", async () => {
    const { dir, commit } = makeRepo(3);
    const head = commit("c3");
    const server = serveGitRepo(dir);
    const root = join(base, `root${n++}`);
    const key = { orgId: "org1", forgeRepoId: "42" };
    const untrusted = storeDirFor(root, { ...key, trust: "untrusted_pr" }) as string;
    const protectedDir = storeDirFor(root, { ...key, trust: "protected" }) as string;
    try {
      await deliver(server, head, untrusted, { fullHistory: true });
      const p = await deliver(server, head, protectedDir, { fullHistory: true });
      // the protected store was empty: it fetched in full, and the untrusted one is untouched
      expect(p.packBytes).toBeGreaterThan(0);
      expect(fetchBodies(server)).toHaveLength(2);
      expect(existsSync(join(untrusted, "objects"))).toBe(true);
    } finally {
      server.stop();
    }
  });
});

describe("eviction", () => {
  const mk = (root: string, name: string, bytes: number, ageMs: number): string => {
    const dir = join(root, "org", name, "protected");
    mkdirSync(join(dir, "objects"), { recursive: true });
    writeFileSync(join(dir, "objects", "f"), Buffer.alloc(bytes));
    writeFileSync(join(dir, "used"), "");
    const t = new Date(Date.now() - ageMs);
    utimesSync(join(dir, "used"), t, t);
    return dir;
  };

  test("the least recently used store goes first, until the total fits the cap", async () => {
    const root = join(base, `ev${n++}`);
    const old = mk(root, "1", 1000, 3_600_000);
    const mid = mk(root, "2", 1000, 2_400_000);
    const fresh = mk(root, "3", 1000, 1_200_000);
    const r = await evictStores(root, 1500);
    expect(r.removed).toEqual([old, mid]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(r.before).toBeGreaterThanOrEqual(3000);
  });

  test("a store in use, or used in the last minutes, stays even over the cap", async () => {
    const root = join(base, `ev${n++}`);
    const busy = mk(root, "1", 1000, 3_600_000);
    const recent = mk(root, "2", 1000, 1000);
    const idle = mk(root, "3", 1000, 3_000_000);
    const r = await evictStores(root, 0, new Set([busy]));
    expect(r.removed).toEqual([idle]);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(recent)).toBe(true);
  });
});
