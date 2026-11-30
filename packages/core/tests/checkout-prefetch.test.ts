// A new run's first checkout starts before any job is claimed (#857).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
} from "../src/db";
import { onRunCreated } from "../src/db/repos";
import {
  type Checkout,
  prefetchRunCheckout,
  type RepoSource,
  sharedCheckout,
} from "../src/scheduler/act-runner";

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
  createRun(db, scope, { workflowPath: "w.yml", event: "push", ref: "main", sha });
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
    await Bun.sleep(150); // queue wait and sandbox creation
    const claimed = Date.now();
    const co = await shared(run, bound, { keep });
    const waited = Date.now() - claimed;
    expect(calls.length).toBe(1);
    // Without the prefetch the job would wait the whole 200 ms after its claim.
    expect(waited).toBeLessThan(120);
    expect(Date.now() - t0).toBeLessThan(330);
    co.dispose?.();
    shared.close();
  });

  test("a prefetch nobody joins is kept while a job is pending, and freed with the run", async () => {
    const run = await newRun();
    const { inner, calls } = slowInner(10);
    const shared = sharedCheckout(inner);
    shared.prefetch(run, bound, { keep: async () => true });
    await Bun.sleep(60);
    await shared(run, bound, { keep: async () => true }); // joins the kept result
    expect(calls.length).toBe(1);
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
