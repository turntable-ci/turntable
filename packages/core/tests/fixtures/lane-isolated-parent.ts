// The parent's boot of the isolated lane, in the order main.ts runs it: layout as root, release
// variables taken, child started (it drops itself), then the parent drops, then the gate opens.
// Prints what the parent is afterwards. Static imports only (see lane-isolated-child.ts).
import { join } from "node:path";
import { enforceRootPolicy } from "../../src/privileges";
import { laneIsolationFor, provisionLaneLayout } from "../../src/release/lane-layout";
import { LaneSupervisor, prepareSupervisedLane } from "../../src/release/supervisor";

const root = process.argv[2]!;
const childScript = join(import.meta.dir, "lane-isolated-child.ts");
const st = laneIsolationFor(process.env, process.getuid!());
if (!st.on) throw new Error(st.reason);
const layout = provisionLaneLayout(root, st.isolation, process.env);
const prepared = prepareSupervisedLane({
  env: process.env,
  isolated: {
    socket: layout.socket,
    drop: `${st.isolation.laneUid}:${st.isolation.gid}`,
    laneDir: layout.lane,
    artifactDir: layout.artifacts,
  },
});
const sup = new LaneSupervisor({
  prepared,
  gated: true,
  command: [process.execPath, childScript],
  args: ["serve", "--roles", "release", "--data-dir", root],
  probe: async () => false,
  onLaneLost: () => {},
  log: () => {},
});
sup.start();
enforceRootPolicy(layout.main, process.env, undefined, { chown: false });
const setuidZero = (() => {
  try {
    process.setuid!(0);
    return true;
  } catch {
    return false;
  }
})();
const parent = {
  uid: process.getuid!(),
  gid: process.getgid!(),
  groups: process.getgroups!(),
  canRegainRoot: setuidZero,
  releaseVars: Object.keys(process.env).filter(
    (k) => k.startsWith("TURNTABLE_RELEASE_") || k.startsWith("LONGSHORE_RELEASE_"),
  ),
};
sup.openGate();
// The lane directory is not ours: the test (root) reads what the child wrote.
await new Promise((r) => setTimeout(r, 1500));
console.log(JSON.stringify({ parent }));
await sup.stop();
