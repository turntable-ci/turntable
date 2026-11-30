// The volume layout of the isolated release lane (option D, docs/design/release-lane-hosted.mdx).
// One volume, two uids:
//
//   <root>/            root:root 0755   neither uid can rename the other's directory
//     main/            main:shared 0710   master.key, audit state and backups/ stay 0600/0700
//       db/            main:shared 2770   turntable.db, -wal, -shm (the lane writes them)
//       artifacts/     main:shared 2750   run dirs 2750, blobs 0640 (the lane reads them)
//     lane/            lane:shared 0700   keys and attestations; main has no access
//     run/             lane:shared 2750   the channel socket (0660); main connects, the lane listens
//
// `provisionLaneLayout` runs once at boot as root, before any uid drop, and refuses to start when
// the volume does not fit. `verifyLaneLayout` is the read-only half (the same checks, no changes).
// Without root (a dev or local run) none of this applies: `laneIsolationFor` says why.
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Db, openDatabase } from "../db";
import { BACKUPS_DIR } from "../db/backup-names";
import { DIALECT } from "../db/dialect";
import {
  chownData,
  expectedFor,
  parseDropSpec,
  RootRefused,
  type FchmodFn,
  type FchownFn,
} from "../privileges";

type Env = Record<string, string | undefined>;

/** The lane's own uid. Needs `TURNTABLE_DROP_PRIVILEGES` (the main uid and the shared group) and root. */
export const LANE_UID_ENV = "TURNTABLE_LANE_UID";

export interface LaneIsolation {
  mainUid: number;
  laneUid: number;
  /** The shared group: the primary group of both processes. */
  gid: number;
}

export interface LaneLayout {
  root: string;
  main: string;
  db: string;
  artifacts: string;
  lane: string;
  run: string;
  socket: string;
}

export function layoutPaths(root: string): LaneLayout {
  const r = resolve(root);
  const main = join(r, "main");
  return {
    root: r,
    main,
    db: join(main, "db"),
    artifacts: join(main, "artifacts"),
    lane: join(r, "lane"),
    run: join(r, "run"),
    socket: join(r, "run", "channel.sock"),
  };
}

export type IsolationStatus =
  { on: true; isolation: LaneIsolation } | { on: false; reason: string };

/**
 * Whether the lane runs under its own uid. On only as root with a drop spec and `TURNTABLE_LANE_UID`.
 * Anything else is the documented downgrade (one uid; the child can be read by the parent's uid),
 * with the reason. A lane uid without root or without the drop spec is a configuration error only
 * where it can never work (the same uid as the main one, or no main uid to compare).
 */
export function laneIsolationFor(env: Env, uid: number | undefined): IsolationStatus {
  const raw = env[LANE_UID_ENV]?.trim();
  if (uid !== 0) {
    // An operator who asked for isolation must not get one uid silently: fail closed.
    if (raw) {
      throw new Error(
        `${LANE_UID_ENV} is set, but this process does not start as root, so the lane cannot run under its own uid. Start as root (on a container image, remove the fixed user) or unset ${LANE_UID_ENV} for the one-uid downgrade`,
      );
    }
    return { on: false, reason: "this process does not start as root" };
  }
  if (!raw) return { on: false, reason: `${LANE_UID_ENV} is not set` };
  if (!/^\d{1,10}$/.test(raw) || Number(raw) === 0) {
    throw new Error(`${LANE_UID_ENV} must be a whole number above 0, for example 65531`);
  }
  const spec = env.TURNTABLE_DROP_PRIVILEGES?.trim();
  if (!spec) throw new Error(`${LANE_UID_ENV} needs TURNTABLE_DROP_PRIVILEGES=<uid>:<gid>`);
  const { uid: mainUid, gid } = parseDropSpec(spec);
  const laneUid = Number(raw);
  if (laneUid === mainUid) {
    throw new Error(`${LANE_UID_ENV} must differ from the uid in TURNTABLE_DROP_PRIVILEGES`);
  }
  return { on: true, isolation: { mainUid, laneUid, gid } };
}

/**
 * The main data directory and database path for `--data-dir <dir>`. On a volume with the lane
 * layout (`<dir>/main/db` exists) that is `<dir>/main`; otherwise `<dir>` itself. The database sits
 * in `db/` when that directory exists, else beside the other files (the layout before the lane).
 */
export function resolveData(dir: string): { dataDir: string; dbPath: string } {
  const root = resolve(dir);
  const isDir = (p: string): boolean => {
    try {
      return lstatSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const dataDir = isDir(join(root, "main", "db")) ? join(root, "main") : root;
  return {
    dataDir,
    dbPath: join(isDir(join(dataDir, "db")) ? join(dataDir, "db") : dataDir, "turntable.db"),
  };
}

const DB_FILE = /^(turntable|longshore)\.db(-wal|-shm|-journal)?$/; // rename-keep
const SKIP = new Set(["lost+found"]);

function mode(st: { mode: number }): number {
  return st.mode & 0o7777;
}
const octal = (n: number): string => n.toString(8).padStart(4, "0");

/**
 * Every way the volume differs from the layout, as readable lines; empty when it is right.
 * Read-only, and cheap enough to run on every boot and in `doctor`.
 */
export function verifyLaneLayout(root: string, iso: LaneIsolation, env: Env = {}): string[] {
  const L = layoutPaths(root);
  const bad: string[] = [];
  const check = (
    path: string,
    label: string,
    want: { uid: number; gid?: number; mode: number },
    optional = false,
  ): boolean => {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      if (!optional) bad.push(`${label} (${path}) is missing`);
      return false;
    }
    if (!st.isDirectory()) {
      bad.push(`${label} (${path}) is not a directory`);
      return false;
    }
    if (st.uid !== want.uid) bad.push(`${label} is owned by uid ${st.uid}, want ${want.uid}`);
    if (want.gid !== undefined && st.gid !== want.gid) {
      bad.push(`${label} has group ${st.gid}, want ${want.gid}`);
    }
    if (mode(st) !== want.mode) {
      bad.push(`${label} has mode ${octal(mode(st))}, want ${octal(want.mode)}`);
    }
    return true;
  };
  if (iso.laneUid === iso.mainUid) bad.push("the lane and main uids are the same");
  check(L.root, "the volume root", { uid: 0, mode: 0o755 });
  const hasMain = check(L.main, "the main data directory", {
    uid: iso.mainUid,
    gid: iso.gid,
    mode: 0o710,
  });
  check(L.lane, "the lane directory", { uid: iso.laneUid, gid: iso.gid, mode: 0o700 });
  check(L.run, "the socket directory", { uid: iso.laneUid, gid: iso.gid, mode: 0o2750 });
  if (hasMain) {
    check(L.db, "the database directory", { uid: iso.mainUid, gid: iso.gid, mode: 0o2770 });
    check(L.artifacts, "the artifacts directory", {
      uid: iso.mainUid,
      gid: iso.gid,
      mode: 0o2750,
    });
    // What must stay private to the main uid: no group or other bit at all.
    const expected = expectedFor(L.main, env);
    const privateNames = [...expected.files, ...expected.stateDirs, BACKUPS_DIR];
    for (const name of privateNames) {
      try {
        const st = lstatSync(join(L.main, name));
        if (st.uid !== iso.mainUid)
          bad.push(`${name} is owned by uid ${st.uid}, want ${iso.mainUid}`);
        if ((mode(st) & 0o077) !== 0) {
          bad.push(`${name} has mode ${octal(mode(st))}: it must be private to the main uid`);
        }
      } catch {
        // not there yet
      }
    }
    try {
      for (const name of readdirSync(L.db)) {
        const st = lstatSync(join(L.db, name));
        if (!DB_FILE.test(name) || !st.isFile()) bad.push(`unexpected entry db/${name}`);
        else if (st.gid !== iso.gid || (mode(st) & 0o660) !== 0o660) {
          bad.push(`db/${name} must be group ${iso.gid} and group-writable`);
        }
      }
    } catch {
      // reported above
    }
  }
  return bad;
}

export interface ProvisionOps {
  fchown?: FchownFn;
  fchmod?: FchmodFn;
}

/** Opens a directory without following a link, checks it through the descriptor, runs `fn`. */
function withDir(path: string, fn: (fd: number, st: ReturnType<typeof fstatSync>) => void): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  } catch (e) {
    throw new RootRefused(
      `${path} is not a plain directory (${(e as NodeJS.ErrnoException).code ?? "error"}); refusing to start`,
    );
  }
  try {
    fn(fd, fstatSync(fd));
  } finally {
    closeSync(fd);
  }
}

/**
 * The first boot moves master.key and its audit state into `main/`. A key variable that still
 * points into the volume root would then miss them, on every boot after, with the files already
 * moved. Refused before anything moves, so the operator fixes the variable and starts again.
 */
function refuseKeyPathsInRoot(L: LaneLayout, env: Env): void {
  for (const name of [
    "TURNTABLE_MASTER_KEY_FILE",
    "TURNTABLE_MASTER_KEY_PREVIOUS_FILE",
    "TURNTABLE_MASTER_KEY_RETIRE_FILE",
  ]) {
    const v = env[name]?.trim();
    if (v && dirname(resolve(v)) === L.root) {
      throw new RootRefused(
        `${name}=${v} is in the volume root, but the lane layout keeps it in ${L.main}: set it to ${join(L.main, basename(v))} and start again (nothing was moved); refusing to start`,
      );
    }
  }
}

/**
 * Creates and checks the layout. Runs as root, before the drop, before anything is opened. Throws
 * `RootRefused` when the volume cannot be made to fit: a volume root that someone else owns beside
 * an existing layout, a link where a directory belongs, or anything unexpected in the data
 * directory. A volume from before the lane (files directly in the root) is moved into `main/`.
 */
export function provisionLaneLayout(
  root: string,
  iso: LaneIsolation,
  env: Env = {},
  ops: ProvisionOps = {},
): LaneLayout {
  const L = layoutPaths(root);
  const fchown = ops.fchown ?? fchownSync;
  const fchmod = ops.fchmod ?? fchmodSync;
  refuseKeyPathsInRoot(L, env);
  mkdirSync(L.root, { recursive: true, mode: 0o755 });
  withDir(L.root, (fd, st) => {
    const layoutExists = existsSync(L.main) || existsSync(L.lane);
    if (st.uid !== 0 && layoutExists) {
      throw new RootRefused(
        `the volume root ${L.root} is owned by uid ${st.uid}: it must be owned by root so neither the main nor the lane uid can rename the other's directory; refusing to start`,
      );
    }
    // A volume from before the lane layout: its files sit in the root. They move to `main/db` and
    // `main/`; the root then goes to root (the old drop had chowned it to the service user).
    if (!existsSync(L.main)) {
      mkdirSync(L.main, { mode: 0o710 });
      mkdirSync(L.db, { mode: 0o2770 });
      for (const name of readdirSync(L.root)) {
        if (SKIP.has(name) || name === "main" || name === "lane" || name === "run") continue;
        const dest = DB_FILE.test(name) ? join(L.db, name) : join(L.main, name);
        if (existsSync(dest)) {
          throw new RootRefused(
            `${dest} exists: cannot move ${name} into the layout; refusing to start`,
          );
        }
        renameSync(join(L.root, name), dest);
      }
    }
    fchown(fd, 0, 0);
    fchmod(fd, 0o755);
  });
  // The main data directory: chowned and moded entry by entry, never walked blindly.
  for (const d of [L.main, L.db, L.artifacts]) mkdirSync(d, { recursive: true, mode: 0o700 });
  chownData(L.main, iso.mainUid, iso.gid, env, fchown, { shared: true, fchmod });
  for (const [dir, m] of [
    [L.lane, 0o700],
    [L.run, 0o2750],
  ] as const) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    withDir(dir, (fd) => {
      fchown(fd, iso.laneUid, iso.gid);
      fchmod(fd, m);
    });
  }
  const problems = verifyLaneLayout(root, iso, env);
  if (problems.length > 0) {
    throw new RootRefused(
      `the volume layout is wrong; refusing to start:\n  - ${problems.join("\n  - ")}`,
    );
  }
  return L;
}

/**
 * Runs `fn` with a umask that leaves the group's bits (the shared group), for the database the
 * lane also writes: its files and their -wal/-shm start group-writable, not after the next boot.
 */
export function withLaneUmask<T>(fn: () => T): T {
  const prior = process.umask(0o007);
  try {
    return fn();
  } finally {
    process.umask(prior);
  }
}

/**
 * Opens the database the lane also writes. A umask only clears bits and SQLite creates the file
 * 0644, so the file is created 0660 first and -wal/-shm copy that mode: the lane can write from
 * the first byte on a fresh volume, not after the next boot's chown.
 */
export function openLaneDatabase(dbPath: string): Db {
  return withLaneUmask(() => {
    if (DIALECT === "sqlite") {
      closeSync(openSync(dbPath, "a", 0o660));
      chmodSync(dbPath, 0o660);
    }
    return openDatabase(dbPath);
  });
}

/** An isolated lane's wait: `go` from the parent on standard input, or it ends. */
export async function waitForParentGo(): Promise<void> {
  let seen = "";
  for await (const chunk of Bun.stdin.stream()) {
    seen += new TextDecoder().decode(chunk);
    if (seen.includes("go\n")) return;
  }
  throw new Error("the parent ended before it was ready for the release lane");
}
