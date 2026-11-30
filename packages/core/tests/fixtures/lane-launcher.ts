// Runs twice: as the launcher (no TURNTABLE_LANE_LAUNCHED), which holds a release variable and
// starts itself as the server; and as that server, which prints what its boot environment block
// (/proc/self/environ, which `delete process.env.X` never clears) holds.
import { readFileSync } from "node:fs";
import { takeReleaseEnv } from "../../src/roles";
import { LANE_LAUNCHED_ENV, superviseServer } from "../../src/release/launcher";

if (process.env[LANE_LAUNCHED_ENV]) {
  const environ = readFileSync("/proc/self/environ", "utf8");
  const names = environ.split("\0").map((e) => e.split("=")[0]!);
  console.log(
    JSON.stringify({
      server: {
        releaseNames: names.filter((n) => n.startsWith("TURNTABLE_RELEASE_")),
        leaksValue: environ.includes(process.argv[2]!),
        launched: JSON.parse(process.env[LANE_LAUNCHED_ENV]!),
      },
    }),
  );
  process.send?.("go");
  await new Promise((r) => setTimeout(r, 300));
  process.exit(0);
} else {
  takeReleaseEnv(process.env); // what prepareSupervisedLane does first
  let gate = false;
  const supervisor = {
    openGate: () => {
      gate = true;
    },
    stop: async () => {
      console.log(JSON.stringify({ launcher: { gate } }));
    },
  };
  await superviseServer({
    supervisor: supervisor as never,
    launched: { socket: "/tmp/x.sock", probeKey: "p", configKey: "c" },
    env: process.env,
    argv: [process.argv[2]!],
    onLost: () => {},
  });
}
