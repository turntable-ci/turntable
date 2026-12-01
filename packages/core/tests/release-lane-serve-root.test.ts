// The real `serve` as root on a fresh volume (#770): the lane can write the database from the first
// byte, and the server ends with its launcher. Root only, SQLite only; skipped elsewhere.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIALECT } from "../src/db/dialect";
import { realInputs } from "../src/doctor/real";
import { LANE_LAUNCHED_ENV, readLaunched } from "../src/release/launcher";
import { resolveData } from "../src/release/lane-layout";

const isRoot = process.getuid?.() === 0;
const MAIN = 61001;
const LANE = 61002;
const GID = 61003;
const hasSetpriv = Bun.which("setpriv") !== null;
const rand = (n: number): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("hex");

const tmp = mkdtempSync(join(tmpdir(), "tt-serve-root-"));
chmodSync(tmp, 0o755); // the dropped uids must traverse it
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function children(pid: number): number[] {
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (ppid === pid) out.push(Number(d));
    } catch {}
  }
  return out;
}
const uidOf = (pid: number): number =>
  Number(/Uid:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!isRoot || DIALECT !== "sqlite" || !hasSetpriv)("real serve as root", () => {
  test("fresh volume: the lane uid writes the database at once; SIGKILL of the launcher ends the server", async () => {
    const vol = join(tmp, "vol");
    Bun.spawnSync(["mkdir", "-p", vol]);
    const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = probe.port;
    void probe.stop(true);
    let text = "";
    const p = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../src/main.ts"),
        "serve",
        "--roles",
        "web",
        "--port",
        String(port),
        "--data-dir",
        vol,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin",
          HOME: tmp,
          TURNTABLE_LANE_SUPERVISED: "1",
          TURNTABLE_DROP_PRIVILEGES: `${MAIN}:${GID}`,
          TURNTABLE_LANE_UID: String(LANE),
          TURNTABLE_MASTER_KEY: rand(32),
          TURNTABLE_RELEASE_MASTER_KEY: rand(32),
          TURNTABLE_RELEASE_GITHUB_TOKEN: rand(16),
          TURNTABLE_RELEASE_BUILDER_ID: "http://localhost",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const pump = async (r: ReadableStream<Uint8Array>) => {
      for await (const c of r) text += new TextDecoder().decode(c);
    };
    void pump(p.stdout);
    void pump(p.stderr);
    try {
      const deadline = Date.now() + 60_000;
      while (!text.includes("release lane started") || !text.includes("listening on http")) {
        if (Date.now() > deadline || p.exitCode !== null) throw new Error(`no boot: ${text}`);
        await Bun.sleep(200);
      }
      const db = join(vol, "main", "db", "turntable.db");
      expect(statSync(db).mode & 0o777).toBe(0o660);
      // The lane's uid writes it now, with no restart in between.
      const w = Bun.spawnSync(
        [
          "setpriv",
          `--reuid=${LANE}`,
          `--regid=${GID}`,
          "--clear-groups",
          process.execPath,
          "-e",
          `const {Database}=require("bun:sqlite");const d=new Database(process.argv[1]);d.exec("PRAGMA busy_timeout=5000");d.exec("CREATE TABLE IF NOT EXISTS lane_probe(x)");d.exec("INSERT INTO lane_probe VALUES (1)");`,
          db,
        ],
        { stderr: "pipe" },
      );
      expect(w.stderr.toString()).toBe("");
      expect(w.exitCode).toBe(0);
      // The server is the launcher's child under the main uid.
      const server = children(p.pid).find((c) => uidOf(c) === MAIN);

      expect(server).toBeDefined();
      process.kill(p.pid, "SIGKILL");
      const end = Date.now() + 10_000;
      while (alive(server!) && Date.now() < end) await Bun.sleep(200);
      expect(alive(server!)).toBe(false);
    } finally {
      for (const c of children(p.pid))
        try {
          process.kill(c, "SIGKILL");
        } catch {}
      p.kill("SIGKILL");
      await p.exited;
      // anything left (the lane) after the launcher is gone
      Bun.spawnSync(["pkill", "-9", "-f", vol]);
    }
  }, 120_000);
});

describe("launcher and doctor details", () => {
  test("readLaunched takes the variable: in-process code never sees the lane's keys", () => {
    const env: Record<string, string | undefined> = {
      [LANE_LAUNCHED_ENV]: JSON.stringify({ socket: "/s", probeKey: "p", configKey: "c" }),
    };
    expect(readLaunched(env)?.socket).toBe("/s");
    expect(env[LANE_LAUNCHED_ENV]).toBeUndefined();
  });

  test("doctor reads the audit state of the laid-out volume, not the volume root", () => {
    const vol = mkdtempSync(join(tmp, "doc-"));
    Bun.spawnSync(["mkdir", "-p", join(vol, "main", "db")]);
    const { inputs, close } = realInputs({
      dataDir: vol,
      env: { TURNTABLE_MASTER_KEY: rand(32) },
      hosted: false,
    } as never);
    close();
    expect(inputs.auditStateDir).toBe(join(resolveData(vol).dataDir, "audit-state"));
  });
});
