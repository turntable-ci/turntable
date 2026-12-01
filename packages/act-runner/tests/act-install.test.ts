import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResponseTooLargeError, SsrfError, TooManyRedirectsError } from "@turntable/net";
import { fetchAct, makeActionFetcher, sha256Hex } from "../src/act-install";
import { PlanError } from "../src/plan";

const sha = "a".repeat(40);
const noSleep = async (): Promise<void> => {};
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function seq(...steps: Array<Response | Error>) {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(url);
    const s = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (s instanceof Error) throw s;
    return s as Response;
  }) as never;
  return { calls, fetch };
}

describe("download retry", () => {
  test("502 then 200 succeeds, sleeping with backoff", async () => {
    const waits: number[] = [];
    const s = seq(new Response("x", { status: 502 }), new Response("ok"));
    const f = makeActionFetcher({ fetch: s.fetch, sleep: async (ms) => void waits.push(ms) });
    expect(new TextDecoder().decode(await f("o/r", sha))).toBe("ok");
    expect(s.calls.length).toBe(2);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
  });
  test("network errors give up after 3 attempts", async () => {
    const s = seq(new Error("reset"));
    const f = makeActionFetcher({ fetch: s.fetch, sleep: noSleep });
    await expect(f("o/r", sha)).rejects.toThrow(/cannot download/);
    expect(s.calls.length).toBe(3);
  });
  test("404 is not retried", async () => {
    const s = seq(new Response("", { status: 404 }));
    const f = makeActionFetcher({ fetch: s.fetch, sleep: noSleep });
    await expect(f("o/r", sha)).rejects.toThrow(/HTTP 404/);
    expect(s.calls.length).toBe(1);
  });
  test("too large and too many redirects are not retried", async () => {
    for (const e of [new ResponseTooLargeError(10), new TooManyRedirectsError(5)]) {
      const s = seq(e);
      const f = makeActionFetcher({ fetch: s.fetch, sleep: noSleep });
      await expect(f("o/r", sha)).rejects.toThrow(/cannot download/);
      expect(s.calls.length).toBe(1);
    }
  });
  test("a 5xx body is cancelled before the retry", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const s = seq(new Response(body, { status: 503 }), new Response("ok"));
    const f = makeActionFetcher({ fetch: s.fetch, sleep: noSleep });
    await f("o/r", sha);
    expect(cancelled).toBe(true);
  });
  test("SsrfError is not retried", async () => {
    const s = seq(new SsrfError("169.254.169.254", "blocked"));
    const f = makeActionFetcher({ fetch: s.fetch, sleep: noSleep });
    await expect(f("o/r", sha)).rejects.toBeInstanceOf(PlanError);
    expect(s.calls.length).toBe(1);
  });
});

describe("fetchAct", () => {
  test("retries a 502 then checks the pin", async () => {
    const body = "act bytes";
    const s = seq(new Response("", { status: 502 }), new Response(body));
    const r = await fetchAct("amd64", {
      fetch: s.fetch,
      sleep: noSleep,
      env: {},
      pinSha256: sha256Hex(enc(body)),
    });
    expect(s.calls.length).toBe(2);
    expect(new TextDecoder().decode(r.bytes)).toBe(body);
  });
  test("checksum mismatch is not retried", async () => {
    const s = seq(new Response("not act"));
    await expect(fetchAct("amd64", { fetch: s.fetch, sleep: noSleep, env: {} })).rejects.toThrow(
      /checksum mismatch/,
    );
    expect(s.calls.length).toBe(1);
  });
  test("a local tarball with the right sha skips the network", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "act-tb-")), "act.tgz");
    writeFileSync(file, "local act");
    const s = seq(new Response("never"));
    const r = await fetchAct("amd64", {
      fetch: s.fetch,
      sleep: noSleep,
      env: { TURNTABLE_ACT_TARBALL: file },
      pinSha256: sha256Hex(enc("local act")),
    });
    expect(s.calls.length).toBe(0);
    expect(new TextDecoder().decode(r.bytes)).toBe("local act");
  });
  test("a local tarball with the wrong sha is rejected, not downloaded", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "act-tb-")), "act.tgz");
    writeFileSync(file, "tampered");
    const s = seq(new Response("never"));
    await expect(
      fetchAct("amd64", { fetch: s.fetch, sleep: noSleep, env: { TURNTABLE_ACT_TARBALL: file } }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(s.calls.length).toBe(0);
  });
  test("a missing local file falls back to download", async () => {
    const s = seq(new Response("nope"));
    await expect(
      fetchAct("amd64", {
        fetch: s.fetch,
        sleep: noSleep,
        env: { TURNTABLE_ACT_TARBALL: "/nonexistent/x" },
      }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(s.calls.length).toBe(1);
  });
});
