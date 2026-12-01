import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  drain,
  planJob,
  rebuildArgv,
  resolveActions,
  runJob,
  staticResolver,
  tarDirectory,
} from "@turntable/act-runner";
import { DockerProvider } from "@turntable/provider-docker";
import { SecretRegistry, redactString } from "@turntable/redact";
import { CacheGrants } from "../src/cache/grants";
import { jobCacheProvider } from "../src/cache/job";
import { createCacheService } from "../src/cache/service";
import { FsCacheStore } from "../src/cache/store";
import { createOrg, createProject, createRun, openDatabase, type Run } from "../src/db";
import { startServer } from "../src/server";
import type { TrustClass } from "../src/trust";

// CI only (TT_CACHE_E2E=1): needs Docker, network for the pinned act download and the pinned
// actions/cache, and an image with bash, git, node and tar (node:22-bookworm). Real act runs
// real actions/cache in separate sandboxes against the control-plane cache service, reached the
// way a container reaches the host: host.docker.internal on 0.0.0.0.
//
// actions/cache v4.2.4 (pinned by commit) uses the v1 REST protocol unless
// ACTIONS_CACHE_SERVICE_V2 is set, which act does not set. The v2 tests run actions/cache v6.1.0
// (the latest major, pinned by commit; it runs on node24) with the service's v2 twirp protocol on:
// the job gets ACTIONS_CACHE_SERVICE_V2, ACTIONS_RESULTS_URL and ACTIONS_RUNTIME_TOKEN.
const enabled = process.env.TT_CACHE_E2E === "1";
const IMAGE = process.env.TT_ACT_IMAGE ?? "node:22-bookworm";
const CACHE_ACTION_V1 = "actions/cache@0400d5f644dc74513175e3cd8d07132dd4860809";
const CACHE_ACTION_V2 = "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const IMAGE_V2 = process.env.TT_ACT_IMAGE_V2 ?? "node:24-bookworm";
const tmp = mkdtempSync(join(tmpdir(), "tt-cache-e2e-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// `outside` caches a path under the home directory (#850): actions/cache then tars it with
// `-P -C <workspace>` as a `../../..` path, which validation must resolve against the workspace.
const WORKFLOW = (
  key: string,
  payload: string,
  outside = false,
  CACHE_ACTION = CACHE_ACTION_V1,
): string => `name: cache-e2e
on: [push, pull_request]
jobs:
  save:
    runs-on: ubuntu-latest
    steps:
      - run: mkdir -p cache-dir && echo "${payload}" > cache-dir/file.txt${
        outside
          ? ' && mkdir -p "$HOME/.cache/tt-e2e-outside" && echo "${payload}" > "$HOME/.cache/tt-e2e-outside/file.txt"'
          : ""
      }
      - uses: ${CACHE_ACTION.replace("cache@", "cache/save@")}
        with:
          path: |
            cache-dir${outside ? "\n            ~/.cache/tt-e2e-outside" : ""}
          key: ${key}
  restore:
    runs-on: ubuntu-latest
    steps:
      - id: c
        uses: ${CACHE_ACTION.replace("cache@", "cache/restore@")}
        with:
          path: |
            cache-dir${outside ? "\n            ~/.cache/tt-e2e-outside" : ""}
          key: ${key}
      - run: |
          f=cache-dir/file.txt${outside ? '; [ -f "$HOME/.cache/tt-e2e-outside/file.txt" ] || f=/nonexistent' : ""}
          if [ -f "$f" ]; then echo "restored-file=$(cat "$f")"; else echo "restored-file=none"; fi
`;

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

describe.skipIf(!enabled)("job cache end to end (real act, real actions/cache, docker)", () => {
  let attempt = 0;
  const setup = (async () => {
    const db = openDatabase(":memory:");
    const org = await createOrg(db, { slug: "acme", name: "Acme" });
    const project = await createProject(db, { orgId: org.id }, { slug: "app", name: "App" });
    // The URL a container uses must carry the port the server will listen on, so pick it first.
    const port = await freePort();
    const svc = createCacheService({
      db,
      store: new FsCacheStore(join(tmp, "blobs")),
      grants: new CacheGrants(),
      v2: true,
      orgQuotaBytes: 512 * 1024 ** 2,
      maxEntryBytes: 128 * 1024 ** 2,
      // What a container uses to reach this process (the docker provider maps the name).
      baseUrl: `http://host.docker.internal:${port}`,
    });
    // Bound on all interfaces, as the docs say, so the container can reach it.
    const server = startServer({ port, host: "0.0.0.0", db, cache: svc });
    const scope = { orgId: org.id, projectId: project.id };
    const repo = join(tmp, "repo");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "README.md"), "cache e2e\n");
    const repoTarball = await tarDirectory(repo);
    return { db, svc, server, scope, repoTarball };
  })();

  async function runAs(
    klass: TrustClass,
    ref: { event: string; ref: string; prNumber: number | null },
    jobId: "save" | "restore",
    key: string,
    payload: string,
    outside = false,
    v2 = false,
    home?: string,
  ): Promise<string> {
    const { db, svc, scope, repoTarball } = await setup;
    const yaml = WORKFLOW(key, payload, outside, v2 ? CACHE_ACTION_V2 : CACHE_ACTION_V1);
    const planned = planJob(yaml, jobId, {
      workflowPath: ".github/workflows/cache.yml",
      readFile: () => undefined,
    });
    let plan = await resolveActions(planned, staticResolver({}));
    const run = await createRun(db, scope, {
      workflowPath: ".github/workflows/cache.yml",
      event: ref.event,
      ref: ref.ref,
      sha: "a".repeat(40),
      ...(ref.prNumber === null ? {} : { prNumber: ref.prNumber }),
    });
    const cache = await jobCacheProvider(
      db,
      svc,
    )({
      run: run as Run,
      attemptId: `e2e-${++attempt}`,
      scope,
      klass,
      egress: "open",
    });
    if (!cache) throw new Error("no cache grant");
    plan = rebuildArgv({
      ...plan,
      cacheUrl: cache.url,
      ...(v2 && cache.v2 ? { cacheV2: cache.v2 } : {}),
    });
    const docker = new DockerProvider();
    // A non-root job: every command the runner starts gets HOME set to a user's home, so the
    // runner's probe and act's `<home>/.cache/act` both see it.
    const provider: DockerProvider = home
      ? new Proxy(docker, {
          get(t, k) {
            if (k !== "exec") return Reflect.get(t, k, t);
            return new Proxy(t.exec, {
              get(e, m) {
                if (m !== "start") return Reflect.get(e, m, e);
                return (sb: string, o: Parameters<typeof e.start>[1]) =>
                  e.start(sb, { ...o, argv: ["env", `HOME=${home}`, ...o.argv] });
              },
            });
          },
        })
      : docker;
    const { id } = await provider.create({
      name: `tt-cache-e2e-${jobId}-${attempt}-${Date.now()}`,
      labels: { tt_cache_e2e: jobId },
      image: v2 ? IMAGE_V2 : IMAGE,
      ttlSeconds: 1800,
      network: { egress: "open" },
    });
    try {
      const events: string[] = [];
      const result = await drain(
        runJob(
          provider,
          id,
          plan,
          { repoTarball },
          { timeoutSeconds: 300, onHome: (h) => cache.setHome(h) },
        ),
        (e) => {
          if (e.kind === "log") events.push(new TextDecoder().decode(e.bytes));
          if (e.kind === "act" && e.event.type === "step-end")
            console.log(`[${klass}/${jobId}] step ${e.event.name}: ${e.event.result}`);
        },
      );
      // What the job log holds is this stream after redaction (the runner registers the cache
      // credential with the job's redactor); act itself echoes its arguments.
      const registry = new SecretRegistry();
      registry.register(cache.secret);
      const log = redactString(events.join(""), registry);
      if (result.state !== "success") console.log(JSON.stringify(result), "\n", log);
      expect(result.state).toBe("success");
      expect(log).not.toContain(cache.secret);
      return log;
    } finally {
      cache.release();
      await provider.destroy(id);
    }
  }

  const push = { event: "push", ref: "refs/heads/main", prNumber: null };
  const pr = (n: number) => ({ event: "pull_request", ref: `refs/pull/${n}/merge`, prNumber: n });

  test("a job saves, a second job in another sandbox restores the same key and sees the file", async () => {
    const payload = `payload-${crypto.randomUUID()}`;
    await runAs("protected", push, "save", "e2e-basic", payload);
    const log = await runAs("protected", push, "restore", "e2e-basic", payload);
    expect(log).toContain(`restored-file=${payload}`);
    // And a third job with another key finds nothing.
    const miss = await runAs("protected", push, "restore", "e2e-other-key", payload);
    expect(miss).toContain("restored-file=none");
  }, 900_000);

  test("a path outside the workspace (~/.cache/x) saved in one job is restored in another (#850)", async () => {
    const payload = `payload-${crypto.randomUUID()}`;
    const saved = await runAs("protected", push, "save", "e2e-outside", payload, true);
    expect(saved).not.toContain("Failed to save");
    const log = await runAs("protected", push, "restore", "e2e-outside", payload, true);
    expect(log).toContain(`restored-file=${payload}`);
  }, 900_000);

  test("a path under a non-root HOME is saved in one job and restored in another (#860)", async () => {
    const payload = `payload-${crypto.randomUUID()}`;
    const home = "/tmp/tt-nonroot-home";
    const saved = await runAs("protected", push, "save", "e2e-nonroot", payload, true, false, home);
    expect(saved).not.toContain("Failed to save");
    const log = await runAs(
      "protected",
      push,
      "restore",
      "e2e-nonroot",
      payload,
      true,
      false,
      home,
    );
    expect(log).toContain(`restored-file=${payload}`);
  }, 900_000);

  test("a trusted PR cannot restore a key written only by another PR, and an untrusted PR cannot read protected caches", async () => {
    const payload = `payload-${crypto.randomUUID()}`;
    // PR 1 saves and can restore its own.
    await runAs("trusted_pr", pr(1), "save", "e2e-pr-only", payload);
    expect(await runAs("trusted_pr", pr(1), "restore", "e2e-pr-only", payload)).toContain(
      `restored-file=${payload}`,
    );
    // PR 2 asks for the same key and gets nothing.
    expect(await runAs("trusted_pr", pr(2), "restore", "e2e-pr-only", payload)).toContain(
      "restored-file=none",
    );
    // A trusted PR reads the protected (default branch) cache; an untrusted one does not.
    await runAs("protected", push, "save", "e2e-protected", payload);
    expect(await runAs("trusted_pr", pr(3), "restore", "e2e-protected", payload)).toContain(
      `restored-file=${payload}`,
    );
    expect(await runAs("untrusted_pr", pr(4), "restore", "e2e-protected", payload)).toContain(
      "restored-file=none",
    );
  }, 1_800_000);

  // actions/cache v6.1.0 speaks v2 (twirp + block-blob uploads) to the same service.
  test("v2: a job saves with the twirp protocol, another sandbox restores it, other trust classes do not", async () => {
    const payload = `payload-${crypto.randomUUID()}`;
    const saved = await runAs("protected", push, "save", "e2e-v2", payload, false, true);
    expect(saved).not.toContain("Failed to save");
    const log = await runAs("protected", push, "restore", "e2e-v2", payload, false, true);
    expect(log).toContain(`restored-file=${payload}`);
    expect(
      await runAs("protected", push, "restore", "e2e-v2-none", payload, false, true),
    ).toContain("restored-file=none");
    expect(await runAs("untrusted_pr", pr(5), "restore", "e2e-v2", payload, false, true)).toContain(
      "restored-file=none",
    );
  }, 1_800_000);

  test("v2: a path outside the workspace is saved and restored", async () => {
    const payload = `payload-${crypto.randomUUID()}`;
    await runAs("protected", push, "save", "e2e-v2-outside", payload, true, true);
    const log = await runAs("protected", push, "restore", "e2e-v2-outside", payload, true, true);
    expect(log).toContain(`restored-file=${payload}`);
  }, 900_000);

  afterAll(async () => {
    (await setup).server.stop(true);
  });
});
