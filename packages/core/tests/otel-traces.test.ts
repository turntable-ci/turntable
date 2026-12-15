import { describe, expect, test } from "bun:test";
import type { AttemptStep, Job, JobAttempt, Run } from "../src/db/repos";
import {
  createTraceExporter,
  encodeTraces,
  parseHeaders,
  sampled,
  traceIdOf,
  traceparentOf,
  type Span,
} from "../src/telemetry/otlp";
import { buildAttemptSpans, stepPhase } from "../src/telemetry/spans";
import { combineObservers } from "../src/scheduler/observers";

// Built at runtime so no secret-like literal sits in the file.
const SECRET = `tt-${"x".repeat(12)}-sentinel`;
const LOG = `log-line-${"y".repeat(8)}`;

const run = {
  id: "run1",
  workflowPath: ".github/workflows/ci.yml",
  event: "push",
  status: "success",
  createdAt: 1000,
  startedAt: 1100,
  finishedAt: 9000,
  commitMessage: `msg ${SECRET}`,
  runName: `name ${SECRET}`,
  workflowName: `wf ${SECRET}`,
  headBranch: `branch-${SECRET}`,
  actor: `actor-${SECRET}`,
  plan: JSON.stringify({ env: { TOKEN: SECRET } }),
} as unknown as Run;
const job = {
  id: "job1",
  jobKey: "build",
  name: `Build ${SECRET}`,
  state: "success",
  createdAt: 1000,
  startedAt: 1200,
  finishedAt: 8000,
  outputs: JSON.stringify({ o: SECRET }),
} as unknown as Job;
const attempt = {
  id: "att1",
  attempt: 1,
  state: "success",
  provider: "docker",
  providerKind: "docker",
  sandboxClass: "small",
  trustClass: "protected",
  createdAt: 1000,
  startedAt: 2000,
  sandboxCreatedAt: 2500,
  sandboxReadyAt: 3000,
  finishedAt: 8000,
  errorClass: SECRET,
} as unknown as JobAttempt;
const step = (i: number, name: string, stage = "main"): AttemptStep =>
  ({
    stepKey: `s${i}`,
    stage,
    stepIndex: i,
    name,
    result: "success",
    startedAt: 3000 + i * 100,
    finishedAt: 3050 + i * 100,
    retries: 0,
  }) as unknown as AttemptStep;

const input = () => ({
  project: { slug: "proj" },
  run,
  job,
  attempt,
  steps: [
    step(0, "Run actions/checkout@v4"),
    step(1, `echo ${SECRET} ${LOG}`),
    step(2, "Run actions/cache@v4"),
    step(3, "Post Run actions/cache@v4", "post"),
  ],
  shadow: {
    wouldHit: 0,
    eligible: 1,
    reason: "no_entry",
  } as never,
});

describe("attempt spans", () => {
  const spans = buildAttemptSpans(input());
  const byName = (n: string) => spans.filter((s) => s.name === n);

  test("emits run, job, attempt, phases and steps in one trace with the right parents", () => {
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([traceIdOf("run1")]));
    expect(byName("run")).toHaveLength(1);
    expect(byName("job")).toHaveLength(1);
    expect(byName("attempt")).toHaveLength(1);
    expect(byName("step")).toHaveLength(4);
    const phases = spans.filter((s) => s.name.startsWith("phase.")).map((s) => s.name);
    for (const p of [
      "phase.queue_wait",
      "phase.sandbox_create",
      "phase.checkout",
      "phase.cache_restore",
      "phase.cache_save",
    ])
      expect(phases).toContain(p);
    expect(byName("run")[0]!.parentSpanId).toBeUndefined();
    expect(byName("job")[0]!.parentSpanId).toBe(byName("run")[0]!.spanId);
    expect(byName("attempt")[0]!.parentSpanId).toBe(byName("job")[0]!.spanId);
    for (const s of byName("step")) expect(s.parentSpanId).toBe(byName("attempt")[0]!.spanId);
  });

  test("carries the project, workflow, job, size class, provider, conclusion and cache facts", () => {
    const a = byName("attempt")[0]!.attributes;
    expect(a).toMatchObject({
      "tt.project": "proj",
      "tt.job": "build",
      "tt.workflow_path": ".github/workflows/ci.yml",
      "tt.size_class": "small",
      "tt.provider": "docker",
      "tt.conclusion": "success",
      "tt.cache.result.hit": false,
      "tt.cache.result.reason": "no_entry",
    });
  });

  test("no secret, log or free text appears anywhere in the encoded spans", () => {
    const body = JSON.stringify(encodeTraces(spans, "1.0.0"));
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain(LOG);
    expect(body).not.toContain("echo");
    expect(body).not.toContain("actions/checkout");
    // Attribute keys are a fixed vocabulary.
    for (const s of spans) for (const k of Object.keys(s.attributes)) expect(k).toMatch(/^tt\./);
  });

  test("a job still running emits no job or run span", () => {
    const s = buildAttemptSpans({
      ...input(),
      job: { ...job, state: "running" } as Job,
      run: { ...run, status: "running" } as Run,
    });
    expect(s.some((x) => x.name === "job" || x.name === "run")).toBe(false);
  });

  test("classifies the well-known steps", () => {
    expect(stepPhase("Run actions/checkout@v4")).toBe("checkout");
    expect(stepPhase("Run actions/cache/restore@v4")).toBe("cache_restore");
    expect(stepPhase("Post Run actions/cache@v4")).toBe("cache_save");
    expect(stepPhase("Run make")).toBeUndefined();
  });
});

describe("traceparent and sampling", () => {
  test("names the attempt span in the run's trace, with the sampled flag", () => {
    const tp = traceparentOf("run1", "att1", 1);
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(tp.split("-")[1]).toBe(traceIdOf("run1"));
    const attemptSpan = buildAttemptSpans(input()).find((s) => s.name === "attempt")!;
    expect(tp.split("-")[2]).toBe(attemptSpan.spanId);
    expect(traceparentOf("run1", "att1", 0).endsWith("-00")).toBe(true);
  });

  test("the sampling decision depends on the run only and tracks the rate", () => {
    let kept = 0;
    for (let i = 0; i < 2000; i++) if (sampled(traceIdOf(`r${i}`), 0.25)) kept++;
    expect(kept).toBeGreaterThan(350);
    expect(kept).toBeLessThan(650);
    expect(sampled(traceIdOf("a"), 0.5)).toBe(sampled(traceIdOf("a"), 0.5));
  });
});

describe("exporter", () => {
  const span = (i: number): Span => ({
    traceId: traceIdOf("r"),
    spanId: String(i).padStart(16, "0"),
    name: "step",
    startMs: 1,
    endMs: 2,
    status: "ok",
    attributes: { "tt.step.index": i },
  });

  test("posts OTLP JSON to /v1/traces through the injected safe fetch, with the headers", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const ex = createTraceExporter({
      target: async () => ({ endpoint: "http://collector.test:4318/", headers: { "x-key": "k" } }),
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          headers: init.headers as Record<string, string>,
          body: String(init.body),
        });
        return new Response("{}", { status: 200 });
      }) as never,
    });
    ex.enqueue([span(1), span(2)]);
    await ex.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://collector.test:4318/v1/traces");
    expect(calls[0]!.headers["x-key"]).toBe("k");
    expect(JSON.parse(calls[0]!.body).resourceSpans[0].scopeSpans[0].spans).toHaveLength(2);
    expect(ex.stats()).toMatchObject({ exported: 2, dropped: 0, queued: 0 });
  });

  test("enqueue never waits and drops with a counter past the bound", () => {
    const ex = createTraceExporter({
      target: async () => undefined,
      fetch: (() => new Promise(() => {})) as never,
      maxQueue: 3,
    });
    ex.enqueue([1, 2, 3, 4, 5].map(span));
    expect(ex.stats()).toMatchObject({ queued: 3, dropped: 2 });
  });

  test("a collector that fails or is off never throws and never jams the queue", async () => {
    const logs: string[] = [];
    const ex = createTraceExporter({
      target: async () => ({ endpoint: "http://c.test", headers: {} }),
      fetch: (async () => new Response("no", { status: 500 })) as never,
      log: (m) => logs.push(m),
    });
    ex.enqueue([span(1)]);
    await ex.flush();
    expect(ex.stats()).toMatchObject({ failed: 1, queued: 0 });
    expect(logs[0]).toContain("HTTP 500");
    const off = createTraceExporter({ target: async () => undefined });
    off.enqueue([span(1)]);
    await off.flush();
    expect(off.stats()).toMatchObject({ queued: 0, dropped: 1 });
  });

  test("parses the header list and skips malformed pairs", () => {
    expect(parseHeaders("a=1, b = two ,bad,=x,c=")).toEqual({ a: "1", b: "two" });
  });
});

test("combineObservers calls each present observer", () => {
  const seen: string[] = [];
  const o = combineObservers(
    { started: () => seen.push("a"), finished: () => seen.push("a!") },
    undefined,
    { started: () => seen.push("b"), finished: () => seen.push("b!") },
  );
  o.started({} as never);
  o.finished({} as never, {} as never);
  expect(seen).toEqual(["a", "b", "a!", "b!"]);
});
