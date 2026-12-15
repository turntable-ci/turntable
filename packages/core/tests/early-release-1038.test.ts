// #1038: a job's result is returned before its sandbox is destroyed, so a slow teardown is never
// on the critical path of the jobs that need it. The teardown still runs, is tracked for a drain,
// and a failure still warns and rejects the tracked work.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { SecretRegistry } from "@turntable/redact";
import type { Provider } from "@turntable/provider-sdk";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import { executeJob } from "../src/run/job-exec";
import type { RunStore } from "../src/run/store";

const FIXTURE = join(import.meta.dir, "../../act-runner/tests/fixtures");

let world: FakeWorld;
let provider: Provider;
beforeEach(() => {
  world = new FakeWorld();
  provider = world.provider();
});
afterEach(() => world.dispose());

async function run(opts: { early: boolean; destroy: () => Promise<void> }) {
  const sb = await provider.create({
    name: "job",
    labels: {},
    ttlSeconds: 600,
    network: { egress: "none" },
  });
  const { execId } = await provider.exec.start(sb.id, {
    argv: ["sh", "-c", `cat '${join(FIXTURE, "success.jsonl")}'`],
    timeoutSeconds: 30,
  });
  const slow: Provider = {
    ...provider,
    destroy: async (id) => {
      await opts.destroy();
      return provider.destroy(id);
    },
  };
  const events: string[] = [];
  const background: Promise<void>[] = [];
  const out: string[] = [];
  const store = {
    setSandbox: async () => {},
    setExec: async () => {},
    resetOutput: async () => {},
    appendLog: async () => {},
    recordStep: async () => {},
    finishJob: async () => {},
    setSandboxDestroyed: async () => void events.push("fenced"),
    setLateSandboxDestroyed: async () => void events.push("late"),
  } as unknown as RunStore;
  const started = Date.now();
  const res = await executeJob(
    {
      provider: slow,
      store,
      out: (t) => void out.push(t),
      registry: new SecretRegistry(),
      pollMs: 25,
      track: (w) => void background.push(w),
      ...(opts.early ? { releaseBeforeDestroy: true } : {}),
    },
    { runId: "r", jobId: "j", attemptId: "a" },
    undefined,
    { sandboxId: sb.id, execId },
  );
  return { res, ms: Date.now() - started, background, events, out };
}

test("a destroy that is still running does not delay the result", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const r = await run({ early: true, destroy: () => gate });
  expect(r.res.state).toBe("success");
  expect(r.ms).toBeLessThan(5_000);
  expect(r.background.length).toBe(1);
  expect(r.events).toEqual([]); // not destroyed yet
  release();
  await Promise.all(r.background);
  expect(r.events).toEqual(["late"]); // recorded with the unfenced write once it is gone
});

test("without the flag the destroy is still awaited before the result", async () => {
  let destroyed = false;
  const r = await run({
    early: false,
    destroy: async () => {
      await Bun.sleep(300);
      destroyed = true;
    },
  });
  expect(destroyed).toBe(true);
  expect(r.ms).toBeGreaterThanOrEqual(300);
  expect(r.background.length).toBe(0);
  expect(r.events).toEqual(["fenced"]);
});

test("an early destroy that fails still warns and rejects the tracked work", async () => {
  const r = await run({
    early: true,
    destroy: async () => {
      throw new Error("boom");
    },
  });
  expect(r.res.state).toBe("success");
  await expect(r.background[0]).rejects.toThrow(/could not destroy sandbox .*boom/);
  expect(r.out.join("")).toContain("warning: could not destroy sandbox");
  expect(r.events).toEqual([]);
});
