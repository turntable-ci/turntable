// The root launcher of the isolated release lane. The process that starts as root holds every
// release variable in its boot environment block (/proc/<pid>/environ), which `delete
// process.env.X` never clears and which code running as the same uid can read back after
// re-enabling dumping. So the process that becomes the server never sees them: this launcher
// (root, a uid the server cannot touch) keeps them, starts the lane, then starts the server as a
// child with an explicit environment that has none of them, and supervises both.
import { controlPost } from "@turntable/net";
import { channelMac } from "./channel";
import { createChannelClient, createLaneConfigClient } from "./channel-client";
import type { ChannelClient, LaneConfigClient } from "./channel-client";
import { selfCommand } from "./supervisor";
import type { LaneAvailability, LaneState, LaneStatus, LaneSupervisor } from "./supervisor";

/** Set by the launcher for the server it starts: the channel to a lane it did not start. */
export const LANE_LAUNCHED_ENV = "TURNTABLE_LANE_LAUNCHED";

export interface LaunchedLane {
  socket: string;
  probeKey: string;
  configKey: string;
}

/** Ends this process when its parent (the root launcher) is gone, however the launcher died. */
export function exitWithParent(
  onGone: () => void,
  getPpid: () => number = () => process.ppid,
): void {
  const parent = getPpid();
  setInterval(() => {
    if (getPpid() !== parent) onGone();
  }, 1000).unref();
}

export function readLaunched(env: Record<string, string | undefined>): LaunchedLane | undefined {
  const raw = env[LANE_LAUNCHED_ENV];
  // Taken, like the master key: in-process code (providers, plugins) never reads the lane's keys.
  delete env[LANE_LAUNCHED_ENV];
  if (!raw) return undefined;
  const v = JSON.parse(raw) as Partial<LaunchedLane>;
  if (!v.socket || !v.probeKey || !v.configKey)
    throw new Error(`${LANE_LAUNCHED_ENV} is malformed`);
  return { socket: v.socket, probeKey: v.probeKey, configKey: v.configKey };
}

/**
 * Runs as root with the lane already started and gated. Starts the server (this binary again) with
 * `env`, which the caller has already stripped of every release variable, and never returns:
 * it exits when the server does, or when the lane is lost (then the server is stopped first).
 */
export function superviseServer(o: {
  supervisor: LaneSupervisor;
  launched: LaunchedLane;
  env: Record<string, string | undefined>;
  argv: string[];
  /** Registers the callback the supervisor calls when the lane is lost. */
  onLost: (fn: (why: string) => void) => void;
}): Promise<never> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env)) if (v !== undefined) env[k] = v;
  env[LANE_LAUNCHED_ENV] = JSON.stringify(o.launched);
  let lost = false;
  const child = Bun.spawn([...selfCommand(), ...o.argv], {
    env: env,
    // json: the root side parses only plain data from the (less privileged) server.
    serialization: "json",
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    ipc: (msg) => {
      if (msg === "go") o.supervisor.openGate();
    },
  });
  const stopChild = () => {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 30_000).unref();
  };
  o.onLost(() => {
    lost = true;
    stopChild();
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, stopChild);
  return child.exited.then(async (code) => {
    await o.supervisor.stop();
    process.exit(lost && code === 0 ? 1 : code);
  });
}

/** What the server sees of a lane it did not start: the same status and availability, by probing. */
export class RemoteLane {
  private state: LaneState = "starting";
  private since = Date.now();
  private timer: ReturnType<typeof setInterval> | undefined;
  private misses = 0;
  readonly channel: ChannelClient;
  readonly config: LaneConfigClient;

  private readonly l: LaunchedLane;
  private readonly send: (m: string) => void;

  constructor(l: LaunchedLane, send: (m: string) => void = (m) => void process.send?.(m)) {
    this.l = l;
    this.send = send;
    const target = { unix: l.socket };
    this.channel = createChannelClient({ target, key: l.probeKey });
    this.config = createLaneConfigClient({ target, key: l.configKey });
  }

  private set(s: LaneState): void {
    if (this.state !== s) {
      this.state = s;
      this.since = Date.now();
    }
  }

  private async probe(): Promise<boolean> {
    const ts = Date.now();
    try {
      const r = await controlPost(
        { unix: this.l.socket },
        "/v1/health",
        { ts, mac: channelMac(this.l.probeKey, "health", [], ts) },
        { timeoutMs: 2000 },
      );
      return r.status === 200;
    } catch {
      return false;
    }
  }

  /** Tells the launcher the database is ready and root is dropped; starts watching the lane. */
  openGate(): void {
    this.send("go");
    const tick = async () => {
      if (await this.probe()) {
        this.misses = 0;
        this.set("ready");
      } else if (this.state === "ready" && ++this.misses >= 3) this.set("unresponsive");
    };
    this.timer = setInterval(() => void tick(), 1000);
    this.timer.unref();
    void tick();
  }

  start(): void {}

  status(): LaneStatus {
    return { state: this.state, since: this.since };
  }

  availability(): LaneAvailability {
    if (this.state === "ready") return { ok: true };
    return {
      ok: false,
      code: "release_lane_unavailable",
      state: this.state,
      message:
        this.state === "starting"
          ? "the release lane is starting; try again shortly"
          : "the release lane stopped answering and is being stopped; the server restarts with it",
    };
  }

  /** The launcher stops the lane, after this process has ended. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.set("stopped");
  }
}
