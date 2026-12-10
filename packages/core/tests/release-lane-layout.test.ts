import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIALECT } from "../src/db/dialect";
import { openDatabase } from "../src/db";
import { dbCommand } from "../src/db/cli";
import { FsArtifactStore } from "../src/artifacts/store";
import {
  laneIsolationFor,
  layoutPaths,
  provisionLaneLayout,
  resolveData,
  verifyLaneLayout,
  type LaneIsolation,
  withLaneUmask,
} from "../src/release/lane-layout";
import { prepareSupervisedLane } from "../src/release/supervisor";
import { RootRefused, SERVER_DATA_ENTRIES } from "../src/privileges";
import { backupFileName } from "../src/db/backup-names";
import { checkLaneIsolation } from "../src/doctor/checks";
import type { DoctorInputs } from "../src/doctor/types";

const isRoot = process.getuid?.() === 0;
const MAIN = 61001;
const LANE = 61002;
const GID = 61003;
const iso: LaneIsolation = { mainUid: MAIN, laneUid: LANE, gid: GID };
const mode = (p: string): string => (statSync(p).mode & 0o7777).toString(8);

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tt-lane-layout-"));
  chmodSync(tmp, 0o755);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("laneIsolationFor", () => {
  const env = { TURNTABLE_DROP_PRIVILEGES: `${MAIN}:${GID}`, TURNTABLE_LANE_UID: String(LANE) };
  test("on only as root with a drop spec and a lane uid", () => {
    expect(laneIsolationFor(env, 0)).toEqual({ on: true, isolation: iso });
  });
  test("the downgrade names its reason: no root, or no lane uid", () => {
    const a = laneIsolationFor({ TURNTABLE_DROP_PRIVILEGES: env.TURNTABLE_DROP_PRIVILEGES }, 1000);
    expect(a.on).toBe(false);
    expect(a.on === false && a.reason).toMatch(/does not start as root/);
    const b = laneIsolationFor({ TURNTABLE_DROP_PRIVILEGES: env.TURNTABLE_DROP_PRIVILEGES }, 0);
    expect(b.on === false && b.reason).toMatch(/TURNTABLE_LANE_UID is not set/);
  });
  test("an explicit lane uid without root refuses to start (fail closed), as on a fixed-user image", () => {
    expect(() => laneIsolationFor(env, 65532)).toThrow(/does not start as root/);
  });
  test("a lane uid equal to the main uid, or without a drop spec, is refused", () => {
    expect(() => laneIsolationFor({ ...env, TURNTABLE_LANE_UID: String(MAIN) }, 0)).toThrow(
      /must differ/,
    );
    expect(() => laneIsolationFor({ TURNTABLE_LANE_UID: String(LANE) }, 0)).toThrow(
      /TURNTABLE_DROP_PRIVILEGES/,
    );
    expect(() => laneIsolationFor({ ...env, TURNTABLE_LANE_UID: "0" }, 0)).toThrow();
  });
});

describe("resolveData", () => {
  test("a volume without the layout is its own data directory", () => {
    expect(resolveData(tmp)).toEqual({ dataDir: tmp, dbPath: join(tmp, "turntable.db") });
  });
  test("a volume with the layout resolves to main/db", () => {
    mkdirSync(join(tmp, "main", "db"), { recursive: true });
    expect(resolveData(tmp)).toEqual({
      dataDir: join(tmp, "main"),
      dbPath: join(tmp, "main", "db", "turntable.db"),
    });
  });
});

describe("prepareSupervisedLane on the isolated layout", () => {
  test("uses the layout's socket, its own drop spec and directories, and refuses other paths", () => {
    const L = layoutPaths(tmp);
    const env: Record<string, string | undefined> = {
      TURNTABLE_RELEASE_MASTER_KEY_FILE: join(L.lane, "k"),
      TURNTABLE_RELEASE_DATA_DIR: L.lane,
      TURNTABLE_RELEASE_ARTIFACT_DIR: L.artifacts,
      TURNTABLE_RELEASE_GITHUB_TOKEN: "t",
      TURNTABLE_RELEASE_BUILDER_ID: "https://example.test/builder",
      TURNTABLE_DROP_PRIVILEGES: "1:1",
      TURNTABLE_ALLOW_ROOT: "1",
    };
    const isolated = {
      socket: L.socket,
      drop: `${LANE}:${GID}`,
      laneDir: L.lane,
      artifactDir: L.artifacts,
    };
    const p = prepareSupervisedLane({ env: { ...env }, isolated });
    expect(p.socket).toBe(L.socket);
    expect(p.childEnv.TURNTABLE_DROP_PRIVILEGES).toBe(`${LANE}:${GID}`);
    expect(p.childEnv.TURNTABLE_ALLOW_ROOT).toBeUndefined();
    expect(p.childEnv.TURNTABLE_LANE_WAIT_FOR_PARENT).toBe("1");
    expect(existsSync(L.run)).toBe(false); // nothing was created by the parent
    expect(() =>
      prepareSupervisedLane({
        env: { ...env, TURNTABLE_RELEASE_DATA_DIR: join(L.main, "rel") },
        isolated,
      }),
    ).toThrow(/must be/);
  });
});

describe("a key file in the volume root (the hosted path)", () => {
  test("refused before anything moves; the volume is left as it was", () => {
    writeFileSync(join(tmp, "turntable.db"), "db");
    writeFileSync(join(tmp, "master.key"), "key");
    mkdirSync(join(tmp, "master.key.audit-state"));
    for (const name of ["TURNTABLE_MASTER_KEY_FILE", "TURNTABLE_MASTER_KEY_PREVIOUS_FILE"]) {
      expect(() => provisionLaneLayout(tmp, iso, { [name]: join(tmp, "master.key") })).toThrow(
        /set it to .*main\/master\.key/,
      );
    }
    expect(existsSync(join(tmp, "master.key"))).toBe(true);
    expect(existsSync(join(tmp, "master.key.audit-state"))).toBe(true);
    expect(existsSync(join(tmp, "turntable.db"))).toBe(true);
    expect(existsSync(join(tmp, "main"))).toBe(false);
  });
});

describe("the database the lane also writes", () => {
  test("withLaneUmask: a file made inside is group-writable under a 022 umask, and the umask comes back", () => {
    const prior = process.umask(0o022);
    try {
      const f = join(tmp, "made.db");
      withLaneUmask(() => writeFileSync(f, "x"));
      expect(mode(f)).toBe("660");
      expect(process.umask()).toBe(0o022);
    } finally {
      process.umask(prior);
    }
  });
});

describe("CLI commands find the volume layout", () => {
  test.skipIf(DIALECT === "pg")(
    "db backup on a laid-out volume uses main/db and main/backups, not the root",
    async () => {
      mkdirSync(join(tmp, "main", "db"), { recursive: true });
      openDatabase(join(tmp, "main", "db", "turntable.db")).close();
      const log = console.log;
      console.log = () => {};
      try {
        expect(await dbCommand(["backup", "--data-dir", tmp])).toBe(0);
      } finally {
        console.log = log;
      }
      expect(existsSync(join(tmp, "main", "backups"))).toBe(true);
      expect(existsSync(join(tmp, "backups"))).toBe(false);
      expect(existsSync(join(tmp, "turntable.db"))).toBe(false);
    },
  );
});

describe("the launcher keeps the release variables; the server never held them", () => {
  test("the server's boot environment block has no release variable, and it opens the gate", async () => {
    const secret = `v${crypto.randomUUID()}`;
    const p = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures/lane-launcher.ts"), secret],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin",
          TURNTABLE_RELEASE_GITHUB_TOKEN: secret,
          TURNTABLE_RELEASE_MASTER_KEY: secret,
        },
      },
    );
    const [out, err] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    expect(await p.exited).toBe(0);
    const lines = out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const server = lines.find((l) => l.server)?.server;
    if (!server) throw new Error(`no server output: ${out} ${err}`);
    expect(server.releaseNames).toEqual([]);
    expect(server.leaksValue).toBe(false);
    expect(server.launched.socket).toBe("/tmp/x.sock");
    expect(lines.find((l) => l.launcher)?.launcher.gate).toBe(true);
  });
});

describe.skipIf(!isRoot)("the volume layout (needs root: real chown)", () => {
  const keyEnv = (root: string) => ({
    TURNTABLE_MASTER_KEY_FILE: join(root, "main", "master.key"),
  });

  test("boot creates the layout from the design doc", () => {
    const L = provisionLaneLayout(tmp, iso, {});
    expect(statSync(L.root).uid).toBe(0);
    expect(mode(L.root)).toBe("755");
    expect(statSync(L.main).uid).toBe(MAIN);
    expect(statSync(L.main).gid).toBe(GID);
    expect(mode(L.main)).toBe("710");
    expect(statSync(L.lane).uid).toBe(LANE);
    expect(mode(L.lane)).toBe("700");
    expect(statSync(L.run).uid).toBe(LANE);
    expect(mode(L.run)).toBe("2750");
    expect(mode(L.db)).toBe("2770");
    expect(mode(L.artifacts)).toBe("2750");
    // main and lane are siblings under the root, each its own uid
    expect(L.main.startsWith(`${L.root}/`) && L.lane.startsWith(`${L.root}/`)).toBe(true);
    expect(statSync(L.main).uid).not.toBe(statSync(L.lane).uid);
    expect(verifyLaneLayout(tmp, iso)).toEqual([]);
  });

  test("a volume from before the lane moves into the layout; secrets stay private to the main uid", () => {
    const env = keyEnv(tmp);
    writeFileSync(join(tmp, "turntable.db"), "db");
    writeFileSync(join(tmp, "turntable.db-wal"), "wal");
    writeFileSync(join(tmp, "master.key"), "key", { mode: 0o644 }); // wrong mode on purpose
    mkdirSync(join(tmp, "master.key.audit-state"));
    writeFileSync(join(tmp, "master.key.audit-state", "abc.state"), "s");
    mkdirSync(join(tmp, "backups"));
    mkdirSync(join(tmp, "artifacts", "run1"), { recursive: true });
    writeFileSync(join(tmp, "artifacts", "run1", "out.bin"), "bytes", { mode: 0o600 });
    chownSync(tmp, MAIN, MAIN); // what the drop before the lane left behind
    const L = provisionLaneLayout(tmp, iso, env);
    expect(readFileSync(join(L.db, "turntable.db"), "utf8")).toBe("db");
    expect(existsSync(join(tmp, "turntable.db"))).toBe(false);
    for (const f of [join(L.main, "master.key")]) {
      expect(mode(f)).toBe("600");
      expect(statSync(f).uid).toBe(MAIN);
    }
    expect(mode(join(L.main, "master.key.audit-state"))).toBe("700");
    expect(mode(join(L.main, "master.key.audit-state", "abc.state"))).toBe("600");
    expect(mode(join(L.main, "backups"))).toBe("700");
    expect(mode(join(L.db, "turntable.db"))).toBe("660");
    expect(mode(join(L.db, "turntable.db-wal"))).toBe("660");
    expect(mode(join(L.artifacts, "run1"))).toBe("2750");
    expect(mode(join(L.artifacts, "run1", "out.bin"))).toBe("640");
    expect(verifyLaneLayout(tmp, iso, env)).toEqual([]);
    // a second boot changes nothing
    provisionLaneLayout(tmp, iso, env);
    expect(verifyLaneLayout(tmp, iso, env)).toEqual([]);
  });

  test("a hosted volume with every server-created entry, a populated artifacts/ and backups/ moves and boots", () => {
    const env = keyEnv(tmp);
    writeFileSync(join(tmp, "turntable.db"), "db");
    writeFileSync(join(tmp, "master.key"), "key", { mode: 0o600 });
    mkdirSync(join(tmp, "audit-state"));
    writeFileSync(join(tmp, "audit-state", "abc.state"), "s");
    for (const n of SERVER_DATA_ENTRIES.filter((e) => e !== "db"))
      mkdirSync(join(tmp, n), { recursive: true });
    writeFileSync(join(tmp, "backups", backupFileName(Date.now(), "1.0.0")), "b");
    writeFileSync(join(tmp, "status", "record.json"), "{}");
    writeFileSync(join(tmp, "keys", "a.pem"), "k");
    mkdirSync(join(tmp, "cache", "deep"), { recursive: true });
    writeFileSync(join(tmp, "cache", "deep", "x"), "x");
    writeFileSync(join(tmp, "logs", "l.log"), "l");
    mkdirSync(join(tmp, "artifacts", "run1"), { recursive: true });
    writeFileSync(join(tmp, "artifacts", "run1", "out.bin"), "bytes");
    chownSync(tmp, MAIN, MAIN);
    const L = provisionLaneLayout(tmp, iso, env);
    for (const n of ["tmp", "cache", "status", "log-spool", "logs", "keys", "backups"]) {
      expect(mode(join(L.main, n))).toBe("700");
      expect(statSync(join(L.main, n)).uid).toBe(MAIN);
    }
    expect(mode(join(L.main, "status", "record.json"))).toBe("600");
    expect(mode(join(L.main, "keys", "a.pem"))).toBe("600");
    expect(mode(join(L.artifacts, "run1", "out.bin"))).toBe("640");
    expect(verifyLaneLayout(tmp, iso, env)).toEqual([]);
  });

  test("refuses to start when the layout is wrong", () => {
    provisionLaneLayout(tmp, iso, {});
    // a volume root someone else owns, beside an existing layout
    chownSync(tmp, MAIN, GID);
    expect(() => provisionLaneLayout(tmp, iso, {})).toThrow(RootRefused);
    expect(verifyLaneLayout(tmp, iso).join("\n")).toMatch(/volume root is owned by uid 61001/);
    chownSync(tmp, 0, 0);
    // a lane directory open to others
    chmodSync(join(tmp, "lane"), 0o755);
    expect(verifyLaneLayout(tmp, iso).join("\n")).toMatch(/lane directory has mode 0755/);
    chmodSync(join(tmp, "lane"), 0o700);
    // the same uid for both
    expect(verifyLaneLayout(tmp, { ...iso, laneUid: MAIN }).join("\n")).toMatch(/same/);
    // a master key the group can read
    const env = keyEnv(tmp);
    writeFileSync(join(tmp, "main", "master.key"), "k", { mode: 0o640 });
    chownSync(join(tmp, "main", "master.key"), MAIN, GID);
    expect(verifyLaneLayout(tmp, iso, env).join("\n")).toMatch(/master.key has mode 0640/);
  });

  test("refuses a link where a directory belongs, and an unexpected entry in the data directory", () => {
    mkdirSync(join(tmp, "elsewhere"));
    symlinkSync(join(tmp, "elsewhere"), join(tmp, "lane"));
    expect(() => provisionLaneLayout(tmp, iso, {})).toThrow(RootRefused);
    rmSync(join(tmp, "lane"));
    rmSync(join(tmp, "main"), { recursive: true, force: true });
    writeFileSync(join(tmp, "surprise.txt"), "x");
    expect(() => provisionLaneLayout(tmp, iso, {})).toThrow(/unexpected entry/);
  });

  test("two uids: the lane reads artifacts and writes the database; main never reaches the lane directory", async () => {
    const env = keyEnv(tmp);
    const L = provisionLaneLayout(tmp, iso, env);
    // the artifact store makes the run directory and blob for the shared group
    const store = new FsArtifactStore(L.artifacts, { shared: true });
    const up = "a".repeat(32);
    await store.stageBlob(up, new Response("bytes").body, 1000);
    await store.promote(up, "run1", "out.bin");
    chownSync(L.artifacts, MAIN, GID);
    chownSync(join(L.artifacts, "run1"), MAIN, GID);
    chownSync(join(L.artifacts, "run1", "out.bin"), MAIN, GID);
    expect(mode(join(L.artifacts, "run1"))).toBe("2750");
    expect(mode(join(L.artifacts, "run1", "out.bin"))).toBe("640");
    for (const [path, content, owner, g, m] of [
      [join(L.db, "turntable.db"), "db", MAIN, GID, 0o660],
      [join(L.main, "master.key"), "k", MAIN, GID, 0o600],
      [join(L.lane, "secret"), "s", LANE, GID, 0o600],
    ] as const) {
      writeFileSync(path, content);
      chownSync(path, owner, g);
      chmodSync(path, m);
    }
    mkdirSync(join(L.main, "backups"), { mode: 0o700 });
    chownSync(join(L.main, "backups"), MAIN, GID);
    chmodSync(join(L.main, "backups"), 0o700);
    // the lane's channel socket: made by the lane, group-writable
    const sock = Bun.serve({ unix: L.socket, fetch: () => new Response("ok") });
    chownSync(L.socket, LANE, GID);
    chmodSync(L.socket, 0o660);

    const as = async (uid: number): Promise<Record<string, string>> => {
      const p = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "fixtures/as-uid.ts"),
          String(uid),
          String(GID),
          tmp,
        ],
        { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin" } },
      );
      const [out, err] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      await p.exited;
      if (!out.trim()) throw new Error(`as-uid ${uid} printed nothing: ${err}`);
      return JSON.parse(out.trim().split("\n").pop()!);
    };
    try {
      const lane = await as(LANE);
      expect(lane.listArtifacts).toBe("ok");
      expect(lane.readArtifact).toBe("ok");
      expect(lane.writeArtifact).toBe("EACCES"); // read-only
      expect(lane.readDb).toBe("ok");
      expect(lane.writeDb).toBe("ok");
      expect(lane.writeDbWal).toBe("ok");
      expect(lane.listLane).toBe("ok");
      expect(lane.readLaneFile).toBe("ok");
      expect(lane.readMasterKey).toBe("EACCES");
      expect(lane.listBackups).toBe("EACCES");
      expect(lane.unlinkMasterKey).toBe("EACCES");
      expect(lane.createInMain).toBe("EACCES");
      expect(lane.renameMain).toBe("EACCES");
      expect(lane.createInRun).toBe("ok");

      const main = await as(MAIN);
      expect(main.listLane).toBe("EACCES");
      expect(main.readLaneFile).toBe("EACCES");
      expect(main.renameLane).toBe("EACCES");
      expect(main.createInRun).toBe("EACCES");
      expect(main.connectSocket).toBe("ok");
      expect(main.readMasterKey).toBe("ok");
      expect(main.listBackups).toBe("ok");
      expect(main.writeDb).toBe("ok");
    } finally {
      void sock.stop(true);
    }
  });

  test("the boot order: the child starts under the lane uid, then the parent drops", async () => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin",
      TURNTABLE_DROP_PRIVILEGES: `${MAIN}:${GID}`,
      TURNTABLE_LANE_UID: String(LANE),
      TURNTABLE_RELEASE_MASTER_KEY_FILE: join(tmp, "lane", "release.key"),
      TURNTABLE_RELEASE_GITHUB_TOKEN: "placeholder",
      TURNTABLE_RELEASE_BUILDER_ID: "https://example.test/builder",
      TURNTABLE_RELEASE_DATA_DIR: join(tmp, "lane"),
      TURNTABLE_RELEASE_ARTIFACT_DIR: join(tmp, "main", "artifacts"),
    };
    const p = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures/lane-isolated-parent.ts"), tmp],
      { stdout: "pipe", stderr: "pipe", env },
    );
    const [out, err] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    await p.exited;
    if (!out.trim()) throw new Error(`parent printed nothing: ${err}`);
    const { parent } = JSON.parse(out.trim().split("\n").pop()!);
    expect(parent.uid).toBe(MAIN);
    expect(parent.gid).toBe(GID);
    expect(parent.groups).toEqual([GID]);
    expect(parent.canRegainRoot).toBe(false);
    expect(parent.releaseVars).toEqual([]);
    // the child dropped to the lane uid before the gate, and got its own spec
    const dropped = JSON.parse(readFileSync(join(tmp, "lane", "child-dropped.json"), "utf8"));
    expect(dropped).toMatchObject({ before: 0, uid: LANE, gid: GID, groups: [GID] });
    const go = JSON.parse(readFileSync(join(tmp, "lane", "child-go.json"), "utf8"));
    expect(go.uid).toBe(LANE);
    expect(go.dropSpec).toBe(`${LANE}:${GID}`);
    expect(go.releaseVars).toBeGreaterThan(0); // the child holds them; the parent does not
  });
});

describe("ArtifactStore modes", () => {
  const put = async (dir: string, shared: boolean): Promise<void> => {
    const store = new FsArtifactStore(dir, { shared });
    const up = "b".repeat(32);
    await store.stageBlob(up, new Response("bytes").body, 1000);
    await store.promote(up, "run7", "out.bin");
  };
  test("shared: the run directory is 2750 and the blob 0640 whatever the umask", async () => {
    const old = process.umask(0o077);
    try {
      await put(join(tmp, "a"), true);
    } finally {
      process.umask(old);
    }
    expect(mode(join(tmp, "a", "run7"))).toBe("2750");
    expect(mode(join(tmp, "a", "run7", "out.bin"))).toBe("640");
    expect(mode(join(tmp, "a", ".staging"))).toBe("700"); // uploads in flight stay private
  });
  test("default: private to the owner, as before", async () => {
    await put(join(tmp, "b"), false);
    expect(mode(join(tmp, "b", "run7"))).toBe("700");
    expect(mode(join(tmp, "b", "run7", "out.bin"))).toBe("600");
  });
});

describe("doctor: release_lane_isolation", () => {
  const input = (laneIsolation: DoctorInputs["laneIsolation"]) =>
    ({ laneIsolation }) as unknown as DoctorInputs;
  test("warns when the lane shares the server's uid, says nothing is wrong otherwise", () => {
    expect(checkLaneIsolation(input(undefined)).status).toBe("pass");
    const off = checkLaneIsolation(
      input({ on: false, reason: "this process does not start as root" }),
    );
    expect(off.status).toBe("warn");
    expect(off.summary).toMatch(/same uid/);
    expect(checkLaneIsolation(input({ on: true, problems: [] })).status).toBe("pass");
    expect(checkLaneIsolation(input({ on: true, problems: ["x"] })).status).toBe("fail");
  });
});
