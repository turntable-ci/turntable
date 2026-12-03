// Eligibility, trust and the shadow record of the job result cache (#870, slice 1): each exclusion
// gives its reason, would_hit follows decideConsumption for every class pair plus the one uplift,
// every job still runs in shadow mode and the report counts what happened.
import { beforeEach, describe, expect, test } from "bun:test";
import { type PlannedJob, planWorkflow } from "@turntable/act-runner";
import { createHash } from "node:crypto";
import type { Db } from "../src/db";
import { putSandboxImage } from "../src/db/repos/sandbox-images";
import { sweepJobResults } from "../src/db/repos";
import * as s from "../src/db/schema";
import { decideConsumption, CLASS_ORDER } from "../src/artifacts/consume";
import { dispatch, registry } from "../src/ops";
import { effectiveResultCache } from "../src/ops/setting-guard";
import {
  type CandidateResult,
  type EligibilityFacts,
  imageIdentity,
  ineligibleReason,
  lookup,
  mayConsume,
} from "../src/result-cache/eligibility";
import { shadowBegin, type ShadowInput, withShadow } from "../src/result-cache/shadow";
import { putStoredSetting } from "../src/db/repos/settings";
import {
  resultCacheSetting,
  resultCacheTtlDaysSetting,
  resultCacheUpliftSetting,
  settingsRegistry,
} from "../src/settings/definitions";
import { loosens } from "../src/settings/define";
import { storeTarget } from "../src/settings/resolve";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const TREE = "1".repeat(40);
const T0 = Date.UTC(2026, 10, 30, 12);
const DAY = 86_400_000;

const facts = (o: Partial<EligibilityFacts> = {}): EligibilityFacts => ({
  optOut: false,
  rerun: false,
  dispatchForce: false,
  environment: false,
  release: false,
  secrets: false,
  tokenWrite: false,
  imageDigest: "sha256:" + "a".repeat(64),
  tree: TREE,
  ...o,
});

describe("eligibility", () => {
  test("an eligible job has no reason", () => {
    expect(ineligibleReason(facts())).toBeUndefined();
  });
  test.each([
    [{ optOut: true }, "opt_out"],
    [{ rerun: true }, "rerun"],
    [{ dispatchForce: true }, "dispatch_force"],
    [{ environment: true }, "environment"],
    [{ release: true }, "release"],
    [{ secrets: true }, "secrets"],
    [{ tokenWrite: true }, "token_write"],
    [{ imageDigest: undefined }, "no_image_digest"],
    [{ imageDigest: "" }, "no_image_digest"],
    [{ tree: undefined }, "no_tree"],
  ] as const)("%j is %s", (o, reason) => {
    expect(ineligibleReason(facts(o))).toBe(reason);
  });
  test("reuse needs a digest; shadow accepts a name identity", () => {
    const named = facts({ imageDigest: undefined, imageName: "daytona-medium" });
    expect(ineligibleReason(named)).toBe("no_image_digest");
    expect(ineligibleReason(named, "shadow")).toBeUndefined();
    expect(imageIdentity(named)).toEqual({ value: "name:daytona-medium", strength: "name" });
    expect(imageIdentity({ ...named, imageDigest: "sha256:x" })?.strength).toBe("digest");
    expect(ineligibleReason(facts({ imageDigest: undefined }), "shadow")).toBe("no_image_digest");
  });
});

const entry = (
  klass: string,
  event = "push",
  o: Partial<CandidateResult> = {},
): CandidateResult => ({
  id: `r-${klass}-${event}`,
  klass,
  event,
  tree: TREE,
  createdAt: T0 - 1000,
  expiresAt: T0 + DAY,
  sourceRunId: "run-src",
  sourceJobId: "job-src",
  ...o,
});

describe("trust: would_hit follows decideConsumption", () => {
  test.each(
    CLASS_ORDER.flatMap((consumer) => CLASS_ORDER.map((producer) => [consumer, producer] as const)),
  )("consumer %s, producer %s", (consumer, producer) => {
    const allowed = decideConsumption({ consumer, producer, explicit: false }).decision === "allow";
    for (const uplift of ["off", "merge_group_to_push"] as const) {
      const hit = lookup(
        { klass: consumer, event: "push", tree: TREE, uplift },
        [entry(producer, "pull_request")],
        T0,
      );
      // The uplift is for merge_group producers only: a pull_request event never qualifies.
      expect(hit.hit).toBe(allowed);
      if (!allowed) expect(hit).toEqual({ hit: false, reason: "class" });
    }
  });

  test("uplift: merge_group to a protected push with an equal tree, only when the setting is on", () => {
    const mg = entry("trusted_pr", "merge_group");
    const c = (uplift: "off" | "merge_group_to_push", o = {}) => ({
      klass: "protected",
      event: "push",
      tree: TREE,
      uplift,
      ...o,
    });
    expect(lookup(c("off"), [mg], T0)).toEqual({ hit: false, reason: "class" });
    expect(lookup(c("merge_group_to_push"), [mg], T0)).toMatchObject({ hit: true });
    // A different tree, a non-push consumer, a release consumer and an untrusted producer all stay out.
    expect(lookup(c("merge_group_to_push", { tree: "2".repeat(40) }), [mg], T0).hit).toBe(false);
    expect(lookup(c("merge_group_to_push", { event: "workflow_dispatch" }), [mg], T0).hit).toBe(
      false,
    );
    expect(lookup(c("merge_group_to_push", { klass: "release" }), [mg], T0).hit).toBe(false);
    expect(lookup(c("merge_group_to_push"), [entry("untrusted_pr", "merge_group")], T0).hit).toBe(
      false,
    );
    // A pull_request result of the same class is not the uplift's merge_group.
    expect(mayConsume(c("merge_group_to_push"), entry("trusted_pr", "pull_request"))).toBe(false);
  });

  test("a plainly allowed entry is preferred over one that needs the uplift", () => {
    const r = lookup(
      { klass: "protected", event: "push", tree: TREE, uplift: "merge_group_to_push" },
      [entry("trusted_pr", "merge_group"), entry("protected", "push", { id: "own" })],
      T0,
    );
    expect(r).toMatchObject({ hit: true, entry: { id: "own" } });
  });

  test("miss reasons: no entry, expired, class", () => {
    const c = { klass: "protected", event: "push", tree: TREE, uplift: "off" as const };
    expect(lookup(c, [], T0)).toEqual({ hit: false, reason: "no_entry" });
    expect(lookup(c, [entry("protected", "push", { expiresAt: T0 })], T0)).toEqual({
      hit: false,
      reason: "expired",
    });
    expect(lookup(c, [entry("untrusted_pr")], T0)).toEqual({ hit: false, reason: "class" });
  });
});

describe("settings", () => {
  let db: Db;
  let a: Tenant;
  beforeEach(async () => {
    ({ db, a } = await seedWorld());
  });

  test("`on` is refused with a clear message; off and shadow are accepted", () => {
    expect(resultCacheSetting.refuse?.("on")).toMatch(/not available yet/);
    expect(resultCacheSetting.refuse?.("shadow")).toBeUndefined();
    expect(resultCacheSetting.refuse?.("off")).toBeUndefined();
    expect(settingsRegistry.get("result_cache")).toBe(resultCacheSetting);
  });

  test("defaults, and the ttl range is 1 to 30 days", async () => {
    expect(await effectiveResultCache(undefined, db, a.orgId, a.projectId)).toEqual({
      mode: "off",
      uplift: "off",
      ttlDays: 14,
    });
    expect(resultCacheTtlDaysSetting.type.safeParse(0).success).toBe(false);
    expect(resultCacheTtlDaysSetting.type.safeParse(31).success).toBe(false);
    expect(resultCacheTtlDaysSetting.type.safeParse(1).success).toBe(true);
    expect(resultCacheTtlDaysSetting.type.safeParse(30).success).toBe(true);
  });

  test("a stored `on` never reads as reuse; the uplift is a tighten-only trust setting", async () => {
    const put = (def: typeof resultCacheSetting, key: string, v: unknown) =>
      putStoredSetting(
        db,
        storeTarget(def, { orgId: a.orgId, projectId: a.projectId }),
        key,
        v,
        "t",
        T0,
      );
    await put(resultCacheSetting, "result_cache", "on");
    await put(resultCacheUpliftSetting, "result_cache_uplift", "merge_group_to_push");
    await put(resultCacheTtlDaysSetting, "result_cache_ttl_days", 3);
    expect(await effectiveResultCache(undefined, db, a.orgId, a.projectId)).toEqual({
      mode: "shadow",
      uplift: "merge_group_to_push",
      ttlDays: 3,
    });
    expect(loosens(resultCacheUpliftSetting, "off", "merge_group_to_push")).toBe(true);
    expect(loosens(resultCacheUpliftSetting, "merge_group_to_push", "off")).toBe(false);
    expect(resultCacheUpliftSetting.mcpEditable).toBe(false);
  });
});

describe("shadow record and report", () => {
  let db: Db;
  let a: Tenant;
  let b: Tenant;
  const IMAGE = "snap-1";
  const DIGEST = "sha256:" + createHash("sha256").update("image").digest("hex");
  let n = 0;

  beforeEach(async () => {
    ({ db, a, b } = await seedWorld());
    n = 0;
    await putSandboxImage(db, {
      name: IMAGE,
      image: `ghcr.io/turntable-ci/default@${DIGEST}`,
      digest: DIGEST,
      source: "turntable",
      provider: "docker",
      state: "ready",
      registeredBy: "t",
      registeredAt: T0,
    });
  });

  const planned = (o: Partial<PlannedJob> = {}): PlannedJob =>
    ({
      key: "test",
      id: "test",
      name: "test",
      needs: [],
      needsIds: [],
      continueOnError: false,
      outputs: {},
      failFast: true,
      ...o,
    }) as PlannedJob;

  const WORKFLOW =
    "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n";

  const input = (t: Tenant, o: Partial<ShadowInput> & { event?: string } = {}): ShadowInput => {
    const id = `job-${++n}`;
    const { event, ...rest } = o;
    return {
      scope: t.scope,
      mode: "shadow",
      uplift: "off",
      ttlDays: 14,
      run: {
        id: `run-${n}`,
        event: event ?? "push",
        sha: "9".repeat(40),
        actor: "dev",
        plan: JSON.stringify({ github: { event_name: event ?? "push" }, vars: {} }),
      },
      job: { id, jobKey: "test", planned: planned() },
      attempt: { attempt: 1, rerunReason: null },
      klass: "protected",
      plan: {
        actions: [],
        files: [{ path: ".github/workflows/ci.yml", text: WORKFLOW }],
        labels: ["ubuntu-latest"],
      },
      workflowYaml: WORKFLOW,
      needsOutputs: {},
      tree: TREE,
      imageName: IMAGE,
      sizeClass: "small",
      vaultRules: false,
      tokenWrite: false,
      now: () => T0,
      ...rest,
    };
  };

  const report = async (t: Tenant, from = T0 - DAY, to = T0 + DAY) => {
    const tok = (await mintToken(db, t.scope, "reader")).secret;
    const r = await dispatch(
      { registry, db, now: () => T0 },
      { kind: "bearer", token: tok },
      "result_cache_report",
      { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    );
    expect(r.ok).toBe(true);
    return (r as { output: any }).output;
  };

  test("first job misses (no_entry), runs, and writes a result; the next with the same inputs would hit", async () => {
    let clock = T0;
    const first = await shadowBegin(db, input(a, { now: () => clock }));
    clock = T0 + 60_000;
    await first!.finish({ state: "success", outputs: { x: "1" } });
    const second = await shadowBegin(db, input(a, { now: () => (clock += 1000) }));
    await second!.finish({ state: "success", outputs: { x: "1" } });
    const r = await report(a);
    expect(r).toMatchObject({
      jobs: 2,
      eligible: 2,
      would_hits: 1,
      false_hits: 0,
      pending_hits: 0,
      misses: { no_entry: 1 },
    });
    // The would-hit's own run time (1 s here) is what reuse would have saved.
    expect(r.saved_minutes).toBeCloseTo(0, 1);
    const [res] = await db.orm.select().from(s.jobResults);
    expect(res).toMatchObject({
      klass: "protected",
      event: "push",
      tree: TREE,
      conclusion: "success",
      outputs: '{"x":"1"}',
      // The newer result of the same key and class replaced the first.
      sourceRunId: "run-2",
    });
    expect(res!.expiresAt - res!.createdAt).toBe(14 * DAY);
  });

  test("a would-hit whose real conclusion is not success is a false hit; a failure writes nothing", async () => {
    await (await shadowBegin(db, input(a)))!.finish({ state: "success" });
    const second = await shadowBegin(db, input(a));
    const before = await report(a);
    expect(before.pending_hits).toBe(1);
    await second!.finish({ state: "failure" });
    const r = await report(a);
    expect(r).toMatchObject({ would_hits: 1, false_hits: 1, pending_hits: 0, saved_minutes: 0 });
    expect((await db.orm.select().from(s.jobResults)).length).toBe(1);
  });

  test("a name-only image identity is keyed in shadow, split from digest in the report", async () => {
    const named = { imageName: "daytona-medium" };
    await (await shadowBegin(db, input(a, named)))!.finish({ state: "success" });
    const second = await shadowBegin(db, input(a, named));
    await second!.finish({ state: "failure" });
    // A registered digest gives a different key from the name of the same snapshot.
    const third = await shadowBegin(db, input(a));
    await third!.finish({ state: "success" });
    const fourth = await shadowBegin(db, input(a));
    await fourth!.finish({ state: "failure" });
    const rows = await db.orm.select().from(s.jobResultShadow);
    expect(rows.map((r) => r.imageIdentity).toSorted()).toEqual([
      "digest",
      "digest",
      "name",
      "name",
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
    const r = await report(a);
    expect(r).toMatchObject({
      jobs: 4,
      eligible: 4,
      would_hits: 2,
      false_hits: 2,
      by_identity: {
        digest: { would_hits: 1, false_hits: 1 },
        name: { would_hits: 1, false_hits: 1 },
      },
    });
    expect(r.misses).toEqual({ no_entry: 2 });
  });

  test("no image name at all is ineligible with no identity", async () => {
    await shadowBegin(db, input(a, { imageName: undefined }));
    const [row] = await db.orm.select().from(s.jobResultShadow);
    expect(row).toMatchObject({ eligible: 0, reason: "no_image_digest", imageIdentity: null });
  });

  test("ineligible jobs record their reason and write no result", async () => {
    const cases: [Partial<ShadowInput>, string][] = [
      [{ vaultRules: true }, "secrets"],
      [{ tokenWrite: true }, "token_write"],
      [{ klass: "release" }, "release"],
      [{ attempt: { attempt: 2, rerunReason: null } }, "rerun"],
      [{ attempt: { attempt: 1, rerunReason: "flaky" } }, "rerun"],
      [{ imageName: undefined }, "no_image_digest"],
      [{ tree: undefined }, "no_tree"],
      [
        { job: { id: "j-env", jobKey: "test", planned: planned({ environment: "prod" }) } },
        "environment",
      ],
      [
        {
          plan: {
            actions: [],
            labels: [],
            files: [{ path: "w.yml", text: "env:\n  TURNTABLE_RESULT_CACHE: off\n" }],
          },
        },
        "opt_out",
      ],
      [
        {
          plan: {
            actions: [],
            labels: [],
            files: [{ path: "w.yml", text: "x: ${{ secrets.NPM_TOKEN }}\n" }],
          },
        },
        "secrets",
      ],
      [
        {
          run: {
            id: "rd",
            event: "workflow_dispatch",
            sha: null,
            actor: null,
            plan: JSON.stringify({ github: { event: { inputs: { force: "true" } } } }),
          },
        },
        "dispatch_force",
      ],
    ];
    for (const [o, reason] of cases) {
      const h = await shadowBegin(db, input(a, o));
      expect(h).toBeDefined();
      await h!.finish({ state: "success" });
      const rows = await db.orm.select().from(s.jobResultShadow);
      const row = rows.find((x) => x.reason === reason);
      expect(row, reason).toBeDefined();
      expect(row).toMatchObject({ eligible: 0, wouldHit: 0, key: null });
    }
    expect((await db.orm.select().from(s.jobResults)).length).toBe(0);
    const r = await report(a);
    expect(r.eligible).toBe(0);
    expect(r.misses.rerun).toBe(2);
  });

  test("trust through the record: a merge group result serves a protected push only with the uplift on", async () => {
    await (await shadowBegin(db, input(a, { klass: "trusted_pr", event: "merge_group" })))!.finish({
      state: "success",
    });
    // The key has no reference to the event name, so the push has the same key.
    const off = await shadowBegin(db, input(a, { klass: "protected", event: "push" }));
    const on = await shadowBegin(
      db,
      input(a, { klass: "protected", event: "push", uplift: "merge_group_to_push" }),
    );
    await off!.finish({ state: "success" });
    await on!.finish({ state: "success" });
    const r = await report(a);
    expect(r).toMatchObject({
      jobs: 3,
      would_hits: 1,
      uplift_hits: 1,
      misses: { no_entry: 1, class: 1 },
    });
  });

  test("a key that references github.event_name keeps a pull_request and a push apart", async () => {
    const wf = "steps:\n  - run: echo ${{ github.event_name }}\n";
    const withName = (event: string) =>
      input(a, {
        event,
        workflowYaml: wf,
        plan: { actions: [], labels: [], files: [{ path: "w.yml", text: wf }] },
      });
    await (await shadowBegin(db, withName("pull_request")))!.finish({ state: "success" });
    await (await shadowBegin(db, withName("push")))!.finish({ state: "success" });
    const r = await report(a);
    expect(r).toMatchObject({ would_hits: 0, misses: { no_entry: 2 } });
  });

  test("results never cross projects or orgs", async () => {
    await (await shadowBegin(db, input(a)))!.finish({ state: "success" });
    const h = await shadowBegin(db, input(b));
    await h!.finish({ state: "success" });
    expect(await report(b)).toMatchObject({ jobs: 1, would_hits: 0, misses: { no_entry: 1 } });
  });

  test("the sweep deletes expired results only", async () => {
    await (await shadowBegin(db, input(a, { ttlDays: 1 })))!.finish({ state: "success" });
    expect(await sweepJobResults(db, T0 + DAY / 2)).toEqual({ results: 0, shadows: 0 });
    expect((await sweepJobResults(db, T0 + 2 * DAY)).results).toBe(1);
    expect((await db.orm.select().from(s.jobResults)).length).toBe(0);
  });

  test("vars interpolated into the plan by the planner are in no stored row", async () => {
    const HOST = "known-host-name-424242";
    const LABEL = "known-label-717171";
    const yaml =
      "on: push\njobs:\n  test:\n    name: deploy ${{ vars.HOST }}\n    runs-on: ${{ vars.LABEL }}\n    steps:\n      - run: bun test\n";
    const job = planWorkflow(
      yaml,
      { name: "push", ref: "refs/heads/main" },
      { readFile: () => undefined, vars: { HOST, LABEL } },
    ).jobs[0]!;
    // The planner did put both strings into the plan.
    expect(JSON.stringify(job)).toContain(HOST);
    expect(JSON.stringify(job)).toContain(LABEL);
    const i = input(a, {
      job: { id: "job-v", jobKey: "test", planned: job },
      workflowYaml: yaml,
      plan: {
        actions: [],
        files: [{ path: ".github/workflows/ci.yml", text: yaml }],
        labels: [LABEL],
        docker: { image: `${HOST}/img` },
      },
    });
    await (await shadowBegin(db, i))!.finish({ state: "success" });
    const rows = [
      ...(await db.orm.select().from(s.jobResults)),
      ...(await db.orm.select().from(s.jobResultShadow)),
    ];
    expect(rows.length).toBe(2);
    expect((await db.orm.select().from(s.jobResults))[0]!.inputs).not.toBeNull();
    const text = JSON.stringify(rows);
    expect(text).not.toContain(HOST);
    expect(text).not.toContain(LABEL);
    // The key still depends on them.
    const j2 = planWorkflow(
      yaml,
      { name: "push", ref: "refs/heads/main" },
      { readFile: () => undefined, vars: { HOST: "other", LABEL } },
    ).jobs[0]!;
    await (await shadowBegin(
      db,
      input(a, { job: { id: "job-w", jobKey: "test", planned: j2 }, workflowYaml: yaml }),
    ))!.finish({ state: "success" });
    const keys = (await db.orm.select().from(s.jobResultShadow)).map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("the report splits failure from cancelled and infra_error, and flags stale pending rows", async () => {
    await (await shadowBegin(db, input(a)))!.finish({ state: "success" });
    for (const state of ["failure", "skipped", "cancelled", "infra_error"]) {
      await (await shadowBegin(db, input(a)))!.finish({ state });
    }
    // A would-hit that never finished, started two days ago.
    await shadowBegin(db, input(a, { now: () => T0 - 2 * DAY }));
    const r = await report(a, T0 - 3 * DAY);
    expect(r).toMatchObject({
      would_hits: 5,
      // A skipped job did not succeed either: it is a false hit, not in no bucket.
      false_hits: 2,
      cancelled_hits: 1,
      infra_error_hits: 1,
      pending_hits: 0,
      stale_pending: 1,
      by_identity: { digest: { would_hits: 5, false_hits: 2 } },
    });
  });

  test("withShadow finishes the row as infra_error when the work throws, and rethrows", async () => {
    const first = await shadowBegin(db, input(a));
    await expect(
      withShadow(first, () => Promise.reject(new Error("exec blew up"))),
    ).rejects.toThrow("exec blew up");
    const [row] = await db.orm.select().from(s.jobResultShadow);
    expect(row).toMatchObject({ conclusion: "infra_error" });
    expect(row!.finishedAt).not.toBeNull();
    // An outcome is recorded as its state.
    const second = await shadowBegin(db, input(a));
    await withShadow(second, async () => ({ state: "failure" }));
    expect(
      (await db.orm.select().from(s.jobResultShadow)).map((x) => x.conclusion).toSorted(),
    ).toEqual(["failure", "infra_error"]);
  });

  test("a failure inside the shadow never throws", async () => {
    const bad = input(a, { job: { id: "j", jobKey: "x", planned: undefined } });
    // A broken database handle: the caller still gets undefined and the job would run.
    const broken = { ...db, run: () => Promise.reject(new Error("boom")) } as unknown as Db;
    expect(await shadowBegin(broken, bad)).toBeUndefined();
  });
});
