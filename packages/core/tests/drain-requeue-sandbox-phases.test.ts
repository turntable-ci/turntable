// A drain hands back attempts whose sandbox exists but act has not started (#835): the egress
// canary, the docker readiness wait and the checkout upload run only the runner's own commands
// and, for a job with no credential, hold nothing. Each phase is cut here and must end with the
// sandbox destroyed by id and act never started.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planJob, sha256Hex, tarDirectory } from "@turntable/act-runner";
import { SecretRegistry } from "@turntable/redact";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import { adoptSpecHoldsCredential, isSetupPhase } from "../src/db";
import { executeJob } from "../src/run/job-exec";

const tmp = mkdtempSync(join(tmpdir(), "tt-phase-"));
let world: FakeWorld | undefined;
afterEach(() => {
  world?.dispose();
  world = undefined;
});

const WF =
  "name: t\non: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";

async function tarWith(files: Record<string, string>): Promise<Uint8Array> {
  const d = mkdtempSync(join(tmp, "t-"));
  for (const [n, c] of Object.entries(files)) writeFileSync(join(d, n), c, { mode: 0o755 });
  return tarDirectory(d, Object.keys(files));
}

type Phase = "canary" | "docker wait" | "checkout upload" | "act exec start";

/** Stalls the provider at one phase, cuts the job there, then lets the stalled call go. */
async function cutAt(phase: Phase) {
  world = new FakeWorld({ exec: { tickSeconds: 1 } });
  const prov = world.provider();
  const probe = await prov.create({
    name: "plan",
    labels: {},
    ttlSeconds: 300,
    network: { egress: "none" },
  });
  const basePlan = planJob(WF, "hello", {
    workflowPath: ".github/workflows/ci.yml",
    readFile: () => undefined,
    root: `${world.sandboxDir(probe.id)}/tt`,
  });
  // The plan's layout names this sandbox's directory, so the job gets this very sandbox.
  prov.create = async () => probe;
  const plan = phase === "docker wait" ? { ...basePlan, docker: { images: [] } } : basePlan;
  const act = await tarWith({ act: "#!/bin/sh\nexit 0\n" });

  const execs: string[] = [];
  const destroyed: string[] = [];
  let reached: () => void = () => {};
  const at = new Promise<void>((r) => (reached = r));
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let stalled = false;
  const stall = async (): Promise<void> => {
    if (stalled) return;
    stalled = true;
    reached();
    await gate;
  };
  const start = prov.exec.start.bind(prov.exec);
  prov.exec.start = async (id, o) => {
    const text = o.argv.join(" ");
    execs.push(text);
    if (phase === "canary" && text.includes("tool=")) await stall();
    if (phase === "docker wait" && text.includes("docker info")) await stall();
    if (phase === "act exec start" && text.includes("umask 0022")) await stall();
    return start(id, o);
  };
  const put = prov.files.put.bind(prov.files);
  prov.files.put = async (id, path, bytes) => {
    if (phase === "checkout upload") await stall();
    return put(id, path, bytes);
  };
  const destroy = prov.destroy.bind(prov);
  prov.destroy = async (id: string) => {
    destroyed.push(id);
    await destroy(id);
  };

  const recorded: string[] = [];
  let execRecorded = 0;
  const ac = new AbortController();
  const run = executeJob(
    {
      provider: prov,
      store: {
        setSandbox: async (_a: string, id: string) => void recorded.push(id),
        setSandboxDestroyed: async () => {},
        setExec: async () => void execRecorded++,
        finishJob: async () => {},
        appendLog: async () => {},
        recordStep: async () => {},
      },
      out: () => {},
      registry: new SecretRegistry(),
      image: "img",
      repoTarball: await tarWith({ "README.md": "hi\n" }),
      egress: "none" as const,
      canary: phase === "canary",
      act: { bytes: act, sha256: sha256Hex(act) },
      pollMs: 20,
      signal: ac.signal,
    } as never,
    { runId: "r", jobId: "j", attemptId: "a" },
    plan as never,
  );
  await at;
  ac.abort("drain_cut");
  // The canary awaits its probe, so it settles once the provider call it waits on returns, as a
  // real provider call does; the other phases settle at the stop.
  if (phase === "canary") release();
  const out = await run;
  release();
  await Bun.sleep(200);
  return { out, recorded, destroyed, execRecorded, execs };
}

describe("a drain cut in each pre-act phase with a sandbox (#835)", () => {
  for (const phase of ["canary", "docker wait", "checkout upload"] as const) {
    test(`${phase}: settles cancelled, destroys the sandbox by id once, never starts act`, async () => {
      const r = await cutAt(phase);
      expect(r.out.state).toBe("cancelled");
      expect(r.recorded).toHaveLength(1);
      expect(r.destroyed).toEqual(r.recorded);
      expect(r.execRecorded).toBe(0);
      expect(r.out.execStarted).toBeUndefined();
      // act's launcher (the only exec that sets the user-code umask) was never started.
      expect(r.execs.some((e) => e.includes("umask 0022"))).toBe(false);
    });
  }
});

describe("a drain cut while act's exec.start is in flight (#835)", () => {
  test("the outcome says the exec latch closed, so the scheduler does not treat it as unlaunched", async () => {
    const r = await cutAt("act exec start");
    expect(r.out.state).toBe("cancelled");
    expect(r.out.execStarted).toBe(true);
    expect(r.execRecorded).toBe(0);
  });
});

describe("which attempts a drain may hand back (#835)", () => {
  const base = { sandboxId: "sb", execId: null, adoptBlock: null };
  test("no sandbox: any spec", () => {
    expect(isSetupPhase({ ...base, sandboxId: null, adoptSpec: null })).toBe(true);
    expect(isSetupPhase({ ...base, sandboxId: null, adoptSpec: '{"v":1,"proxy":{}}' })).toBe(true);
  });
  test("a sandbox and a credential-free spec: yes", () => {
    expect(isSetupPhase({ ...base, adoptSpec: '{"v":1}' })).toBe(true);
  });
  test("a sandbox and a spec naming a credential, a missing or a broken spec: no", () => {
    for (const k of ['"proxy":{}', '"token":{}', '"oidc":true', '"artifact":{}']) {
      expect(isSetupPhase({ ...base, adoptSpec: `{"v":1,${k}}` })).toBe(false);
    }
    expect(isSetupPhase({ ...base, adoptSpec: null })).toBe(false);
    expect(isSetupPhase({ ...base, adoptSpec: "nope" })).toBe(false);
    expect(adoptSpecHoldsCredential('{"v":2}')).toBe(true);
    expect(adoptSpecHoldsCredential('{"v":1,"cache":{}}')).toBe(true);
  });
  test("an exec or an adopt block: no", () => {
    expect(isSetupPhase({ ...base, execId: "e", adoptSpec: '{"v":1}' })).toBe(false);
    expect(isSetupPhase({ ...base, adoptBlock: "job token", adoptSpec: '{"v":1}' })).toBe(false);
  });
});

process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
