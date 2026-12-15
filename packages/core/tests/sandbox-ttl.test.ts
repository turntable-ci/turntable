// #1060: a sandbox reaped at its TTL is named as such, and the log warns two minutes before.
import { expect, test } from "bun:test";
import { INFRA_KINDS, isRetryableInfra, missingToolNotice } from "@turntable/act-runner";
import {
  TTL_WARN_BEFORE_MS,
  armTtlWarning,
  reachedTtl,
  ttlReapOutcome,
  ttlReason,
  ttlWarningLine,
} from "../src/run/sandbox-ttl";

const RAW =
  "Daytona 400 (POST /toolbox/x/process/execute): failed to resolve container IP after 3 attempts: no IP address found. Is the Sandbox started?";

test("an infra_error at the TTL is sandbox_ttl, not the provider's raw error", () => {
  const created = 1_000_000;
  const out = ttlReapOutcome(
    "infra_error",
    { ttlSeconds: 1800, createdAt: created },
    created + 1_805_000,
  );
  expect(out?.infraKind).toBe("sandbox_ttl");
  expect(out?.reason).toStartWith("sandbox_ttl: the sandbox reached its 1800 s limit after 1805 s");
  expect(out?.reason).toContain("split the job");
  expect(out?.reason).toContain("longer TTL");
  expect(out?.reason).not.toContain(RAW);
});

test("the reap mapping leaves other outcomes alone", () => {
  const ttl = { ttlSeconds: 1800, createdAt: 0 };
  expect(ttlReapOutcome("infra_error", ttl, 600_000)).toBeUndefined(); // early failure
  expect(ttlReapOutcome("failure", ttl, 1_900_000)).toBeUndefined(); // a verdict
  expect(ttlReapOutcome("infra_error", undefined, 1_900_000)).toBeUndefined();
  expect(reachedTtl(1800, 0, 1_800_000 - 30_000)).toBe(true); // within the clock slack
  expect(reachedTtl(1800, 0, 1_800_000 - 31_000)).toBe(false);
});

test("the reason keeps the limit even if our clock reads early", () => {
  expect(ttlReason(1800, 0, 1_790_000)).toStartWith(
    "sandbox_ttl: the sandbox reached its 1800 s limit after 1800 s",
  );
});

test("sandbox_ttl is a named kind that is never retried", () => {
  expect(INFRA_KINDS.sandbox_ttl.transient).toBe(false);
  expect(isRetryableInfra("sandbox_ttl", "trusted_pr")).toBe(false);
});

test("the warning is armed at TTL minus 2 minutes with the documented line", () => {
  const lines: string[] = [];
  let delay = -1;
  let fire: (() => void) | undefined;
  const timer = ((fn: () => void, ms: number) => {
    fire = fn;
    delay = ms;
    return { unref() {} };
  }) as unknown as typeof setTimeout;
  armTtlWarning(1800, (l) => lines.push(l), timer);
  expect(delay).toBe(1800_000 - TTL_WARN_BEFORE_MS);
  expect(lines).toEqual([]);
  fire?.();
  expect(lines).toEqual(["[turntable] this sandbox stops in 2 minutes (TTL 1800 s)\n"]);
  expect(ttlWarningLine(900)).toBe("[turntable] this sandbox stops in 2 minutes (TTL 900 s)\n");
});

test("a TTL of 2 minutes or less arms no warning", () => {
  expect(
    armTtlWarning(120, () => {}, (() => ({ unref() {} })) as unknown as typeof setTimeout),
  ).toBeUndefined();
});

// #1061: the missing-tool line names the image and class and says how to fix it.
test("a missing-tool notice names the image and class and the fix", () => {
  const line = missingToolNotice("make", { image: "project-snap", sizeClass: "large" });
  expect(line).toContain("make is not available on the sandbox (image project-snap, class large)");
  expect(line).toContain("Install it in a step, or add it to the snapshot");
  expect(missingToolNotice("make")).toContain("make is not available on this image");
});

// #1060: the ceiling is validated at boot and a class may carry its own TTL.
import { createProvider } from "../src/scheduler/providers";
import { parseSandboxSizes } from "../src/scheduler/sandbox-size";

const boot = (config: Record<string, unknown>) =>
  createProvider("daytona", { apiKeyEnv: "UNUSED_FOR_BUILD", ...config });

test("the provider config validates the ceiling and the default TTL at boot", () => {
  expect(boot({}).info.ttlCeilingSeconds).toBe(1800);
  expect(boot({ ttlCeilingSeconds: 7200 }).info.ttlSeconds).toBe(1800);
  expect(boot({ ttlCeilingSeconds: 7200, ttlSeconds: 3600 }).info.ttlSeconds).toBe(3600);
  expect(() => boot({ ttlCeilingSeconds: 10 })).toThrow("ttlCeilingSeconds");
  expect(() => boot({ ttlCeilingSeconds: 999_999 })).toThrow("ttlCeilingSeconds");
  expect(() => boot({ ttlSeconds: 3600 })).toThrow("ttlSeconds"); // over the default ceiling
});

test("a size class may set providers.daytona.ttlSeconds, 60 to 86400", () => {
  const cfg = (ttl: number) =>
    JSON.stringify({ classes: { rel: { providers: { daytona: { ttlSeconds: ttl } } } } });
  expect(parseSandboxSizes(cfg(3600), "t").classes.rel?.providers?.daytona?.ttlSeconds).toBe(3600);
  expect(() => parseSandboxSizes(cfg(30), "t")).toThrow("ttlSeconds");
  expect(() => parseSandboxSizes(cfg(90_000), "t")).toThrow("ttlSeconds");
});
