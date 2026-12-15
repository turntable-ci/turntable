// A new run's first checkout starts before any job is claimed (#857).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeWorld } from "@turntable/provider-sdk/testing";
import {
  bindRepo,
  createJob,
  createOrg,
  createProject,
  createRun,
  type Db,
  openDatabase,
  type Run,
  type Scope,
  setRunStatus,
} from "../src/db";
import { onRunCreated } from "../src/db/repos";
import * as s from "../src/db/schema";
import {
  type Checkout,
  prefetchRunCheckout,
  type RepoSource,
  sharedCheckout,
} from "../src/scheduler/act-runner";
import { within } from "../../../scripts/perf-bound";

let world: FakeWorld;
let db: Db;
let scope: Required<Scope>;

beforeEach(async () => {
  world = new FakeWorld();
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "a", name: "a" });
  const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "app" });
  scope = { orgId: org.id, projectId: project.id };
  await bindRepo(db, scope, { forge: "github", owner: "acme", repo: "web" });
});
afterEach(() => world.dispose());

const sha = "a".repeat(40);
const newRun = (): Promise<Run> =>
  createRun(db, scope, {
    workflowPath: "w.yml",
    event: "push",
    ref: "main",
    sha,
    trust: JSON.stringify({ class: "protected", workflowHash: "x" }),
  });
const bound = { owner: "acme", repo: "web", installationId: null };

/** An inner source whose fetch takes `ms` and honours its signal. */
function slowInner(ms: number) {
  const calls: { aborted: () => boolean }[] = [];
  const inner: RepoSource["checkout"] = (_run, _repo, opts) => {
    calls.push({ aborted: () => opts?.signal?.aborted === true });
    return new Promise<Checkout>((resolve, reject) => {
      const t = setTimeout(
        () => resolve({ tarball: new Uint8Array(4), readFile: () => undefined, dispose() {} }),
        ms,
      );
      opts?.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      });
    });
  };
  return { inner, calls };
}

describe("prefetch", () => {
  test("a job that claims later joins the fetch: one fetch, and the wait is what is left", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(200);
    const shared = sharedCheckout(inner);
    const keep = async () => true;
    const t0 = Date.now();
    shared.prefetch(run, bound, { keep });
    // The fetch starts at the prefetch, not at the claim: that is what saves the job the wait.
    expect(calls.length).toBe(1);
    await Bun.sleep(150); // queue wait and sandbox creation
    const claimed = Date.now();
    const co = await shared(run, bound, { keep });
    const waited = Date.now() - claimed;
    expect(calls.length).toBe(1);
    // Without the prefetch the job would wait the whole 200 ms after its claim.
    // Generous bounds, for a loaded runner: the point is well under the 200 ms fetch.
    within(waited, 190);
    within(Date.now() - t0, 1000);
    co.dispose?.();
    shared.close();
  });

  test("a prefetch nobody joins is kept while a job is pending, and freed with the run", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(10);
    const shared = sharedCheckout(inner);
    shared.prefetch(run, bound, { keep: async () => true });
    await Bun.sleep(60);
    const joined = await shared(run, bound, { keep: async () => true }); // joins the kept result
    expect(calls.length).toBe(1);
    joined.dispose?.();
    await Bun.sleep(10);
    shared.forgetRun(run.id); // the run ended: the kept result is dropped
    await shared(run, bound, { keep: async () => true });
    expect(calls.length).toBe(2);
    shared.close();
  });

  test("a run that ended in another process: the sweep cancels its unjoined prefetch", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(5000);
    const shared = sharedCheckout(inner, { sweepMs: 20 });
    let more = true;
    shared.prefetch(run, bound, { keep: async () => more });
    await Bun.sleep(60);
    expect(calls[0]?.aborted()).toBe(false); // jobs still to start: left running
    more = false;
    await Bun.sleep(80);
    expect(calls[0]?.aborted()).toBe(true);
    shared.close();
  });

  test("cancelled with the run while still fetching", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(5000);
    const shared = sharedCheckout(inner);
    shared.prefetch(run, bound, { keep: async () => true });
    await Bun.sleep(10);
    shared.forgetRun(run.id);
    expect(calls[0]?.aborted()).toBe(true);
    shared.close();
  });

  test("a job holding the fetch keeps it when the run is forgotten", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(40);
    const shared = sharedCheckout(inner);
    shared.prefetch(run, bound, { keep: async () => true });
    const p = shared(run, bound, { keep: async () => true });
    shared.forgetRun(run.id);
    expect(calls[0]?.aborted()).toBe(false);
    (await p).dispose?.();
    shared.close();
  });

  test("bounded: at most maxPrefetch in flight, and none when nothing can be kept", async () => {
    const a = await newRun();
    const b = await newRun();
    const { inner, calls } = slowInner(30);
    const shared = sharedCheckout(inner, { maxPrefetch: 1 });
    shared.prefetch(a, bound, { keep: async () => true });
    shared.prefetch(b, bound, { keep: async () => true });
    expect(calls.length).toBe(1);
    shared.close();
    const none = slowInner(30);
    const off = sharedCheckout(none.inner, { keepMax: 0 });
    off.prefetch(a, bound, { keep: async () => true });
    expect(none.calls.length).toBe(0);
    const zero = slowInner(30);
    const noBytes = sharedCheckout(zero.inner, { keepMaxBytes: 0 });
    noBytes.prefetch(a, bound, { keep: async () => true });
    const noSlot = sharedCheckout(zero.inner, { maxPrefetch: 0 });
    noSlot.prefetch(a, bound, { keep: async () => true });
    expect(zero.calls.length).toBe(0);
  });

  test("a failed prefetch is not kept and a job fetches afresh", async () => {
    const run = await newRun();
    let n = 0;
    const inner: RepoSource["checkout"] = async () => {
      n++;
      if (n === 1) throw new Error("boom");
      return { tarball: new Uint8Array(1), readFile: () => undefined };
    };
    const shared = sharedCheckout(inner);
    shared.prefetch(run, bound, { keep: async () => true });
    await Bun.sleep(20);
    await shared(run, bound, { keep: async () => true });
    expect(n).toBe(2);
    shared.close();
  });
});

describe("prefetchRunCheckout", () => {
  const spy = () => {
    const seen: { limits?: unknown; repo: unknown }[] = [];
    const source: RepoSource = {
      checkout: async () => ({ tarball: new Uint8Array(1), readFile: () => undefined }),
      prefetch: (_r, repo, opts) => void seen.push({ repo, limits: opts.limits }),
    };
    return { seen, source };
  };

  test("starts for a run with a sha and a bound repo, with the first job's key inputs", async () => {
    const run = await newRun();
    const { seen, source } = spy();
    await prefetchRunCheckout({ db, source, scope, run });
    expect(seen.length).toBe(1);
    expect(seen[0]?.repo).toMatchObject({ owner: "acme", repo: "web" });
  });

  test("skips local runs, runs with no sha and untrusted pull requests", async () => {
    const { seen, source } = spy();
    const local = await createRun(db, scope, {
      workflowPath: "w.yml",
      event: "push",
      ref: "main",
      sha,
      local: true,
    });
    const noSha = await createRun(db, scope, { workflowPath: "w.yml", event: "push", ref: "main" });
    const pr = await createRun(db, scope, {
      workflowPath: "w.yml",
      event: "pull_request",
      ref: "refs/pull/1/merge",
      sha,
      trust: JSON.stringify({ class: "untrusted_pr", workflowHash: "x" }),
    });
    for (const run of [local, noSha, pr]) await prefetchRunCheckout({ db, source, scope, run });
    expect(seen.length).toBe(0);
  });

  test("a run with no recorded trust or an unknown class is skipped (fails closed)", async () => {
    const { seen, source } = spy();
    const base = { workflowPath: "w.yml", event: "pull_request", ref: "r", sha };
    const none = await createRun(db, scope, base);
    const odd = await createRun(db, scope, {
      ...base,
      trust: JSON.stringify({ class: "mystery", workflowHash: "x" }),
    });
    for (const run of [none, odd]) await prefetchRunCheckout({ db, source, scope, run });
    expect(seen.length).toBe(0);
  });

  test("a held run (release class) is skipped, by run status or by a job awaiting approval", async () => {
    const { seen, source } = spy();
    const trust = JSON.stringify({ class: "release", workflowHash: "x" });
    const mk = () =>
      createRun(db, scope, { workflowPath: "w.yml", event: "push", ref: "v1", sha, trust });
    // The hook is handed the run as inserted (queued); the hold lands afterwards.
    const byRun = await mk();
    await setRunStatus(db, scope, byRun.id, "awaiting_approval");
    const byJob = await mk();
    const job = await createJob(db, scope, { runId: byJob.id, jobKey: "a", name: "a" });
    await db.orm
      .update(s.jobs)
      .set({ state: "awaiting_approval" })
      .where(eq(s.jobs.id, job?.id ?? ""));
    for (const run of [byRun, byJob]) await prefetchRunCheckout({ db, source, scope, run });
    expect(seen.length).toBe(0);
    // The same class, not held, is fetched.
    await prefetchRunCheckout({ db, source, scope, run: await mk() });
    expect(seen.length).toBe(1);
  });

  test("the hook waits for the commit: never for a rolled back creation", async () => {
    const got: string[] = [];
    const off = onRunCreated((_s, r) => void got.push(r.id));
    await db
      .transaction(async (tx) => {
        await createRun(tx, scope, { workflowPath: "w.yml", event: "push", ref: "main", sha });
        expect(got.length).toBe(0);
        throw new Error("rollback");
      })
      .catch(() => {});
    expect(got.length).toBe(0);
    await db.transaction((tx) =>
      createRun(tx, scope, { workflowPath: "w.yml", event: "push", ref: "main", sha }),
    );
    off();
    expect(got.length).toBe(1);
  });

  test("the created hook fires on createRun", async () => {
    const got: string[] = [];
    const off = onRunCreated((_s, r) => void got.push(r.id));
    const run = await newRun();
    off();
    await newRun();
    expect(got).toEqual([run.id]);
  });

  test("the keep rule is true while a job is queued", async () => {
    const run = await newRun();
    await createJob(db, scope, { runId: run.id, jobKey: "a", name: "a" });
    let ask: (() => Promise<boolean>) | undefined;
    const source: RepoSource = {
      checkout: async () => ({ tarball: new Uint8Array(1), readFile: () => undefined }),
      prefetch: (_r, _repo, opts) => void (ask = opts.keep),
    };
    await prefetchRunCheckout({ db, source, scope, run });
    expect(await ask?.()).toBe(true);
  });
});

describe("a wide delivery next to the first fetch (#1031)", () => {
  test("the shallow and the full fetch run together, and the job's wide checkout joins the second", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(150);
    const shared = sharedCheckout(inner, { maxPrefetch: 2 });
    const keep = async () => true;
    shared.prefetch(run, bound, { keep });
    shared.prefetch(run, bound, { keep, fullHistory: true });
    // Both started at once: neither waited for the other to finish.
    expect(calls.length).toBe(2);
    const t0 = Date.now();
    const co = await shared(run, bound, { keep, fullHistory: true });
    expect(calls.length).toBe(2);
    expect(Date.now() - t0).toBeLessThan(400);
    co.dispose?.();
  });

  test("a job that runs as another trust class never joins a fetch made under this one", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(50);
    const shared = sharedCheckout(inner, { maxPrefetch: 2 });
    const keep = async () => true;
    const store = (trust: string) => ({ orgId: scope.orgId, forgeRepoId: "7", trust });
    shared.prefetch(run, { ...bound, store: store("protected") }, { keep, fullHistory: true });
    const co = await shared(
      run,
      { ...bound, store: store("untrusted_pr") },
      { keep, fullHistory: true },
    );
    expect(calls.length).toBe(2);
    co.dispose?.();
  });

  test("the source starts the shapes this repository's jobs asked for before, beside the first fetch", async () => {
    const { gitRepoSource } = await import("../src/scheduler/act-runner");
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { storeDirFor } = await import("../src/run/object-store");
    const root = mkdtempSync(join(tmpdir(), "tt-shapes-"));
    const key = { orgId: scope.orgId, forgeRepoId: "7", trust: "protected" };
    const dir = storeDirFor(join(root, "stores"), key) as string;
    mkdirSync(join(dir, "shapes"), { recursive: true });
    writeFileSync(join(dir, "shapes", "full"), "");
    const log = join(root, "calls.txt");
    const source = gitRepoSource({
      storeRoot: join(root, "stores"),
      tmpDir: join(root, "tmp"),
      config: { concurrency: 4, keepMax: 4, keepMaxBytes: 1 << 30 },
      command: ["sh", "-c", `echo "$*" >> ${log}; exit 1`, "sh"],
    });
    const run = await newRun();
    source.prefetch?.(run, { ...bound, store: key }, { keep: async () => true });
    const read = (): string[] =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
    for (let i = 0; i < 100 && read().length < 2; i += 1) await Bun.sleep(50);
    const lines = read();
    expect(lines).toHaveLength(2);
    expect(lines.filter((l) => l.includes("--full-history"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("--store"))).toHaveLength(1);
    source.close?.();
  });
});
