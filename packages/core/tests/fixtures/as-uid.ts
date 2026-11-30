// Becomes <uid>:<gid> (no other groups) and reports what that user can do on a lane volume:
// bun as-uid.ts <uid> <gid> <volume root>. Static imports only: this uid cannot read the repository.
import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const [uid, gid, root] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]!];
process.setgroups!([gid]);
process.setgid!(gid);
process.setuid!(uid);

const tries: Record<string, () => unknown> = {
  listLane: () => readdirSync(join(root, "lane")),
  readLaneFile: () => readFileSync(join(root, "lane", "secret")),
  readMasterKey: () => readFileSync(join(root, "main", "master.key")),
  listBackups: () => readdirSync(join(root, "main", "backups")),
  readAuditState: () => readdirSync(join(root, "main", "audit-state")),
  unlinkMasterKey: () => unlinkSync(join(root, "main", "master.key")),
  renameLane: () => renameSync(join(root, "lane"), join(root, "lane2")),
  renameMain: () => renameSync(join(root, "main"), join(root, "main2")),
  readArtifact: () => readFileSync(join(root, "main", "artifacts", "run1", "out.bin")),
  writeArtifact: () => writeFileSync(join(root, "main", "artifacts", "run1", "out.bin"), "x"),
  listArtifacts: () => readdirSync(join(root, "main", "artifacts", "run1")),
  writeDbWal: () => closeSync(openSync(join(root, "main", "db", "turntable.db-wal"), "a")),
  readDb: () => readFileSync(join(root, "main", "db", "turntable.db")),
  writeDb: () => writeFileSync(join(root, "main", "db", "turntable.db"), "y", { flag: "r+" }),
  createInMain: () => writeFileSync(join(root, "main", "planted"), "x"),
  createInRun: () => closeSync(openSync(join(root, "run", "made-by-me"), "w")),
  statSocket: () => readdirSync(join(root, "run")),
};
const out: Record<string, string> = {};
for (const [name, fn] of Object.entries(tries)) {
  try {
    fn();
    out[name] = "ok";
  } catch (e) {
    out[name] = (e as NodeJS.ErrnoException).code ?? "error";
  }
}
// The channel socket: connect only (main must reach the lane's socket in run/).
out.connectSocket = await new Promise<string>((resolve) => {
  const s = connect(join(root, "run", "channel.sock"));
  s.on("connect", () => {
    s.destroy();
    resolve("ok");
  });
  s.on("error", (e) => resolve((e as NodeJS.ErrnoException).code ?? "error"));
});
console.log(JSON.stringify(out));
