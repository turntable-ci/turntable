import { beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { systemOrgId } from "../src/audit/failures";
import type { Db } from "../src/db";
import { SecretStore } from "../src/secrets/store";
import { settingsRegistry } from "../src/settings/definitions";
import { createSettingsRuntime } from "../src/settings/resolve";
import { createTelemetry } from "../src/telemetry/service";
import { seedWorld, type Tenant } from "./ops-helpers";

let db: Db;
let a: Tenant;

beforeEach(async () => {
  ({ db, a } = await seedWorld());
});

type Call = { url: string; headers: Record<string, string>; body: string };
const rig = (env: Record<string, string>, secrets?: SecretStore) => {
  const calls: Call[] = [];
  const t = createTelemetry({
    db,
    settings: createSettingsRuntime(settingsRegistry, env),
    secrets,
    cacheMs: 0,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response("{}");
    }) as never,
    log: () => {},
  });
  const claim = { attempt: { id: a.attemptId }, scope: a.scope } as never;
  return { t, calls, claim };
};
const ON = { TURNTABLE_OTEL_ENABLED: "1", TURNTABLE_OTEL_ENDPOINT: "http://localhost:4318" };

test("off by default: no spans, no TRACEPARENT", async () => {
  const { t, calls, claim } = rig({});
  t.observer.finished(claim, {} as never);
  await Bun.sleep(30);
  await t.exporter.flush();
  expect(calls).toHaveLength(0);
  expect(await t.traceparent(a.runId, a.attemptId)).toBeUndefined();
});

test("enabled: a finished attempt is exported and the job gets a TRACEPARENT", async () => {
  const { t, calls, claim } = rig(ON);
  t.observer.finished(claim, {} as never);
  await Bun.sleep(100);
  await t.exporter.flush();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("http://localhost:4318/v1/traces");
  const spans = JSON.parse(calls[0]!.body).resourceSpans[0].scopeSpans[0].spans;
  expect(spans.some((s: { name: string }) => s.name === "attempt")).toBe(true);
  expect(await t.traceparent(a.runId, a.attemptId)).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
});

test("sample rate 0 exports nothing and marks the TRACEPARENT unsampled", async () => {
  const { t, calls, claim } = rig({ ...ON, TURNTABLE_OTEL_SAMPLE_RATE: "0" });
  t.observer.finished(claim, {} as never);
  await Bun.sleep(50);
  await t.exporter.flush();
  expect(calls).toHaveLength(0);
  expect((await t.traceparent(a.runId, a.attemptId))!.endsWith("-00")).toBe(true);
});

test("the headers come from the named secret in the system org", async () => {
  const store = new SecretStore(db, randomBytes(32));
  const value = `authorization=Bearer ${randomBytes(6).toString("hex")}`;
  await store.set(await systemOrgId(db), "otel-headers", value);
  const { t, calls, claim } = rig({ ...ON, TURNTABLE_OTEL_HEADERS_REF: "otel-headers" }, store);
  t.observer.finished(claim, {} as never);
  await Bun.sleep(100);
  await t.exporter.flush();
  expect(calls[0]!.headers.authorization).toBe(value.slice("authorization=".length));
  // The secret is in the request header only, never in the exported body.
  expect(calls[0]!.body).not.toContain(value.slice(-12));
});
