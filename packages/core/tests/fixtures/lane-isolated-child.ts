// The lane child of the isolated-boot test: starts as root, drops to the uid it is given, waits for
// the parent's `go`, and writes what it is into its own directory. Static imports only: after the
// drop this uid cannot read the repository.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { enforceRootPolicy } from "../../src/privileges";
import { waitForParentGo } from "../../src/release/lane-layout";

const dataDir = process.argv[process.argv.indexOf("--data-dir") + 1]!;
const laneDir = process.env.TURNTABLE_RELEASE_DATA_DIR!;
const before = process.getuid!();
enforceRootPolicy(dataDir, process.env, undefined, { chown: false });
const dropped = {
  before,
  uid: process.getuid!(),
  gid: process.getgid!(),
  groups: process.getgroups!(),
};
writeFileSync(join(laneDir, "child-dropped.json"), JSON.stringify(dropped));
await waitForParentGo();
writeFileSync(
  join(laneDir, "child-go.json"),
  JSON.stringify({
    ...dropped,
    releaseVars: Object.keys(process.env).filter((k) => k.startsWith("TURNTABLE_RELEASE_")).length,
    dropSpec: process.env.TURNTABLE_DROP_PRIVILEGES ?? null,
  }),
);
