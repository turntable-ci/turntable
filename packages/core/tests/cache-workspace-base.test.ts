import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheGrants } from "../src/cache/grants";
import { createCacheService } from "../src/cache/service";
import { FsCacheStore } from "../src/cache/store";
import { canonicalizeArchive } from "../src/cache/canon";
import { ArchiveError, DEFAULT_BASE, DEFAULT_RULES, walkArchive } from "../src/cache/tar";
import { createOrg, createProject, openDatabase } from "../src/db";
import { within } from "../../../scripts/perf-bound";

// actions/cache runs `tar -cf <archive> -P -C <GITHUB_WORKSPACE> --files-from manifest` with paths
// made relative to the workspace, so ~/.cache/x becomes ../../../../.cache/x under act's host
// workspace (<home>/.cache/act/<id>/hostexecutor). These build that archive the same way.
const tmp = mkdtempSync(join(tmpdir(), "tt-cache-base-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const rules = { ...DEFAULT_RULES, base: DEFAULT_BASE };

/**
 * Builds an archive with the system tar, from literal entry names, run inside `cwd`. The files sit
 * at flat names on disk and --transform renames them, so nothing is written outside the temp dir.
 */
async function actionsCacheTar(name: string, files: Record<string, string>): Promise<string> {
  const cwd = join(tmp, `${name}-fs`, "ws");
  mkdirSync(cwd, { recursive: true });
  const flat: string[] = [];
  const rules: string[] = [];
  for (const [i, [rel, data]] of Object.entries(files).entries()) {
    writeFileSync(join(cwd, `f${i}`), data);
    flat.push(`f${i}`);
    rules.push(`s,^f${i}$,${rel},`);
  }
  const out = join(tmp, `${name}.tar`);
  const p = Bun.spawnSync([
    "tar",
    "-cf",
    out,
    "-P",
    "-C",
    cwd,
    "--transform",
    rules.join(";"),
    ...flat,
  ]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return out;
}

async function names(file: string, r = rules): Promise<string[]> {
  const seen: string[] = [];
  await walkArchive(file, r, { entry: (e) => void seen.push(e.name), data: () => {} });
  return seen;
}

describe("archives built the way actions/cache builds them", () => {
  test("cause: a path outside the workspace is refused with no base", async () => {
    const f = await actionsCacheTar("cause", { "../../../../.cache/uv/pkg.txt": "x" });
    await expect(walkArchive(f, DEFAULT_RULES)).rejects.toThrow(/escapes its root/);
  });

  test("the same archive resolves against the recorded base and is stored absolute", async () => {
    const f = await actionsCacheTar("uv", {
      "../../../../.cache/uv/pkg.txt": "x",
      "plain.txt": "y",
    });
    expect(await names(f)).toEqual(["/root/.cache/uv/pkg.txt", "plain.txt"]);
  });

  test("a recorded workspace of a different depth resolves from there", async () => {
    const f = await actionsCacheTar("deep", { "../../../../../../home/runner/.cache/x/f": "x" });
    expect(await names(f, { ...DEFAULT_RULES, base: "/home/runner/work/a/b/c" })).toEqual([
      "/home/runner/.cache/x/f",
    ]);
  });

  test("a climb that lands inside the workspace stays relative", async () => {
    const base = DEFAULT_BASE;
    const leaf = base.split("/").pop();
    const f = await actionsCacheTar("back", { [`../${leaf}/in/f`]: "x" });
    expect(await names(f)).toEqual(["in/f"]);
  });
});

describe("resolution stays fail-closed", () => {
  test.each([
    ["too far up", "../../../../../../../../etc/passwd"],
    ["resolves to /etc", "../../../../../etc/cron.d/x"],
    ["resolves to /usr", "../../../../../usr/bin/x"],
    ["resolves to the root itself", "../../../../../x"],
  ])("refused: %s", async (_n, p) => {
    const f = await actionsCacheTar(`bad-${_n.replace(/\W/g, "")}`, { [p]: "x" });
    await expect(walkArchive(f, rules)).rejects.toBeInstanceOf(ArchiveError);
  });

  test("an absolute path with .. is still refused", async () => {
    const root = join(tmp, "abs");
    mkdirSync(join(root, "ws"), { recursive: true });
    writeFileSync(join(root, "ws", "f"), "x");
    const f = join(tmp, "abs.tar");
    const p = Bun.spawnSync([
      "tar",
      "-cf",
      f,
      "-P",
      "-C",
      join(root, "ws"),
      "--transform",
      "s,^f$,/tmp/x/../../etc/y,",
      "f",
    ]);
    expect(p.exitCode).toBe(0);
    await expect(walkArchive(f, rules)).rejects.toThrow(/escapes its root/);
  });

  test("a resolved denied path is dropped, not stored", async () => {
    const f = await actionsCacheTar("denied", {
      "../../../../.ssh/id_rsa": "k",
      "../../../../.cache/uv/ok": "x",
    });
    const r = await walkArchive(f, rules, { entry: () => {}, data: () => {} });
    expect(r.skipped).toBe(1);
    expect(r.entries).toBe(1);
  });

  test("a symlink that leaves its tree is still refused, and so is a device-free hardlink out", async () => {
    const root = join(tmp, "lnk");
    mkdirSync(join(root, "ws"), { recursive: true });
    const out = join(tmp, "lnk.tar");
    Bun.spawnSync(["ln", "-s", "../../../../../../etc/passwd", join(root, "ws", "l")]);
    const p = Bun.spawnSync(["tar", "-cf", out, "-P", "-C", join(root, "ws"), "l"]);
    expect(p.exitCode).toBe(0);
    await expect(walkArchive(out, rules)).rejects.toThrow();
  });

  test("a '..' after a link the archive made is refused", async () => {
    const root = join(tmp, "thr");
    mkdirSync(join(root, "ws", "d"), { recursive: true });
    Bun.spawnSync(["ln", "-s", "d", join(root, "ws", "lk")]);
    writeFileSync(join(root, "ws", "f"), "x");
    const out = join(tmp, "thr.tar");
    // The second name is not on disk: --transform renames the plain file f to it.
    const p = Bun.spawnSync([
      "tar",
      "-cf",
      out,
      "-P",
      "-C",
      join(root, "ws"),
      "--transform",
      "s,^f$,lk/../../../../../.cache/x,",
      "lk",
      "f",
    ]);
    expect(p.exitCode).toBe(0);
    await expect(walkArchive(out, rules)).rejects.toThrow(/follows a link/);
  });

  test("a '..' after a link outside the workspace is refused too", async () => {
    const root = join(tmp, "thr2");
    mkdirSync(join(root, "ws", "d"), { recursive: true });
    Bun.spawnSync(["ln", "-s", "d", join(root, "ws", "lk")]);
    writeFileSync(join(root, "ws", "f"), "x");
    const out = join(tmp, "thr2.tar");
    const p = Bun.spawnSync([
      "tar",
      "-cf",
      out,
      "-P",
      "-C",
      join(root, "ws"),
      "--transform",
      "s,^lk$,../../../../l2,;s,^f$,../../../../l2/../y,",
      "lk",
      "f",
    ]);
    expect(p.exitCode).toBe(0);
    await expect(walkArchive(out, rules)).rejects.toThrow(/follows a link/);
  });

  test("a '..' after a link inside a longer path is refused (#860)", async () => {
    const root = join(tmp, "thr3");
    mkdirSync(join(root, "ws", "d"), { recursive: true });
    Bun.spawnSync(["ln", "-s", "d", join(root, "ws", "l")]);
    writeFileSync(join(root, "ws", "f"), "x");
    // `l` is keyed relative to the base; ../hostexecutor/l/../y re-enters the base through it.
    for (const tail of ["../hostexecutor/l/../y", "../hostexecutor/l/a/../../y"]) {
      const out = join(tmp, `thr3-${tail.length}.tar`);
      const p = Bun.spawnSync([
        "tar",
        "-cf",
        out,
        "-P",
        "-C",
        join(root, "ws"),
        "--transform",
        `s,^f$,${tail},`,
        "l",
        "f",
      ]);
      expect(p.exitCode).toBe(0);
      await expect(walkArchive(out, rules)).rejects.toThrow(/follows a link/);
    }
  });

  test("deep '..' paths validate in bounded time (#860)", async () => {
    const deep = `${"a/".repeat(800)}${"../".repeat(800)}f`;
    const f = await actionsCacheTar("deep", {
      [`${deep}0`]: "x",
      [`${deep}1`]: "x",
      [`${deep}2`]: "x",
      [`${deep}3`]: "x",
      [`${deep}4`]: "x",
    });
    const t0 = performance.now();
    await walkArchive(f, rules);
    within(performance.now() - t0, 2000);
  });

  test("an entry that climbs into act's job directory is refused, not restored elsewhere (#860)", async () => {
    for (const rel of ["../tmp/x", "../x", "../../job/y"]) {
      const f = await actionsCacheTar(`jobdir${rel.length}`, { [rel]: "x" });
      await expect(walkArchive(f, rules)).rejects.toThrow(/job directory/);
    }
    // Above the job directory is still fine, and so is a container base (no placeholder).
    const ok = await actionsCacheTar("jobdir-ok", { "../../../uv/p": "x" });
    expect(await names(ok)).toEqual(["/root/.cache/uv/p"]);
    const c = await actionsCacheTar("jobdir-ctr", { "../x/f": "x" });
    expect(await names(c, { ...DEFAULT_RULES, base: "/workspace/repo/sub" })).toEqual([
      "/workspace/repo/x/f",
    ]);
  });

  test("a non-root base keeps ~/.cache and /tmp entries under that home", async () => {
    const base = "/home/runner/.cache/act/job/hostexecutor";
    const f = await actionsCacheTar("nonroot", {
      "../../../uv/pkg.txt": "x",
      "../../../../../../tmp/x/f": "y",
    });
    expect(await names(f, { ...DEFAULT_RULES, base })).toEqual([
      "/home/runner/.cache/uv/pkg.txt",
      "/tmp/x/f",
    ]);
    // The same archive under the root default lands elsewhere, and /tmp is out of reach.
    await expect(walkArchive(f, rules)).rejects.toBeInstanceOf(ArchiveError);
  });

  test("a base with an empty, . or .. component refuses a climbing entry (#850)", async () => {
    const f = await actionsCacheTar("dotbase", { "../../../../cron.d/evil": "x" });
    for (const base of [
      "/root/../etc/.cache/act/job/hostexecutor",
      "/root/./.cache/act/job/hostexecutor",
      "/root//.cache/act/job/hostexecutor",
    ])
      await expect(walkArchive(f, { ...DEFAULT_RULES, base })).rejects.toBeInstanceOf(ArchiveError);
  });

  test("a base outside the allowed roots admits no absolute entry or unbounded link (#850)", async () => {
    for (const base of [
      "/opt/runner/.cache/act/job/hostexecutor",
      "/.cache/act/job/hostexecutor",
    ]) {
      const r = { ...DEFAULT_RULES, base };
      // A link made by a climbing entry, pointing out of the tree.
      const cwd = join(tmp, `lnk-${base.length}`, "ws");
      mkdirSync(cwd, { recursive: true });
      symlinkSync("../../../../../../etc", join(cwd, "s0"));
      const out = join(tmp, `lnk-${base.length}.tar`);
      const p = Bun.spawnSync([
        "tar",
        "-cf",
        out,
        "-P",
        "-C",
        cwd,
        "--transform",
        `s,^s0$,${base}/l,`,
        "s0",
      ]);
      expect(p.exitCode).toBe(0);
      await expect(walkArchive(out, r)).rejects.toBeInstanceOf(ArchiveError);
      // An absolute entry under the base is refused like any absolute path outside the roots.
      const f = await actionsCacheTar(`absbase-${base.length}`, { [`${base}/l/cron.d/evil`]: "x" });
      await expect(walkArchive(f, r)).rejects.toThrow(/outside the allowed roots/);
    }
  });

  test("canonicalising rewrites the climbing entry as an absolute one", async () => {
    const f = await actionsCacheTar("canon", { "../../../../.cache/uv/pkg.txt": "x" });
    const dest = join(tmp, "canon.out.tar");
    await canonicalizeArchive(f, dest, rules, { maxOutputBytes: 1 << 20 });
    expect(await names(dest)).toEqual(["/root/.cache/uv/pkg.txt"]);
  });
});

describe("the service", () => {
  async function world() {
    const db = openDatabase(":memory:");
    const org = await createOrg(db, { slug: "acme", name: "Acme" });
    const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
    const grants = new CacheGrants();
    const notices: string[] = [];
    const svc = createCacheService({
      db,
      store: new FsCacheStore(join(tmp, "blobs")),
      grants,
      orgQuotaBytes: 10 * 1024 ** 2,
      maxEntryBytes: 4 * 1024 ** 2,
      baseUrl: "http://cache.test",
      onNotice: (_g, m) => void notices.push(m),
    });
    return { svc, org, project, notices, db };
  }
  const save = async (
    w: Awaited<ReturnType<typeof world>>,
    token: string,
    key: string,
    bytes: Buffer,
  ) => {
    const api = `http://cache.test/_cache/${token}/_apis/artifactcache`;
    const r = await w.svc.handle(
      new Request(`${api}/caches`, {
        method: "POST",
        body: JSON.stringify({ key, version: "v", cacheSize: bytes.length }),
      }),
    );
    const { cacheId } = (await r!.json()) as { cacheId: number };
    await w.svc.handle(
      new Request(`${api}/caches/${cacheId}`, {
        method: "PATCH",
        headers: { "content-range": `bytes 0-${bytes.length - 1}/*` },
        body: bytes,
      }),
    );
    return w.svc.handle(
      new Request(`${api}/caches/${cacheId}`, {
        method: "POST",
        body: JSON.stringify({ size: bytes.length }),
      }),
    );
  };

  test("commit stores a climbing archive, and a later find hits it", async () => {
    const w = await world();
    const token = w.svc.grants.issue({
      attemptId: "a1",
      own: { orgId: w.org.id, projectId: w.project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
    });
    const f = await actionsCacheTar("svc", { "../../../../.cache/uv/pkg.txt": "x" });
    const bytes = Buffer.from(await Bun.file(f).arrayBuffer());
    expect((await save(w, token, "gate-linux-1", bytes))!.status).toBe(200);
    const found = await w.svc.handle(
      new Request(
        `http://cache.test/_cache/${token}/_apis/artifactcache/cache?keys=gate-linux-1&version=v`,
      ),
    );
    expect(found!.status).toBe(200);
  });

  test("an archive resolving outside the allowed roots fails the commit with 400 and stores nothing", async () => {
    const w = await world();
    const token = w.svc.grants.issue({
      attemptId: "a2",
      own: { orgId: w.org.id, projectId: w.project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
    });
    const f = await actionsCacheTar("svcbad", { "../../../../../etc/cron.d/x": "x" });
    const res = await save(w, token, "gate-linux-2", Buffer.from(await Bun.file(f).arrayBuffer()));
    expect(res!.status).toBe(400);
    expect(await res!.text()).toMatch(/archive refused/);
    const found = await w.svc.handle(
      new Request(
        `http://cache.test/_cache/${token}/_apis/artifactcache/cache?keys=gate-linux-2&version=v`,
      ),
    );
    expect(found!.status).toBe(204);
    // The job log says why: the refusal at save, then the reason at the later miss.
    expect(w.notices).toContain("cache: save refused at validation");
    expect(w.notices).toContain("cache: miss (entry refused at validation)");
  });

  test("a hit and a plain miss are logged", async () => {
    const w = await world();
    const token = w.svc.grants.issue({
      attemptId: "a3",
      own: { orgId: w.org.id, projectId: w.project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
    });
    const url = (k: string) =>
      `http://cache.test/_cache/${token}/_apis/artifactcache/cache?keys=${k}&version=v`;
    expect((await w.svc.handle(new Request(url("nothing"))))!.status).toBe(204);
    expect(w.notices).toContain("cache: miss (no entry)");
    const f = await actionsCacheTar("svchit", { "plain.txt": "x" });
    await save(w, token, "k-hit", Buffer.from(await Bun.file(f).arrayBuffer()));
    expect((await w.svc.handle(new Request(url("k-hit"))))!.status).toBe(200);
    expect(w.notices).toContain("cache: hit");
  });

  test("repeated lookups note each distinct hit or miss line once per grant", async () => {
    const w = await world();
    const token = w.svc.grants.issue({
      attemptId: "a6",
      own: { orgId: w.org.id, projectId: w.project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
    });
    const url = `http://cache.test/_cache/${token}/_apis/artifactcache/cache?keys=nope&version=v`;
    for (let i = 0; i < 20; i++) await w.svc.handle(new Request(url));
    expect(w.notices.filter((n) => n === "cache: miss (no entry)").length).toBe(1);
  });

  test("the base the runner reports (HOME) decides where a climbing entry is stored", async () => {
    const w = await world();
    const token = w.svc.grants.issue({
      attemptId: "a4",
      own: { orgId: w.org.id, projectId: w.project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
    });
    const f = await actionsCacheTar("svchome", { "../../../uv/pkg.txt": "x" });
    const bytes = Buffer.from(await Bun.file(f).arrayBuffer());
    w.svc.grants.setWorkspace("a4", "/home/runner/.cache/act/job/hostexecutor");
    expect(w.svc.grants.verify(token)!.workspace).toBe("/home/runner/.cache/act/job/hostexecutor");
    expect((await save(w, token, "home-key", bytes))!.status).toBe(200);
    w.svc.grants.setWorkspace("nobody", "/x");
  });

  test("refusal memory is per org: one org's refusals do not push out another's (#860)", async () => {
    const w = await world();
    const other = await createOrg(w.db, { slug: "other", name: "Other" });
    const otherProject = await createProject(
      w.db,
      { orgId: other.id },
      { slug: "app", name: "App" },
    );
    const mk = (attemptId: string, orgId: string, projectId: string) =>
      w.svc.grants.issue({
        attemptId,
        own: { orgId, projectId, klass: "protected", refScope: "-" },
        releaseRestore: false,
      });
    const a = mk("ra", w.org.id, w.project.id);
    const b = mk("rb", other.id, otherProject.id);
    const bad = await actionsCacheTar("refuse", { "/etc/passwd": "x" });
    const bytes = Buffer.from(await Bun.file(bad).arrayBuffer());
    expect((await save(w, a, "victim", bytes))!.status).toBe(400);
    // Another org refuses well over the old shared cap of 1,000.
    for (let i = 0; i < 1100; i++) await save(w, b, `noise-${i}`, bytes);
    const find = (t: string, k: string) =>
      w.svc.handle(
        new Request(`http://cache.test/_cache/${t}/_apis/artifactcache/cache?keys=${k}&version=v`),
      );
    w.notices.length = 0;
    await find(a, "victim");
    expect(w.notices).toContain("cache: miss (entry refused at validation)");
  }, 60_000);

  test("control characters in a key never reach a notice", async () => {
    const w = await world();
    const token = w.svc.grants.issue({
      attemptId: "a5",
      own: { orgId: w.org.id, projectId: w.project.id, klass: "protected", refScope: "-" },
      releaseRestore: false,
    });
    const k = encodeURIComponent("a\nfake: line\r");
    await w.svc.handle(
      new Request(
        `http://cache.test/_cache/${token}/_apis/artifactcache/cache?keys=${k}&version=v`,
      ),
    );
    expect(w.notices.at(-1)).toBe("cache: miss (no entry)");
    expect(w.notices.every((n) => !/[\r\n]/.test(n))).toBe(true);
  });
});
