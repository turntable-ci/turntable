// The production AttemptRunner: plans the claimed job from the workflow at the run's sha and runs
// it with act in a provider sandbox. It shares executeJob with `turntable run`, so a job behaves
// the same from the CLI and from the worker.
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregateNeed,
  type ActionRefResolver,
  type ActTarball,
  type ActionFetcher,
  githubResolver,
  type JobPlan,
  type NeedResult,
  type NeedStatus,
  PlanError,
  type PlannedJob,
  planJob,
  plannedNoArtifactAccess,
  rebuildArgv,
  splitJob,
  workflowFetchDepthJobs,
  workflowFullHistoryJobs,
  workflowSubmodulesJobs,
  workflowHeadCheckouts,
  type RepoTarball,
  repoTarballBytes,
  type RemoteTarball,
} from "@turntable/act-runner";
import { UPLOAD_GRANT_MS } from "../artifacts/grants";
import type { JobArtifactProvider, JobArtifacts } from "../artifacts/job";
import { CONTROLLER_LOST } from "../db/repos/lease";
import { type AdoptSpec, invalidSpec, parseAdoptSpec } from "./adopt-credentials";
import type { JobCacheProvider } from "../cache/job";
import { egressForRun } from "./egress";
import type { Db, Scope } from "../db";
import {
  effectiveChecksMode,
  effectivePrCodeScanningUpload,
  effectiveResultCache,
  effectiveStepRetry,
} from "../ops/setting-guard";
import { type ShadowHandle, shadowBegin, withShadow } from "../result-cache/shadow";
import { ambientSettings } from "../settings/ambient";
import { resolveSetting, type SettingsRuntime } from "../settings/resolve";
import { publicRepoTtlSetting } from "../settings/definitions";
import { getOrgById, logSize } from "../db/repos/api";
import { finishShadow, getRun, listJobs, listRepos, setRunTree, type Run } from "../db/repos";
import { SecretRegistry } from "@turntable/redact";
import { DEFAULT_IMAGE, executeJob } from "../run/job-exec";
import { prefixedOut } from "../run/prefixed-out";
import { buildActEvent, storedChangedFiles } from "../run/act-event";
import { isApprovalExemptTryRun, isTryRun, patchOf } from "../run/try-run";
import { assertCloneHost, isRepoPart } from "../run/checkout";
import {
  CheckoutAuthError,
  type CheckoutConfig,
  DEFAULT_CHECKOUT_CONFIG,
  limitsFor,
  checkChildTarball,
  runCheckoutChild,
  Semaphore,
  sweepOldCheckouts,
} from "../run/checkout-child";
import { clean, type FetchLimits } from "../run/git-fetch";
import { evictStores, storeDirFor, storedShapes } from "../run/object-store";
import { deliverSubmodules } from "../run/submodule-fetch";
import { scrubToken } from "../run/scrub-token";
import { tarballFileReader } from "../run/tarball-reader";
import { withBlobCheckout } from "../blob/checkout";
import type { BlobBucket } from "../blob/s3";
import { treeScanOutcome } from "./tree-scan-outcome";
import { fetchLimitOutcome } from "./fetch-limit-outcome";
import { effectiveCheckoutLimits } from "../run/checkout-limits";
import { resolvePlanActions } from "../pins";
import { normalizeForgeToken, type ForgeToken } from "../pins/forge-token";
import {
  actionCredentials,
  credentialedReachability,
  credentialedResolver,
  DEFAULT_PUBLIC_STALE_MS,
} from "../pins/action-credentials";
import { githubReachability } from "../pins/reachability";
import { cachedReachability, cachedResolver, type VerdictTtl } from "../pins/verdict-cache";
import { createBackoff, RateLimitedError, type SafeFetch } from "@turntable/net";
import type { ReachabilityChecker } from "../pins/reachability";
import { type RunStore, stepInputOf } from "../run/store";
import { createHash } from "node:crypto";
import { type IssuedJobToken, type JobTokens, SHADOW_LOWERED_NOTICE } from "../github/job-token";
import type { JobOidc } from "../oidc/job-delivery";
import {
  deleteVerdict,
  getActionPolicy,
  getProjectSandboxSettings,
  getVerdict,
  parseTrust,
  putVerdict,
} from "../db/repos";
import { resolveRunnerLabelMaps } from "./runner-labels";
import { realiseSize } from "./realise-size";
import {
  dockerRefusal,
  refusalFor,
  type SandboxSizes,
  sizeFor,
  tenantMapRefusal,
  untrustedForSize,
} from "./sandbox-size";
import { assessJob, lintFailsFor, type TrustClass } from "../trust";
import { appendAudit } from "../db/repos/audit";
import { getSnapshotTools, putSnapshotTools } from "../db/repos/snapshot-tools";
import type { AttemptContext, AttemptOutcome, AttemptRunner } from "./types";

/** The source of a run: a tarball to deliver and the files the planner reads. */
export interface Checkout {
  /** Bytes in memory (a local run), or a file on disk the server scans and uploads as streams. */
  tarball: RepoTarball;
  /**
   * Set when the tarball is in the object store (#911): a fresh presigned URL for it, to hand to a
   * sandbox that can reach the bucket (egress `open`) in place of the bytes.
   */
  remote?(): RemoteTarball;
  /** The checked-out commit's tree sha, when the source knows it (the result cache's key input). */
  treeSha?: string;
  readFile(path: string): string | undefined;
  dispose?(): void;
}

/**
 * What names a repository's object store (#1031): the org, the forge's stable repo id and the
 * trust class the fetching job runs as. A store is one per (org, repo id, class); with any part
 * missing there is no store.
 */
export interface StoreKey {
  orgId: string;
  forgeRepoId: string | null | undefined;
  trust: string | undefined;
}

export interface RepoBinding {
  owner: string;
  repo: string;
  installationId?: string | null | undefined;
  store?: StoreKey | undefined;
}

export interface RepoSource {
  /** Drops what the source keeps and stops its timers (shutdown). */
  close?(): void;
  /** Drops the checkouts kept for a run that has finished (see `sharedCheckout`). */
  forgetRun?(runId: string): void;
  /**
   * Starts the run's first fetch in the background (#857), under the key its first job will join.
   * `opts` are exactly the first job's (limits, keep). A no-op when nothing can be kept, or when
   * enough prefetches are in flight already. Never throws; cancelled by `forgetRun`.
   */
  prefetch?(
    run: Run,
    repo: RepoBinding,
    opts: {
      limits?: Partial<FetchLimits> | undefined;
      keep: () => Promise<boolean>;
      /** A wide delivery to start (a shape the repository's jobs asked for before). */
      fullHistory?: boolean | undefined;
      depth?: number | undefined;
    },
  ): void;
  /** `repo` is undefined for a local run (`turntable run`), which has no bound repo. */
  checkout(
    run: Run,
    repo: RepoBinding | undefined,
    opts?: {
      signal?: AbortSignal | undefined;
      fullHistory?: boolean | undefined;
      /**
       * Deliver this many commits (`fetch-depth: N`, N above 1) and no tags. Absent: one commit,
       * or the full history with `fullHistory`.
       */
      depth?: number | undefined;
      /**
       * Asked when the last holder of a shared checkout lets go: true when later jobs of the run
       * have yet to start, so the checkout is kept for them (see `sharedCheckout`).
       */
      keep?: (() => Promise<boolean>) | undefined;
      /**
       * The size budgets for this checkout's shallow tree (pack, unpacked, tarball), from the
       * project's settings; a full-history delivery multiplies them (see `limitsFor`). Absent:
       * the source's own configuration.
       */
      limits?: Partial<FetchLimits> | undefined;
      /** Also deliver each submodule at its pinned commit (a job's `submodules:` input). */
      submodules?: "true" | "recursive" | undefined;
      /**
       * Whether a same-owner submodule may get an installation token. Only a trusted run does;
       * absent means no, so every submodule is fetched anonymously (a fork PR's token reads only
       * its own repository on GitHub, and an untrusted run must not pull in another private repo).
       */
      submoduleCredentials?: boolean | undefined;
    },
  ): Promise<Checkout>;
}

/**
 * The source of a `turntable run`: the tarball and files already read from the working repo. The
 * workflow file is served from the text read at launch, so every job of the run plans from the
 * same bytes even if the file changes while the run is going.
 */
export function localRepoSource(o: {
  tarball: Uint8Array;
  workflowPath: string;
  workflowYaml: string;
  readFile(path: string): string | undefined;
}): RepoSource {
  return {
    async checkout() {
      return {
        tarball: o.tarball,
        readFile: (p) => (p === o.workflowPath ? o.workflowYaml : o.readFile(p)),
      };
    },
  };
}

/** A remote URL with a user or password in it would be stored in the repo's config. */
export function assertNoCredentials(u: string): void {
  let parsed: URL | undefined;
  try {
    parsed = new URL(u);
  } catch {
    return; // a local path, as tests use
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("the remote URL must not carry credentials");
  }
}

/**
 * Fetches exactly the run's commit from a public repo (see run/git-fetch.ts: git's smart-HTTP
 * protocol at depth 1, every object verified), writes the tree and the `.git` git would have made,
 * and packs them the way `turntable run` does. It runs no `git` or `tar` binary, and it runs in a
 * CHILD process of this same binary (run/checkout-child.ts), because it parses hostile input: one
 * deadline, a memory ceiling where the system can enforce one, at most `concurrency` at a time,
 * and killed when the attempt is cancelled. The child writes the tree and a tarball to a private
 * temporary directory; this process reads workflow files through the safe reader and hands the
 * tarball on.
 */
/** What a checkout's installation token may do: read one repository's contents, nothing more. */
export const CHECKOUT_PERMISSIONS = { contents: "read" } as const;

export function gitRepoSource(
  o: {
    cloneUrl?: (owner: string, repo: string) => string;
    /** Hosts besides github.com a clone URL may name. */
    allowHosts?: readonly string[];
    config?: Partial<CheckoutConfig>;
    /** The program that runs a checkout, default this binary (a test seam). */
    command?: string[];
    /**
     * Where the checkout's working files live: the tree, the tarball and the manifests, owner-only.
     * The server's data directory passes `<data>/tmp`. Default the system temporary directory.
     * Leftovers of an earlier process are swept at start.
     */
    tmpDir?: string;
    /**
     * Mints the token for a repo bound to an App installation: that one repository, `contents:
     * read` and nothing more (CHECKOUT_PERMISSIONS). Absent: every checkout is anonymous.
     */
    installationToken?: (installationId: string, repo: string) => Promise<string>;
    /**
     * One timing line per checkout that got past validation and a slot, success or failure
     * (never a URL, token or error text). A bad binding or an abort while queued logs nothing.
     * A job that reuses a shared checkout logs no timing line of its own, and a fetch cancelled
     * because every waiter left logs "failed after". A throwing sink is ignored. Default silent.
     */
    log?: (message: string) => void;
    /**
     * Where the per-repository object stores live (see run/object-store.ts): the server's data
     * directory passes `<data>/git-store`. Absent: no store, every wide delivery fetches in full.
     */
    storeRoot?: string;
    /**
     * The most bytes all stores may hold together (least recently used store first out). Read
     * again at each sweep, so a setting change applies. 0 removes every idle store.
     */
    storeMaxBytes?: () => number | Promise<number>;
    /** Object store for the tarball (`blob_store=s3`): uploaded once per run, jobs fetch it. */
    blobs?: BlobBucket;
  } = {},
): RepoSource {
  const url = o.cloneUrl ?? ((owner, repo) => `https://github.com/${owner}/${repo}.git`);
  const cfg = { ...DEFAULT_CHECKOUT_CONFIG, ...o.config };
  const turns = new Semaphore(cfg.concurrency);
  // A broken sink must never fail a checkout.
  const say = (message: string): void => {
    try {
      o.log?.(message);
    } catch {
      /* ignored */
    }
  };
  const tmp = o.tmpDir ?? tmpdir();
  let sweepDone: Promise<void> = Promise.resolve();
  if (o.tmpDir) {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    chmodSync(tmp, 0o700);
  }
  // What an earlier process left in the temporary directory is cleared once, at start. A directory
  // that is this server's own holds nothing of a live checkout yet, so everything in it goes.
  // The sweep is awaited by the first checkout and skips anything created after boot.
  if (!sweptDirs.has(tmp)) {
    sweptDirs.add(tmp);
    sweepDone = sweepOldCheckouts(tmp, o.tmpDir ? 0 : undefined, Date.now())
      .then(() => undefined)
      .catch(() => undefined);
  }
  // Before the working files moved under the data directory they went to the system temporary
  // directory: an upgrade leaves old `tt-src-*` entries there. Once, at start, older than an hour
  // (another process on this host may be using the system directory).
  if (o.tmpDir && !sweptDirs.has(tmpdir())) {
    sweptDirs.add(tmpdir());
    const own = sweepDone;
    const legacy = sweepOldCheckouts(tmpdir(), 60 * 60 * 1000, Date.now())
      .then(() => undefined)
      .catch(() => undefined);
    sweepDone = Promise.all([own, legacy]).then(() => undefined);
  }
  // Stores in use by a checkout of this process (never evicted) and the throttle of the sweep.
  const storesInUse = new Set<string>();
  let lastEvict = 0;
  const evictSoon = (force = false): void => {
    if (!o.storeRoot || !o.storeMaxBytes) return;
    if (!force && Date.now() - lastEvict < 60_000) return;
    lastEvict = Date.now();
    const root = o.storeRoot;
    void (async () => {
      const cap = await o.storeMaxBytes!();
      const r = await evictStores(root, cap, storesInUse);
      if (r.removed.length > 0)
        say(`object stores: ${r.before} bytes over a cap of ${cap}, removed ${r.removed.length}`);
    })().catch(() => {});
  };
  if (o.storeRoot) evictSoon(true);
  const storeDirOf = (bound: RepoBinding | undefined): string | undefined =>
    o.storeRoot && bound?.store ? storeDirFor(o.storeRoot, bound.store) : undefined;
  const doCheckout: RepoSource["checkout"] = async (run, bound, opts) => {
    await sweepDone;
    if (!bound) throw new Error("run has no repo binding");
    const { owner, repo } = bound;
    const installationId = bound.installationId ?? undefined;
    if (!isRepoPart(owner) || !isRepoPart(repo) || run.sha === null) {
      throw new Error("run has no sha or the repo binding is not a plain owner/name");
    }
    const sha = run.sha.toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("the run's commit is not a 40 character sha");
    // Like actions/checkout, leave `origin` pointing at the repo, so a step that runs
    // `git fetch origin <sha>` works (it needs egress, and fails closed without it).
    // Never with credentials in the URL.
    const clone = url(owner, repo);
    assertNoCredentials(clone);
    assertCloneHost(clone, o.allowHosts);
    // This checkout's budgets: the project's when the caller resolved them, else the source's.
    const base = { ...cfg.limits, ...opts?.limits };
    const depth = opts?.fullHistory ? undefined : opts?.depth;
    const lim = limitsFor(base, opts?.fullHistory === true || depth !== undefined, cfg.memoryMb);
    const waitStart = Date.now();
    const release = await turns.acquire(opts?.signal);
    const slotMs = Date.now() - waitStart;
    let packMs: number | undefined;
    let submoduleMs: number | undefined;
    let token: string | undefined;
    // Only a wide delivery (full history or depth N) builds on the store.
    let storeDir =
      opts?.fullHistory === true || depth !== undefined ? storeDirOf(bound) : undefined;
    // A cap of 0 keeps no store.
    if (
      storeDir &&
      o.storeMaxBytes &&
      (await Promise.resolve(o.storeMaxBytes()).catch(() => 1)) === 0
    )
      storeDir = undefined;
    if (storeDir) storesInUse.add(storeDir);
    const dir = mkdtempSync(join(tmp, "tt-src-"));
    const out = join(tmp, `tt-src-${crypto.randomUUID()}.tgz`);
    // Removed in the background: a recursive delete of a large tree must not hold the event loop.
    const manifests: string[] = [];
    const cleanup = async (): Promise<void> => {
      await Promise.all([
        rmAsync(dir, { recursive: true, force: true }),
        rmAsync(out, { force: true }),
        ...manifests.map((m) => rmAsync(m, { force: true })),
      ]).catch(() => {});
    };
    try {
      // Minted here, in the parent, just before the child starts (the App's cache keeps it until
      // near expiry). It goes to the child on stdin only.
      if (installationId && o.installationToken) {
        try {
          token = await o.installationToken(installationId, repo);
        } catch (e) {
          throw new Error(
            `could not mint an installation token for the checkout: ${clean(e instanceof Error ? e.message : String(e))}`,
          );
        }
      }
      const startedAt = Date.now();
      const submodules = opts?.submodules;
      const manifest = join(tmp, `tt-src-${crypto.randomUUID()}.json`);
      manifests.push(manifest);
      let res = await runCheckoutChild({
        ...(token ? { token } : {}),
        ...(opts?.fullHistory ? { fullHistory: true } : {}),
        ...(depth !== undefined ? { depth } : {}),
        ...(storeDir ? { storeDir } : {}),
        owner,
        repo,
        sha,
        ...(o.cloneUrl ? { url: clone } : {}),
        dir,
        out,
        // With submodules the main tree is written and listed first; the tarball is made last,
        // over the tree and the modules together.
        ...(submodules ? { stage: "tree" as const, manifest } : {}),
        allowHosts: o.allowHosts ?? [],
        config: { ...cfg, limits: base },
        signal: opts?.signal,
        ...(o.command ? { command: o.command } : {}),
      });
      const fetchMs = Date.now() - startedAt;
      const treeSha = res.tree;
      if (submodules) {
        if (res.sha !== sha)
          throw new Error("the checkout is of a different commit than the one asked for");
        const subStart = Date.now();
        await deliverSubmodules({
          mode: submodules,
          root: dir,
          manifest,
          main: res,
          owner,
          ...(opts?.submoduleCredentials === true
            ? { installationId, mint: o.installationToken }
            : {}),
          cloneUrl: o.cloneUrl,
          allowHosts: o.allowHosts ?? [],
          config: { ...cfg, limits: base },
          ...(opts?.fullHistory ? { fullHistory: true } : {}),
          ...(depth !== undefined ? { depth } : {}),
          startedAt,
          signal: opts?.signal,
          command: o.command,
        });
        submoduleMs = Date.now() - subStart;
        const left = cfg.timeoutMs - (Date.now() - startedAt);
        if (left <= 1000) throw new Error("the checkout took too long");
        const packStart = Date.now();
        res = await runCheckoutChild({
          stage: "pack",
          // The tarball cap is the full-history one when the tree was.
          ...(opts?.fullHistory ? { fullHistory: true } : {}),
          ...(depth !== undefined ? { depth } : {}),
          owner,
          repo,
          sha,
          dir,
          out,
          allowHosts: o.allowHosts ?? [],
          config: { ...cfg, limits: base, timeoutMs: left },
          signal: opts?.signal,
          ...(o.command ? { command: o.command } : {}),
        });
        packMs = Date.now() - packStart;
      }
      // The child is not trusted: what it says it fetched, and the file it wrote, are checked.
      if (res.sha !== sha)
        throw new Error("the checkout is of a different commit than the one asked for");
      const size = await checkChildTarball(out, {
        maxBytes: lim.maxTarballBytes,
        expectBytes: res.tarballBytes,
      });
      chmodSync(out, 0o600);
      // Planned from the bytes that will be delivered, never from the directory the child also
      // wrote. The scan streams the file and records its hash; delivery streams the same file and
      // checks that hash.
      const scanned = await tarballFileReader(out, {
        maxUnpackedBytes: 2 * lim.maxInflatedBytes + 64 * 1024 * 1024,
      });
      if (scanned.bytes !== size)
        throw new Error("the checkout's tarball is not the size the child reported");
      const tarball: RepoTarball = { path: out, bytes: scanned.bytes, sha256: scanned.sha256 };
      const readFile = scanned.readFile;
      // pack is "inline" when the one child call fetched and packed together.
      say(
        `checkout ${owner}/${repo}@${sha.slice(0, 8)}: slot wait ${slotMs}ms, fetch ${fetchMs}ms, ${submoduleMs === undefined ? "" : `submodules ${submoduleMs}ms, `}pack ${packMs === undefined ? "inline" : `${packMs}ms`}, ${scanned.bytes} bytes, total ${Date.now() - waitStart}ms`,
      );
      // The tree is not needed any more. The tarball file is: it goes when the last job that
      // delivers it lets go (`dispose`), and the boot sweep takes it after a crash.
      void Promise.all([
        rmAsync(dir, { recursive: true, force: true }),
        ...manifests.map((m) => rmAsync(m, { force: true })),
      ]).catch(() => {});
      return {
        tarball,
        ...(treeSha ? { treeSha } : {}),
        readFile,
        dispose: () => void rmAsync(out, { force: true }).catch(() => {}),
      };
    } catch (err) {
      say(
        `checkout ${owner}/${repo}@${sha.slice(0, 8)}: failed after ${Date.now() - waitStart}ms (slot wait ${slotMs}ms)`,
      );
      await cleanup();
      if (token && err instanceof Error) err.message = scrubToken(err.message, token);
      throw err;
    } finally {
      release();
      if (storeDir) {
        storesInUse.delete(storeDir);
        evictSoon();
      }
    }
  };
  const shared = sharedCheckout(o.blobs ? withBlobCheckout(doCheckout, o.blobs) : doCheckout, {
    keepMax: cfg.keepMax,
    keepMaxBytes: cfg.keepMaxBytes,
    // Prefetches leave the other slots to jobs that are already claimed.
    maxPrefetch: Math.floor(cfg.concurrency / 2),
  });
  return {
    checkout: shared,
    close: () => shared.close(),
    forgetRun: (runId) => shared.forgetRun(runId),
    prefetch: (run, repo, opts) => {
      shared.prefetch(run, repo, opts);
      // Shapes the repository's jobs asked for before are fetched alongside the first one, so a
      // job that needs more than depth 1 finds its delivery under way instead of starting it
      // after the shallow one is done. Never for a store that does not exist.
      const dir = storeDirOf(repo);
      if (!dir) return;
      for (const shape of storedShapes(dir).slice(0, 1))
        shared.prefetch(run, repo, { ...opts, ...shape });
    },
  };
}

/**
 * Jobs of one run with the same (repo, sha, fetch options) share one fetch: the first call builds
 * the tarball, the rest wait for it and reuse it. The key carries the run id (so never across
 * runs, hence never across trust classes), the repo and installation, the sha, the depth, the
 * submodule options and the budgets. The result is held in memory with a refcount. When the last
 * holder disposes, it is dropped, unless the caller's `keep` says later jobs of the run have yet
 * to start: then it is kept for them, so a fan-out after a first job reuses the fetch. At most
 * `keepMax` kept results exist per source and their tarballs total at most `keepMaxBytes` (the
 * least recently used goes first), none outlives
 * `keepTtlMs`, and each is dropped as soon as a holder finds no job left to start. A failed fetch
 * is never kept. The fetch is cancelled only when every waiter has gone.
 */
export function sharedCheckout(
  inner: RepoSource["checkout"],
  o: {
    keepMax?: number;
    keepMaxBytes?: number;
    keepTtlMs?: number;
    now?: () => number;
    sweepMs?: number;
    /** Prefetches in flight at once (see `prefetch`). Default 1. */
    maxPrefetch?: number;
  } = {},
): RepoSource["checkout"] & {
  close(): void;
  forgetRun(runId: string): void;
  prefetch: NonNullable<RepoSource["prefetch"]>;
} {
  interface Entry {
    runId: string;
    refs: number;
    ctl: AbortController;
    done: Promise<Checkout>;
    settled: boolean;
    /** The tarball's size once fetched. */
    bytes: number;
    /** Started by `prefetch`, which holds one of the refs until the fetch settles. */
    prefetch?: boolean;
    /** When it was last released into the kept set; undefined while held. */
    keptAt?: number | undefined;
    /** The caller's answer to "do later jobs of the run still need this?", re-asked on the sweep. */
    keep?: (() => Promise<boolean>) | undefined;
  }
  const keepMax = o.keepMax ?? DEFAULT_CHECKOUT_CONFIG.keepMax;
  const keepMaxBytes = o.keepMaxBytes ?? DEFAULT_CHECKOUT_CONFIG.keepMaxBytes;
  const keepTtlMs = o.keepTtlMs ?? 3_600_000;
  const now = o.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const drop = (key: string, entry: Entry): void => {
    if (entries.get(key) === entry) entries.delete(key);
    // An unsettled fetch is aborted, but it can still resolve (the child may have exited already),
    // so its tarball file is disposed when it does.
    if (!entry.settled) entry.ctl.abort();
    void entry.done.then(
      (c) => c.dispose?.(),
      () => {},
    );
  };
  // Kept results over the cap or past their age go, oldest release first.
  const trim = (): void => {
    const kept = [...entries].filter(([, e]) => e.refs === 0 && e.keptAt !== undefined);
    for (const [k, e] of kept) if (now() - (e.keptAt as number) > keepTtlMs) drop(k, e);
    const left = [...entries]
      .filter(([, e]) => e.refs === 0 && e.keptAt !== undefined)
      .toSorted((x, y) => (x[1].keptAt as number) - (y[1].keptAt as number));
    const over = left.slice(0, Math.max(0, left.length - keepMax));
    for (const [k, e] of over) drop(k, e);
    // Then by bytes: oldest first until the rest fit.
    let total = 0;
    const rest = left.slice(over.length);
    for (const [, e] of rest) total += e.bytes;
    for (const [k, e] of rest) {
      if (total <= keepMaxBytes) break;
      total -= e.bytes;
      drop(k, e);
    }
  };
  // While anything is kept, a timer enforces the age and the cap, so an idle source frees its
  // memory without waiting for the next checkout call. At most 30 seconds apart, unref'd (it
  // never holds the process open), stopped when nothing is kept and on `close`.
  const sweepMs = Math.min(o.sweepMs ?? 30_000, 30_000);
  let sweeper: ReturnType<typeof setInterval> | undefined;
  // An unjoined prefetch still fetching counts too: the sweep ends it when its run ended elsewhere.
  const unjoined = (e: Entry): boolean => e.prefetch === true && !e.settled && e.refs === 1;
  const hasKept = (): boolean =>
    [...entries.values()].some((e) => (e.refs === 0 && e.keptAt !== undefined) || unjoined(e));
  const stopSweeper = (): void => {
    if (sweeper) clearInterval(sweeper);
    sweeper = undefined;
  };
  // A run can end in another process (a web role, another worker), whose hook never reaches this
  // one. So each sweep asks again whether the run still has jobs to start, and frees the entry
  // when it has none. A failed question keeps the entry; the age cap still bounds it.
  const recheck = (): void => {
    for (const [k, e] of [...entries]) {
      const ask = e.keep;
      if (!ask) continue;
      if (unjoined(e)) {
        // The run may have ended in another process, whose hook never reached this one.
        void ask().then(
          (more) => {
            if (!more && unjoined(e) && entries.get(k) === e) {
              drop(k, e);
              if (!hasKept()) stopSweeper();
            }
          },
          () => {},
        );
        continue;
      }
      if (e.refs !== 0 || e.keptAt === undefined) continue;
      const at = e.keptAt;
      void ask().then(
        (more) => {
          if (!more && e.refs === 0 && e.keptAt === at && entries.get(k) === e) {
            drop(k, e);
            if (!hasKept()) stopSweeper();
          }
        },
        () => {},
      );
    }
  };
  const tick = (): void => {
    recheck();
    trimAndWatch();
  };
  const trimAndWatch = (): void => {
    trim();
    if (!hasKept()) return stopSweeper();
    if (sweeper) return;
    sweeper = setInterval(tick, sweepMs);
    sweeper.unref?.();
  };
  const keyOf = (
    run: Run,
    bound: RepoBinding,
    opts: Parameters<RepoSource["checkout"]>[2],
  ): string =>
    JSON.stringify([
      run.id,
      bound.owner,
      bound.repo,
      bound.installationId ?? null,
      // A job that runs as another trust class never joins a fetch made under this one.
      bound.store?.trust ?? null,
      (run.sha as string).toLowerCase(),
      opts?.fullHistory === true,
      opts?.fullHistory === true ? null : (opts?.depth ?? null),
      opts?.submodules ?? null,
      opts?.submoduleCredentials === true,
      opts?.limits ?? null,
    ]);
  const entryFor = (
    key: string,
    run: Run,
    bound: RepoBinding,
    opts: Parameters<RepoSource["checkout"]>[2],
  ): Entry => {
    const existing = entries.get(key);
    if (existing) return existing;
    const ctl = new AbortController();
    const fresh: Entry = {
      runId: run.id,
      refs: 0,
      ctl,
      settled: false,
      bytes: 0,
      done: inner(run, bound, { ...opts, signal: ctl.signal }),
    };
    fresh.done.then(
      (c) => {
        fresh.settled = true;
        fresh.bytes = repoTarballBytes(c.tarball);
      },
      () => {
        fresh.settled = true;
        if (entries.get(key) === fresh) entries.delete(key);
      },
    );
    entries.set(key, fresh);
    return fresh;
  };
  const releaser = (
    key: string,
    entry: Entry,
    keepAsk: (() => Promise<boolean>) | undefined,
  ): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--entry.refs > 0) return;
      if (!entry.settled || keepMax <= 0 || entry.bytes > keepMaxBytes || !keepAsk)
        return drop(key, entry);
      void (async () => {
        const keep = await keepAsk().catch(() => false);
        // Someone took it while the answer was awaited: they own it now.
        if (entry.refs > 0 || entries.get(key) !== entry) return;
        if (!keep) return drop(key, entry);
        entry.keep = keepAsk;
        entry.keptAt = now();
        trimAndWatch();
      })();
    };
  };
  const maxPrefetch = Math.max(0, o.maxPrefetch ?? 1);
  const prefetch: NonNullable<RepoSource["prefetch"]> = (run, bound, opts) => {
    try {
      if (run.sha === null || keepMax <= 0 || keepMaxBytes <= 0 || maxPrefetch <= 0) return;
      trim();
      const asked = {
        limits: opts.limits,
        keep: opts.keep,
        ...(opts.fullHistory ? { fullHistory: true } : {}),
        ...(!opts.fullHistory && opts.depth !== undefined ? { depth: opts.depth } : {}),
      };
      const key = keyOf(run, bound, asked);
      if (entries.has(key)) return;
      const inFlight = [...entries.values()].filter((e) => e.prefetch && !e.settled).length;
      if (inFlight >= maxPrefetch) return;
      const entry = entryFor(key, run, bound, asked);
      entry.prefetch = true;
      entry.keep = opts.keep;
      entry.refs++;
      trimAndWatch();
      // Held until the fetch settles, then handed to the keep rule like a job's release.
      const release = releaser(key, entry, opts.keep);
      entry.done.then(release, release);
    } catch {
      // a prefetch is an optimisation: it never fails anything
    }
  };
  const fn: RepoSource["checkout"] = async (run, bound, opts) => {
    if (!bound || run.sha === null) return inner(run, bound, opts);
    trim();
    const key = keyOf(run, bound, opts);
    const e = entryFor(key, run, bound, opts);
    const entry = e;
    entry.refs++;
    entry.keptAt = undefined;
    const release = releaser(key, entry, opts?.keep);
    const signal = opts?.signal;
    try {
      const got = await new Promise<Checkout>((resolve, reject) => {
        const onAbort = (): void => reject(new Error("the checkout was cancelled"));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        entry.done
          .then(resolve, reject)
          .finally(() => signal?.removeEventListener("abort", onAbort));
      });
      return { ...got, dispose: release };
    } catch (err) {
      release();
      throw err;
    }
  };
  return Object.assign(fn, {
    prefetch,
    // The run is over: nothing will ask for its kept checkouts again. A held one goes when its
    // holder lets go (its `keep` then finds no job left to start).
    forgetRun: (runId: string): void => {
      for (const [k, e] of [...entries]) {
        if (e.runId !== runId) continue;
        // A prefetch nobody joined is cancelled with the run; one a job holds is the job's.
        if (e.prefetch && !e.settled && e.refs === 1) drop(k, e);
        else if (e.refs === 0 && e.keptAt !== undefined) drop(k, e);
      }
      if (!hasKept()) stopSweeper();
    },
    close: (): void => {
      stopSweeper();
      for (const [k, e] of [...entries]) if (e.refs === 0 && e.keptAt !== undefined) drop(k, e);
    },
  });
}

/**
 * Whether jobs of the run other than this one have yet to start (queued, or waiting on an
 * approval): the answer that keeps a shared checkout for them.
 */
export async function laterJobsPending(
  db: Db,
  scope: Scope,
  runId: string,
  jobId: string,
): Promise<boolean> {
  return (await listJobs(db, scope, runId)).some(
    (j) => j.id !== jobId && (j.state === "queued" || j.state === "awaiting_approval"),
  );
}

/** Whether the run has a job yet to start. The keep rule for a prefetch, which no job owns. */
export async function runHasPendingJobs(db: Db, scope: Scope, runId: string): Promise<boolean> {
  return (await listJobs(db, scope, runId)).some(
    (j) => j.state === "queued" || j.state === "awaiting_approval",
  );
}

/** Trust classes whose first checkout may start before a job is claimed. Anything else waits. */
const PREFETCH_TRUST_CLASSES: ReadonlySet<string> = new Set(["protected", "trusted_pr", "release"]);

/**
 * Starts a new run's first checkout in the background (#857), so the fetch overlaps the queue wait
 * and the sandbox's creation instead of following them. The key is the one the run's first job
 * uses (shallow, no submodules, the project's limits); a job that wants more fetches again. Skips
 * local runs, runs without a sha, and a run that waits for an approval (an untrusted pull request
 * fetches nothing before a human says so). Never throws.
 */
export async function prefetchRunCheckout(o: {
  db: Db;
  source: RepoSource;
  settings?: SettingsRuntime;
  scope: Scope;
  run: Run;
}): Promise<void> {
  try {
    if (!o.source.prefetch) return;
    // The hook sees the run as inserted: read the committed state, which has any hold by now.
    const run = await getRun(o.db, o.scope, o.run.id);
    if (!run || run.local || run.sha === null || run.status !== "queued") return;
    // Fail closed: only a class listed here is fetched for before a job is claimed.
    const klass = parseTrust(run)?.class;
    if (klass === undefined || !PREFETCH_TRUST_CLASSES.has(klass)) return;
    if ((await listJobs(o.db, o.scope, run.id)).some((j) => j.state === "awaiting_approval"))
      return;
    const repo = (await listRepos(o.db, o.scope))[0];
    if (!repo) return;
    const limits = await effectiveCheckoutLimits(
      o.settings ?? ambientSettings(),
      o.db,
      o.scope.orgId,
      run.projectId,
    );
    o.source.prefetch(
      run,
      {
        owner: repo.owner,
        repo: repo.repo,
        installationId: repo.installationId,
        store: { orgId: o.scope.orgId, forgeRepoId: repo.forgeRepoId, trust: klass },
      },
      { ...(limits ? { limits } : {}), keep: () => runHasPendingJobs(o.db, o.scope, run.id) },
    );
  } catch {
    // an optimisation: never fails the run
  }
}

const sweptDirs = new Set<string>();

export type ActRunnerOptions = {
  db: Db;
  source: RepoSource;
  image?: string;
  resolver?: ActionRefResolver;
  egress?: "none" | "open";
  /** Probe each `none` sandbox for a real network path before the job runs (see egress-canary). */
  canary?: boolean;
  timeoutSeconds?: number;
  // Test seams.
  act?: ActTarball;
  fetchAction?: ActionFetcher;
  /** Verifies an action sha belongs to its repo (default: the GitHub API). */
  reachable?: ReachabilityChecker;
  pollMs?: number;
  /**
   * The GitHub credential for resolving and verifying actions (see pins/forge-token). Without it
   * those requests are unauthenticated and hit GitHub's 60-per-hour limit.
   */
  forgeToken?: ForgeToken;
  /** How long one job may wait out GitHub rate limits in total. Default 2 minutes. */
  backoff?: { budgetMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number };
  /** How long action verdicts are remembered (see pins/verdict-cache). */
  verdictTtl?: Partial<VerdictTtl>;
  now?: () => number;
  /** Test seam: the HTTP client for action resolution and reachability (default: safeFetch). */
  fetch?: SafeFetch;
  /** Gives a job its control-plane cache (see cache/job.ts). Absent: jobs keep act's local cache. */
  cache?: JobCacheProvider;
  /** Gives a job its artifact access (see artifacts/job.ts). Absent: the artifact actions fail. */
  artifacts?: JobArtifactProvider;
  /** Sandbox root the job layout is planned under (a fake provider needs a host path). */
  planRoot?: string;
  /** Live terminal output of a job, line by line (`turntable run` prints it with a key prefix). */
  out?: (jobKey: string, text: string) => void;
  /**
   * Gives each job its own GitHub token as GITHUB_TOKEN (see github/job-token): minted at job
   * start for the run's repository with the workflow's declared permissions, capped by the trust
   * class and the App's grant, revoked when the job ends. Absent: jobs get no GITHUB_TOKEN.
   */
  jobTokens?: JobTokens;
  /**
   * The settings layers (env, `turntable.toml`) the project's effective `checks_mode` is read
   * through when a job token is issued. Default: the process's own (`ambientSettings`).
   */
  settings?: SettingsRuntime;
  /**
   * Gives a job that asked for it (`permissions: id-token: write`) GitHub's OIDC request
   * variables, for a class the issuer allows. Behind the secrets proxy only: the request token is
   * a placeholder and the proxy attaches the real credential. Absent: jobs get no OIDC variables.
   */
  jobOidc?: JobOidc;

  /** The operator's map from `runs-on` labels to a sandbox size (see sandbox-size.ts). Absent: the provider's default size. */
  sizes?: SandboxSizes;
  /** This instance's persisted id, put on each sandbox as its owner label (#863). */
  instanceId?: string;
  /** Seconds to wait for a docker-class sandbox's daemon before the job fails as infra. Default 30. */
  dockerWaitSeconds?: number;
};

/** The image act runs a docker-class job in, unless the operator sets `dockerJobImage`. */
export const DEFAULT_DOCKER_JOB_IMAGE = "catthehacker/ubuntu:act-latest";

/** What GITHUB_TOKEN holds inside a job that is behind the secrets proxy. The proxy attaches the real one. */
export const PROXIED_TOKEN_PLACEHOLDER = "turntable-token-is-added-by-the-proxy";

/**
 * The persistence executeJob writes to while a worker runs an attempt. Every write goes through
 * the lease-fenced attempt store. The final state is NOT written here: the scheduler records the
 * outcome (fenced) once the runner returns, so `finishJob` and the run-level calls do nothing.
 */
/**
 * Whether this job's submodules may be fetched with the installation token: only when the class
 * it will run as (the same rule as the job start: the ingest class is a ceiling, the demotion
 * rule only lowers it) is trusted. Anything else, or anything unreadable, is anonymous.
 */
function submoduleCredentialsFor(
  workflowYaml: string,
  dbRun: Run,
  job: { jobKey: string; planned?: string | null },
): boolean {
  const klass = jobTrustClass(workflowYaml, dbRun, job);
  return klass !== undefined && !untrustedForSize(klass, false);
}

/**
 * The class a job will run as (the rule `submoduleCredentialsFor` states), or undefined when it
 * cannot be told. A fetch that builds on a repository's object store keys it with this class, so
 * a job that is demoted never writes to the store of a higher class.
 */
function jobTrustClass(
  workflowYaml: string,
  dbRun: Run,
  job: { jobKey: string; planned?: string | null },
): string | undefined {
  try {
    const pj = job.planned ? (JSON.parse(job.planned) as PlannedJob) : undefined;
    const head = workflowHeadCheckouts(workflowYaml)[pj?.id ?? job.jobKey] ?? [];
    const assessed = assessJob({ event: dbRun.event, ref: dbRun.ref }, head.length > 0);
    return assessed.demotedFrom ? assessed.klass : (parseTrust(dbRun)?.class ?? assessed.klass);
  } catch {
    return undefined;
  }
}

export function workerStore(ctx: AttemptContext): RunStore {
  const unused = (name: string) => async (): Promise<never> => {
    throw new Error(`${name} is not used by the worker`);
  };
  return {
    beginRun: unused("beginRun"),
    createJob: unused("createJob"),
    startAttempt: unused("startAttempt"),
    skipJob: unused("skipJob"),
    cancelQueuedJob: unused("cancelQueuedJob"),
    recordLaunch: async () => {},
    finishRun: async () => {},
    finishJob: async () => {},
    setSandbox: (_id, sandboxId, createdAt, ttlSeconds, imageIdentity) =>
      ctx.store.setExec({
        sandboxId,
        ...(createdAt === undefined ? {} : { sandboxCreatedAt: createdAt }),
        ...(ttlSeconds === undefined ? {} : { sandboxTtlSeconds: ttlSeconds }),
        ...(imageIdentity === undefined ? {} : { sandboxImageIdentity: imageIdentity }),
      }),
    setSandboxDestroyed: (_id, at) => ctx.store.setExec({ sandboxDestroyedAt: at }),
    setExec: (_id, execId) => ctx.store.setExec({ execId }),
    setLateSandbox: (_id, sandboxId, createdAt) =>
      ctx.store.setLateSandbox
        ? ctx.store.setLateSandbox(sandboxId, createdAt)
        : ctx.store.setExec({ sandboxId, sandboxCreatedAt: createdAt }),
    setLateSandboxDestroyed: (_id, sandboxId, at) =>
      ctx.store.setLateSandboxDestroyed
        ? ctx.store.setLateSandboxDestroyed(sandboxId, at)
        : ctx.store.setExec({ sandboxDestroyedAt: at }),
    ...(ctx.store.setCapacityWait
      ? {
          setCapacityWait: (_id: string, event: "start" | "end", at: number) =>
            ctx.store.setCapacityWait!(event, at),
        }
      : {}),
    resetOutput: () => ctx.store.reset(),
    ...(ctx.store.truncate
      ? { truncateOutput: (_id: string, logOffset: number) => ctx.store.truncate!(logOffset) }
      : {}),
    ...(ctx.store.setLogCheckpoint
      ? {
          setLogCheckpoint: (_id: string, execOffset: number, logOffset: number) =>
            ctx.store.setLogCheckpoint!(execOffset, logOffset),
        }
      : {}),
    appendLog: (_id, offset, bytes) => ctx.store.appendLog(offset, bytes),
    addCut: (_id, cut) => ctx.store.addCut(cut),
    recordStep: (_id, step) => {
      const { attemptId: _drop, ...rest } = stepInputOf(ctx.attempt.id, step);
      return ctx.store.recordStep(rest);
    },
  };
}

const safeName = (key: string): string => key.replaceAll(/[^A-Za-z0-9_.-]/g, "_");

/**
 * What the dependents of a job see: for each needed job id, the folded result and outputs of its
 * legs, from the states and outputs stored on the run's job rows.
 */
async function needResultsFor(
  o: ActRunnerOptions,
  ctx: AttemptContext,
  planned: PlannedJob,
): Promise<Record<string, NeedResult>> {
  const siblings = await listJobs(o.db, ctx.scope, ctx.run.id);
  const statusOf = (j: (typeof siblings)[number]): NeedStatus => {
    const p = j.planned ? (JSON.parse(j.planned) as PlannedJob) : undefined;
    return {
      state: j.state as NeedStatus["state"],
      ...(j.outputs ? { outputs: JSON.parse(j.outputs) as Record<string, string> } : {}),
      ...(p?.continueOnError ? { continueOnError: true } : {}),
    };
  };
  return Object.fromEntries(
    planned.needsIds.map((id) => [
      id,
      aggregateNeed(
        siblings
          .filter((j) => j.planned && (JSON.parse(j.planned) as PlannedJob).id === id)
          .map(statusOf),
      ),
    ]),
  );
}

/** What the outer attempt knows that the result cache's shadow record needs (see result-cache/shadow). */
type ShadowSeed = {
  workflowYaml: string;
  needsOutputs: Record<string, Record<string, string>>;
  tree: string | undefined;
  vaultRules: boolean;
  tokenWrite: boolean;
};

/** Builds the runner for the scheduler. Deterministic plan problems are infra_error with a reason. */
/**
 * Registers what must never reach a job log when the blob store is a bucket (#911): the bucket
 * credential from the environment (never given to a sandbox, registered all the same) and a
 * presigned checkout URL with its signature (a short-lived capability).
 */
export function registerBlobSecrets(
  registry: SecretRegistry,
  repoTarball: RepoTarball | RemoteTarball | undefined,
  env: Record<string, string | undefined>,
): void {
  for (const n of ["TURNTABLE_BLOB_S3_ACCESS_KEY_ID", "TURNTABLE_BLOB_S3_SECRET_ACCESS_KEY"]) {
    const v = env[n];
    if (v) registry.register(v);
  }
  if (repoTarball && "url" in repoTarball) {
    if (typeof repoTarball.url === "string") registerBlobUrl(registry, repoTarball.url);
  }
}

function registerBlobUrl(registry: SecretRegistry, url: string): void {
  registry.register(url);
  const sig = new URL(url).searchParams.get("X-Amz-Signature");
  if (sig) registry.register(sig);
}

export function createActRunner(o: ActRunnerOptions): AttemptRunner {
  // Attempts whose sandbox has been handed to `executeJob`, which destroys it however it ends.
  const handedOff = new Set<string>();
  // The control-plane cache grant of each running attempt, to tell it the sandbox's HOME.
  const jobCaches = new Map<string, { setHome(home: string): void; setBase(base: string): void }>();
  const startShadow = async (
    ctx: AttemptContext,
    plan: JobPlan,
    seed: ShadowSeed,
    at: {
      imageName: string | undefined;
      sizeClass: string | undefined;
      klass: string | null | undefined;
    },
  ): Promise<ShadowHandle | undefined> => {
    try {
      if (ctx.run.local || !at.klass) return undefined;
      const rc = await effectiveResultCache(
        o.settings ?? ambientSettings(),
        o.db,
        ctx.scope.orgId,
        ctx.scope.projectId!,
      );
      if (rc.mode !== "shadow") return undefined;
      return await shadowBegin(o.db, {
        scope: ctx.scope,
        mode: "shadow",
        uplift: rc.uplift,
        ttlDays: rc.ttlDays,
        run: {
          id: ctx.run.id,
          event: ctx.run.event,
          sha: ctx.run.sha,
          actor: ctx.run.actor,
          plan: ctx.run.plan,
        },
        job: {
          id: ctx.job.id,
          jobKey: ctx.job.jobKey,
          planned: ctx.job.planned ? (JSON.parse(ctx.job.planned) as PlannedJob) : undefined,
        },
        attempt: { attempt: ctx.attempt.attempt, rerunReason: ctx.attempt.rerunReason },
        klass: at.klass,
        plan,
        workflowYaml: seed.workflowYaml,
        needsOutputs: seed.needsOutputs,
        tree: seed.tree,
        imageName: at.imageName,
        sizeClass: at.sizeClass,
        vaultRules: seed.vaultRules || ctx.proxy?.vaultRules === true,
        tokenWrite: seed.tokenWrite,
        ...(o.now ? { now: o.now } : {}),
      });
    } catch (e) {
      console.warn(`result cache: shadow skipped: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  };

  const run = async (
    ctx: AttemptContext,
    plan: JobPlan,
    repoTarball: RepoTarball | RemoteTarball | undefined,
    githubToken?: string,
    secrets: readonly string[] = [],
    oidc?: { requestUrl: string; requestToken: string },
    /** The job's effective class (after demotion); on a re-attach, the one recorded for the attempt. */
    effectiveClass?: string | null,
    shadowSeed?: ShadowSeed,
  ): Promise<AttemptOutcome> => {
    const registry = ctx.redact ?? new SecretRegistry();
    // A real token in the environment is something the log must never show.
    if (githubToken !== undefined && githubToken !== PROXIED_TOKEN_PLACEHOLDER) {
      registry.register(githubToken);
    }
    // Values that must never reach the job log: act echoes env and URLs when it is verbose.
    for (const v of secrets) registry.register(v);
    // The bucket credential (#911) is never given to a sandbox; it is registered all the same, so
    // it is redacted from any log line it somehow reached.
    registerBlobSecrets(registry, repoTarball, process.env);
    if (repoTarball && "url" in repoTarball) {
      // The URL is minted just before the download; register it then, and say when the job fell
      // back to the server (the egress saving is lost for it).
      const inner = repoTarball;
      repoTarball = {
        ...inner,
        onMint: (u) => registerBlobUrl(registry, u),
        onFallback: (why) =>
          console.warn(
            `checkout bucket download failed for run ${ctx.run.id} job ${ctx.job.jobKey}; delivering from the server: ${why.slice(0, 200)}`,
          ),
      };
    }
    // An adopted attempt behind the proxy (#787): the proxy URL's password is still in the job's
    // environment, and this controller's registry has not seen it (the first one registered it
    // when it created the sandbox).
    if (ctx.resume && ctx.proxy) registry.register(ctx.proxy.credential.password);
    const planned = ctx.job.planned ? (JSON.parse(ctx.job.planned) as PlannedJob) : undefined;
    const untrusted = untrustedForSize(effectiveClass ?? ctx.attempt.trustClass, ctx.run.local);
    // Tenant label maps never apply to an untrusted run (sizeFor ignores labels for it anyway).
    const dockerMode = plan.docker !== undefined;
    // A job routed to the docker class ignores label maps (the operator's `dockerClass` decides).
    const overrides =
      o.sizes && !untrusted && !dockerMode ? await resolveRunnerLabelMaps(o.db, ctx.scope) : [];
    if (dockerMode) {
      // Also on a re-attach: the config or the provider may have changed since the plan was stored.
      const why = dockerRefusal(o.sizes, "needs Docker", {
        untrusted,
        provider: ctx.provider.info,
      });
      if (why) {
        await ctx.store.appendLog(0, new TextEncoder().encode(`${why}\n`));
        o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${why}\n`);
        return { state: "failure", reason: why };
      }
    }
    // A stored tenant entry for a class the org may no longer select (the operator changed
    // `tenantSelectable` or `orgs` after the map was set) fails the job with the reason, before any
    // sandbox exists. It never falls back to the instance map or the default: that would hide
    // size-dependent bugs behind confusing OOMs and timeouts.
    const mapWhy = dockerMode
      ? undefined
      : tenantMapRefusal(o.sizes, planned?.runsOn ?? [], {
          untrusted,
          overrides,
          orgSlug:
            o.sizes && !untrusted ? (await getOrgById(o.db, ctx.scope.orgId))?.slug : undefined,
        });
    if (mapWhy) {
      await ctx.store.appendLog(0, new TextEncoder().encode(`${mapWhy}\n`));
      o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${mapWhy}\n`);
      return { state: "failure", reason: mapWhy };
    }
    const size = sizeFor(o.sizes, planned?.runsOn ?? [], {
      untrusted,
      overrides,
      docker: dockerMode,
    });
    const realised = realiseSize(ctx.provider, size);
    if (!realised.ok) {
      const why = `unsupported: the sandbox provider cannot realise size class ${size.class ?? ""}: ${realised.reason}`;
      await ctx.store.appendLog(0, new TextEncoder().encode(`${why}\n`));
      o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${why}\n`);
      return { state: "failure", reason: why };
    }
    const sink = o.out
      ? prefixedOut((text) => o.out?.(ctx.job.jobKey, text), ctx.job.jobKey)
      : undefined;
    // The project's own snapshot (set by the instance operator) beats the provider's default.
    const { sandboxSnapshot } = await getProjectSandboxSettings(o.db, ctx.scope);
    // Host mode only: the retry wrapper rides the step shim directory (#741).
    // Never in a release-class run: a publish step must not run twice.
    const stepRetry =
      !dockerMode &&
      (effectiveClass ?? ctx.attempt.trustClass) !== "release" &&
      (await effectiveStepRetry(
        o.settings ?? ambientSettings(),
        o.db,
        ctx.scope.orgId,
        ctx.scope.projectId,
      ));
    // The result cache's shadow record (#870): what a lookup would have done. The job runs either way.
    const shadow = shadowSeed
      ? await startShadow(ctx, plan, shadowSeed, {
          imageName: sandboxSnapshot && !dockerMode ? sandboxSnapshot : realised.sandbox?.snapshot,
          sizeClass: size.class,
          klass: effectiveClass ?? ctx.attempt.trustClass,
        })
      : undefined;
    if (size.class) {
      const res = realised.sandbox?.resources ?? size.resources;
      await ctx.store.setExec({
        sandboxClass: size.class,
        ...(res?.cpus === undefined ? {} : { sandboxCpus: res.cpus }),
        ...(res?.memoryMb === undefined ? {} : { sandboxMemoryMb: res.memoryMb }),
        ...(res?.diskGb === undefined ? {} : { sandboxDiskGb: res.diskGb }),
      });
    }
    // Tools on the snapshot are recorded on its first use (#830), for the workflow preview.
    const probedSnapshot =
      sandboxSnapshot && !dockerMode ? sandboxSnapshot : realised.sandbox?.snapshot;
    const toolsKnown = probedSnapshot
      ? await getSnapshotTools(o.db, probedSnapshot).catch(() => [])
      : [];
    // Past the last early exit: from here `executeJob` owns the sandbox and destroys it.
    handedOff.add(ctx.attempt.id);
    const res = await withShadow(shadow, () =>
      executeJob(
        {
          provider: ctx.provider,
          store: workerStore(ctx),
          // Not for a docker-class job: the project's snapshot would replace the one with the daemon.
          ...(sandboxSnapshot && !dockerMode ? { snapshot: sandboxSnapshot } : {}),
          ...(o.dockerWaitSeconds !== undefined ? { dockerWaitSeconds: o.dockerWaitSeconds } : {}),
          ...(probedSnapshot && toolsKnown === undefined && !ctx.resume
            ? {
                toolProbe: {
                  record: (found: readonly string[]) =>
                    putSnapshotTools(o.db, probedSnapshot, found, Date.now()),
                },
              }
            : {}),
          out: sink ? sink.out : () => {},
          registry,
          ...(ctx.proxy ? { proxy: ctx.proxy } : {}),
          ...(realised.sandbox ? { sandbox: realised.sandbox } : {}),
          ...(githubToken !== undefined ? { githubToken } : {}),
          ...(oidc ? { oidc } : {}),
          ...(stepRetry ? { stepRetry: true } : {}),
          // A job holding a minted token, in its environment or behind the proxy, is secret-bearing:
          // an egress canary that cannot verify isolation refuses it instead of letting it run.
          ...(githubToken !== undefined || oidc ? { secretBearing: true } : {}),
          signal: ctx.signal,
          ...(ctx.detach ? { detach: ctx.detach } : {}),
          ...(ctx.track ? { track: ctx.track } : {}),
          ...(ctx.notices ? { notices: ctx.notices } : {}),
          ...(ctx.resume || !repoTarball ? {} : { image: o.image ?? DEFAULT_IMAGE, repoTarball }),
          ...(ctx.resume ? {} : patchOf(ctx.run.plan)),
          // `none` unless this run's plan (from the project's config) or the runner says `open`.
          // `allowlist` has no provider support yet and is refused by withEgressPolicy first.
          egress: egressForRun(ctx.run.plan, o.egress) === "open" ? "open" : "none",
          ...(o.canary ? { canary: true } : {}),
          ...(o.instanceId ? { instanceId: o.instanceId } : {}),
          providerRow: ctx.attempt.provider,
          ...(o.timeoutSeconds !== undefined ? { timeoutSeconds: o.timeoutSeconds } : {}),
          onHome: (home) => jobCaches.get(ctx.attempt.id)?.setHome(home),
          onBase: (base) => jobCaches.get(ctx.attempt.id)?.setBase(base),
          ...(o.act ? { act: o.act } : {}),
          ...(o.fetchAction ? { fetchAction: o.fetchAction } : {}),
          ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
        },
        { runId: ctx.run.id, jobId: ctx.job.id, attemptId: ctx.attempt.id },
        plan,
        // A dead worker's exec: replay it for the real result instead of starting over. The plan
        // says which events are this job's and which outputs to read. The checkpoint, when the
        // attempt has one, keeps the stored log and renders only what follows it (#761).
        ctx.resume
          ? {
              ...ctx.resume,
              ...(ctx.attempt.execLogOffset !== null && ctx.attempt.logCheckpoint !== null
                ? {
                    checkpoint: {
                      execOffset: ctx.attempt.execLogOffset,
                      logOffset: ctx.attempt.logCheckpoint,
                    },
                  }
                : {}),
            }
          : undefined,
      ).finally(() => sink?.flush()),
    );
    return {
      state: res.state,
      ...(res.actExitCode === undefined ? {} : { exitCode: res.actExitCode }),
      reason: res.reason,
      ...(res.outputs ? { outputs: res.outputs } : {}),
      ...(res.infraKind ? { infraKind: res.infraKind } : {}),
      ...(res.errorName ? { errorName: res.errorName } : {}),
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      ...(res.execStarted ? { execStarted: true } : {}),
    };
  };

  /**
   * An attempt that is resumed inherits a sandbox (and its exec) from a dead worker. When it ends
   * before `executeJob` takes over, nothing else would release it until its TTL or the sweeper.
   * This does what a cancel does: stop the exec if it still runs, destroy the sandbox through the
   * provider and record the destroy; plus one job-log line and one audit entry.
   */
  const releaseInherited = async (
    ctx: AttemptContext,
    reason: string,
    logged: () => number,
  ): Promise<void> => {
    const resume = ctx.resume;
    if (!resume) return;
    const { sandboxId, execId } = resume;
    try {
      const st = await ctx.provider.exec.status(sandboxId, execId);
      if (st.state === "running") await ctx.provider.exec.kill(sandboxId, execId, "KILL");
    } catch {
      // destroying the sandbox below ends the exec anyway
    }
    let failure: string | undefined;
    try {
      await ctx.provider.destroy(sandboxId);
    } catch (e) {
      // The sandbox's own TTL or the sweeper ends it; nothing is recorded as destroyed.
      failure = String(e);
    }
    if (failure === undefined) {
      await ctx.store.setExec({ sandboxDestroyedAt: Date.now() }).catch(() => undefined);
    }
    const line =
      failure === undefined
        ? `[turntable] released sandbox ${sandboxId}: ${reason}`
        : `[turntable] could not release sandbox ${sandboxId} (${failure}): ${reason}`;
    await ctx.store
      .appendLog(logged(), new TextEncoder().encode(`${line}\n`))
      .catch(() => undefined);
    o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${line}\n`);
    await appendAudit(o.db, ctx.scope, {
      principalKind: "system",
      principalId: "scheduler",
      op: "sandbox.release_resumed",
      effect: "write",
      outcome: failure === undefined ? "ok" : "error",
      input: {
        sandbox_id: sandboxId,
        attempt_id: ctx.attempt.id,
        job_id: ctx.job.id,
        reason,
        ...(failure === undefined ? {} : { error: failure.slice(0, 200) }),
      },
    }).catch(() => undefined);
  };

  /**
   * Re-attaches an attempt whose credentials the old controller held (#787), after rebuilding
   * each one the stored spec names: the job's GitHub token (re-minted with the permissions it was
   * first minted with, attached by the proxy, which `withSecretsProxy` registered again), its OIDC
   * minter and its artifact grant (the same token, derived again). Any one that cannot be rebuilt
   * ends the attempt as a lost controller, before anything is replayed: a job never runs on
   * without a credential it had.
   */
  const adopted = async (
    ctx: AttemptContext,
    plan: JobPlan,
    spec: AdoptSpec,
  ): Promise<AttemptOutcome> => {
    const lost = (what: string): AttemptOutcome => ({
      state: "infra_error",
      reason: `${CONTROLLER_LOST} (credential not re-established: ${what})`,
    });
    const klass = (ctx.attempt.trustClass ?? undefined) as TrustClass | undefined;
    const egress = egressForRun(ctx.run.plan, o.egress) === "open" ? "open" : "none";
    let issued: IssuedJobToken | undefined;
    let artifacts: JobArtifacts | undefined;
    const revoke = (): void => void issued?.revoke();
    ctx.signal.addEventListener("abort", revoke, { once: true });
    try {
      // A proxied attempt needs the proxy it had: with none here (no secrets proxy on this
      // controller), the job would run on against a dead proxy URL.
      if (spec.proxy && !ctx.proxy) return lost("secrets proxy");
      if (spec.token) {
        if (!o.jobTokens || !ctx.proxy) return lost("GitHub token, no proxy or token issuer");
        try {
          const readOnly =
            (await effectiveChecksMode(
              o.settings ?? ambientSettings(),
              o.db,
              ctx.scope.orgId,
              ctx.scope.projectId,
            )) !== "live";
          issued = await o.jobTokens.reissue({
            installationId: spec.token.installationId,
            repo: spec.token.repo,
            permissions: spec.token.permissions,
            readOnly,
          });
        } catch {
          return lost("GitHub token could not be minted again");
        }
        ctx.proxy.setGithubToken(issued.token);
      }
      if (spec.oidc) {
        if (!o.jobOidc || !ctx.proxy || !klass) return lost("OIDC credential, no proxy or issuer");
        const r = await o.jobOidc.issue({
          orgId: ctx.scope.orgId,
          attemptId: ctx.attempt.id,
          klass,
          planned: ctx.job.planned,
        });
        if ("none" in r) return lost(`OIDC credential, ${r.none}`);
        ctx.proxy.setOidcMinter(r.credentialFor);
      }
      // An upload grant lives UPLOAD_GRANT_MS from issue. One older than that had already expired
      // under the old controller: nothing to restore, the job carries on (a long job is not lost).
      const expired =
        spec.artifact?.mode === "upload" &&
        (o.now?.() ?? Date.now()) - spec.artifact.issuedAt >= UPLOAD_GRANT_MS;
      if (spec.artifact && !expired) {
        if (!o.artifacts || !klass) return lost("artifact credential, no artifact service");
        artifacts = o.artifacts({
          runId: ctx.run.id,
          attemptId: ctx.attempt.id,
          scope: ctx.scope,
          klass,
          egress,
          local: ctx.run.local === true,
          proxyRoute: ctx.proxy?.artifactUpload === true && egress !== "open",
          adopt: spec.artifact,
        });
        if (!artifacts) return lost("artifact credential");
      }
      return await run(
        ctx,
        plan,
        undefined,
        issued ? PROXIED_TOKEN_PLACEHOLDER : undefined,
        artifacts ? [artifacts.token] : [],
        undefined,
        klass,
      );
    } finally {
      artifacts?.release();
      ctx.signal.removeEventListener("abort", revoke);
      // The proxy attached it, the job never held it: revoked however this ends, a hand-off
      // included (the next controller mints its own).
      await issued?.revoke();
    }
  };

  const RESUMED_NO_SPEC = "re-attached without an adoption record";
  const attemptRunner: AttemptRunner = async (ctx) => {
    // A job Turntable cannot run (macOS, Windows, arm without a capable provider, docker,
    // services, ...) fails with its reason. It is never `skipped`: branch protection counts a
    // skipped required check as passing, so a skip would let a PR merge unchecked. The workflow's
    // own false `if:` already skipped it before it got here.
    if (!ctx.resume) {
      const planned0 = ctx.job.planned ? (JSON.parse(ctx.job.planned) as PlannedJob) : undefined;
      const why = refusalFor(planned0, ctx.provider.info.arch);
      if (why) {
        await ctx.store.appendLog(0, new TextEncoder().encode(`${why}\n`));
        o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${why}\n`);
        return { state: "failure", reason: why };
      }
    }
    // Re-attach with the plan stored when the attempt started: no repo fetch, no network.
    if (ctx.resume && ctx.attempt.plan) {
      const plan = JSON.parse(ctx.attempt.plan) as JobPlan;
      const spec = parseAdoptSpec(ctx.attempt.adoptSpec);
      // The release wrapper refuses an unusable spec before this; this is the backstop.
      if (invalidSpec(spec)) return { state: "infra_error", reason: CONTROLLER_LOST };
      // An older attempt (no spec recorded) re-attaches as before.
      // It may hold a proxy or token from before migrations 0056/0058 that no spec describes, so
      // it is marked not adoptable (#783).
      if (!spec) {
        if (ctx.attempt.adoptBlock === null)
          await ctx.store.setExec({ adoptBlock: RESUMED_NO_SPEC });
        return run(ctx, plan, undefined);
      }
      return adopted(ctx, plan, spec);
    }

    // A legacy attempt with no stored plan is re-planned below, which takes a fetch. Mark it not
    // adoptable first: a drain during that window would otherwise hand it off (#783).
    if (ctx.resume && ctx.attempt.adoptBlock === null) {
      await ctx.store.setExec({ adoptBlock: RESUMED_NO_SPEC });
    }
    const { run: dbRun, job } = ctx;
    // A local run reads the working repo it was started from; the rest need a bound repo and sha.
    const repo = dbRun.local ? undefined : (await listRepos(o.db, ctx.scope))[0];
    if (!dbRun.local) {
      if (!repo) return { state: "infra_error", reason: "project has no bound repo to fetch from" };
      if (dbRun.sha === null) return { state: "infra_error", reason: "run has no sha" };
    }

    let checkout: Checkout;
    // A shared checkout is kept past this job while jobs of the run have yet to start (#855).
    const keepForLater = (): Promise<boolean> =>
      laterJobsPending(o.db, ctx.scope, dbRun.id, job.id);
    // The project's checkout budgets (#677), read once for both fetches of this job.
    const checkoutLimits =
      repo && !dbRun.local
        ? await effectiveCheckoutLimits(
            o.settings ?? ambientSettings(),
            o.db,
            ctx.scope.orgId,
            ctx.scope.projectId,
          )
        : undefined;
    try {
      checkout = await o.source.checkout(
        dbRun,
        repo
          ? {
              owner: repo.owner,
              repo: repo.repo,
              installationId: repo.installationId,
              // The key the run's prefetch used, so this call joins it.
              store: {
                orgId: ctx.scope.orgId,
                forgeRepoId: repo.forgeRepoId,
                trust: parseTrust(dbRun)?.class,
              },
            }
          : undefined,
        {
          signal: ctx.signal,
          ...(checkoutLimits ? { limits: checkoutLimits } : {}),
          keep: keepForLater,
        },
      );
    } catch (e) {
      // A refused credential is not transient: its own kind, so it is never retried.
      if (e instanceof CheckoutAuthError)
        return { state: "infra_error", infraKind: "checkout_auth_failed", reason: e.message };
      const scan = treeScanOutcome(e) ?? fetchLimitOutcome(e);
      if (scan) {
        await ctx.store.appendLog(0, new TextEncoder().encode(scan.logLine));
        o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${scan.logLine}`);
        return scan.outcome;
      }
      throw e;
    }
    try {
      const workflowYaml = checkout.readFile(dbRun.workflowPath);
      if (workflowYaml === undefined) {
        return {
          state: "infra_error",
          reason: `workflow ${dbRun.workflowPath} not found at ${dbRun.sha}`,
        };
      }
      // Depth 1 is the default. Only a job whose checkout asks for more (fetch-depth 0, a depth
      // above 1, fetch-tags) gets the full history, the tags and the default branch: the commit is
      // fetched again that way, and fails with the reason when the repository is over the caps.
      if (repo && !dbRun.local) {
        let wantsFull = false;
        let wantsDepth: number | undefined;
        let wantsSubmodules: "true" | "recursive" | undefined;
        try {
          const pj = job.planned ? (JSON.parse(job.planned) as PlannedJob) : undefined;
          const id = pj?.id ?? job.jobKey;
          wantsFull = workflowFullHistoryJobs(workflowYaml, dbRun.sha ?? undefined)[id] === true;
          wantsDepth = workflowFetchDepthJobs(workflowYaml, dbRun.sha ?? undefined)[id];
          // `submodules: true|recursive` (the default is false): the modules at their pinned
          // commits are delivered too, under the checkout's own limits and rules.
          wantsSubmodules = workflowSubmodulesJobs(workflowYaml)[id];
        } catch {
          // a workflow that does not parse fails in the planner below, with its own reason
        }
        if (wantsFull || wantsDepth !== undefined || wantsSubmodules) {
          checkout.dispose?.();
          try {
            checkout = await o.source.checkout(
              dbRun,
              {
                owner: repo.owner,
                repo: repo.repo,
                installationId: repo.installationId,
                // Keyed by the class this job runs as: never a store of a higher class.
                store: {
                  orgId: ctx.scope.orgId,
                  forgeRepoId: repo.forgeRepoId,
                  trust: jobTrustClass(workflowYaml, dbRun, job),
                },
              },
              {
                signal: ctx.signal,
                ...(checkoutLimits ? { limits: checkoutLimits } : {}),
                keep: keepForLater,
                ...(wantsFull ? { fullHistory: true } : {}),
                ...(wantsDepth !== undefined && !wantsFull ? { depth: wantsDepth } : {}),
                ...(wantsSubmodules
                  ? {
                      submodules: wantsSubmodules,
                      submoduleCredentials: submoduleCredentialsFor(workflowYaml, dbRun, job),
                    }
                  : {}),
              },
            );
          } catch (e) {
            if (e instanceof CheckoutAuthError)
              return { state: "infra_error", infraKind: "checkout_auth_failed", reason: e.message };
            const scan = treeScanOutcome(e) ?? fetchLimitOutcome(e);
            if (scan) {
              await ctx.store.appendLog(0, new TextEncoder().encode(scan.logLine));
              o.out?.(ctx.job.jobKey, `[${ctx.job.jobKey}] ${scan.logLine}`);
              return scan.outcome;
            }
            return {
              state: "infra_error",
              infraKind: "checkout_fetch_failed",
              reason: `checkout: ${clean(e instanceof Error ? e.message : String(e), 400)}`,
            };
          }
        }
      }
      // The commit's tree, for `green_via` (#899). Best effort: a failed write never fails the job.
      // A try run is the base plus an unreviewed patch, so its tree proves nothing (#737).
      if (checkout.treeSha && !dbRun.local && !isTryRun(dbRun.plan))
        await setRunTree(o.db, ctx.scope, dbRun.id, checkout.treeSha).catch(() => {});
      // An untrusted run starts only with an approval bound to this exact sha and workflow. The
      // approval op checks the same thing; this is the backstop for a run that got here some
      // other way (a bug, a hand-edited database), and for a workflow that is not the one read.
      const stored = parseTrust(dbRun);
      // The one exception: a patch try run whose project policy let it start with no approval
      // (`untrusted_run_approval` allowed this caller; decided at creation, see
      // poll/try-patch.ts). A held try run needs the approval like any untrusted run.
      if (stored?.class === "untrusted_pr" && !isApprovalExemptTryRun(dbRun.plan)) {
        const approval = dbRun.approval
          ? (JSON.parse(dbRun.approval) as { head_sha?: string; workflow_hash?: string })
          : undefined;
        const hash = createHash("sha256").update(workflowYaml).digest("hex");
        if (!approval) return { state: "infra_error", reason: "untrusted run has no approval" };
        if (
          approval.head_sha !== dbRun.sha?.toLowerCase() ||
          approval.workflow_hash !== hash ||
          stored.workflowHash !== hash
        ) {
          return {
            state: "infra_error",
            reason: "approval does not match this run's sha and workflow",
          };
        }
      }
      let plan: JobPlan;
      let jobKlass: TrustClass | undefined;
      let needsOutputs: Record<string, Record<string, string>> = {};
      try {
        const root = o.planRoot ? { root: o.planRoot } : {};
        const planned = job.planned ? (JSON.parse(job.planned) as PlannedJob) : undefined;
        // The class this job runs as: the demotion rule applies before anything starts, and
        // protected and release runs fail lint instead of warning.
        const headCheckouts = workflowHeadCheckouts(workflowYaml)[planned?.id ?? job.jobKey] ?? [];
        const assessed = assessJob(
          { event: dbRun.event, ref: dbRun.ref },
          headCheckouts.length > 0,
        );
        // The class decided at ingest from forge facts is a ceiling: the demotion rule may lower
        // it, nothing recomputed here may raise it. A run with no decision (local, older) is
        // assessed from its event and ref alone, as before.
        const klass: TrustClass = assessed.demotedFrom
          ? assessed.klass
          : ((stored?.class as TrustClass | undefined) ?? assessed.klass);
        // Recorded before anything starts: the secrets vault decides from this and nothing else.
        jobKlass = klass;
        await ctx.store.setTrustClass(klass);
        const failOnLint = lintFailsFor(klass);
        // A job with `services:` or `container:` runs in act's container mode on the docker class,
        // or fails here with the reason. Every other job is untouched.
        let docker: { image: string } | undefined;
        if (planned?.needsDocker !== undefined) {
          const why = dockerRefusal(o.sizes, planned.needsDocker, {
            untrusted: untrustedForSize(klass, dbRun.local),
            provider: ctx.provider.info,
          });
          if (why) {
            await ctx.store.appendLog(0, new TextEncoder().encode(`${why}\n`));
            o.out?.(job.jobKey, `[${job.jobKey}] ${why}\n`);
            return { state: "failure", reason: why };
          }
          docker = { image: o.sizes?.dockerJobImage ?? DEFAULT_DOCKER_JOB_IMAGE };
        }
        const needResults = planned ? await needResultsFor(o, ctx, planned) : {};
        needsOutputs = Object.fromEntries(
          Object.entries(needResults).map(([id, r]) => [id, { ...(r.outputs ?? {}) }]),
        );
        const jobPlan = planned
          ? // A whole-workflow job: a generated single-job workflow whose stub need jobs carry the
            // real results and outputs of its dependencies.
            planJob(
              splitJob(workflowYaml, planned, needResults, {
                event: dbRun.event,
                ...root,
              }),
              planned.id,
              {
                workflowPath: `.turntable/jobs/${safeName(planned.key)}.yml`,
                event: dbRun.event,
                readFile: checkout.readFile,
                split: true,
                failedStubs: Object.entries(needResults)
                  .filter(([, r]) => r.result === "failure" || r.result === "cancelled")
                  .map(([id]) => id),
                failOnLint,
                ...(planned.vars ? { vars: planned.vars } : {}),
                ...(docker ? { docker } : {}),
                eventPayload: buildActEvent(dbRun),
                changedFiles: storedChangedFiles(dbRun.plan),
                ...(dbRun.ref ? { ref: dbRun.ref } : {}),
                ...root,
              },
            )
          : planJob(workflowYaml, job.jobKey, {
              workflowPath: dbRun.workflowPath,
              event: dbRun.event,
              readFile: checkout.readFile,
              failOnLint,
              eventPayload: buildActEvent(dbRun),
              changedFiles: storedChangedFiles(dbRun.plan),
              ...(dbRun.ref ? { ref: dbRun.ref } : {}),
              ...root,
            });
        // The run's own GitHub credential (never an unauthenticated 60-per-hour budget when one
        // exists), a rate-limit wait shared by everything this job fetches, and verdicts kept in
        // the database so a restart or a parallel job does not ask again.
        const cred = normalizeForgeToken(await o.forgeToken?.({ run: dbRun, scope: ctx.scope }));
        const token = cred?.token;
        const backoff = createBackoff({
          ...o.backoff,
          onWait: (ms, why) =>
            o.out?.(
              job.jobKey,
              `[${job.jobKey}] waiting ${Math.ceil(ms / 1000)}s for GitHub's rate limit (${why})\n`,
            ),
        });
        const cacheOpts = {
          db: o.db,
          scope: ctx.scope,
          ...(o.verdictTtl ? { ttl: o.verdictTtl } : {}),
          ...(o.now ? { now: o.now } : {}),
        };
        // The credential is for the run's own repo and the org's allowlisted owners only, and
        // never for an untrusted run (see pins/action-credentials); every other action is
        // resolved anonymously, so a private repo a workflow names just looks not found.
        const policy = await getActionPolicy(o.db, ctx.scope);
        const publicTtlHours = Number(
          (await resolveSetting(o.settings ?? ambientSettings(), o.db, publicRepoTtlSetting.key))
            .value,
        );
        const creds = actionCredentials({
          token,
          ownRepo: dbRun.repo,
          allowedOwners: policy.allowedOwners,
          // A local run is the operator's own checkout: trusted, whatever event it simulates.
          untrusted: klass === "untrusted_pr" && !dbRun.local,
          local: dbRun.local,
          publicActions: cred?.publicActions === true,
          publicTtlMs: publicTtlHours * 3_600_000,
          now: o.now ?? Date.now,
          onStalePublic: (repo, ageMs, why) =>
            o.out?.(
              job.jobKey,
              `[${job.jobKey}] could not confirm ${repo} is public (${why}); using the answer from ${Math.round(ageMs / 3_600_000)}h ago\n`,
            ),
          publicCache: {
            get: async (repo) => {
              const hit = await getVerdict(
                o.db,
                ctx.scope,
                { kind: "public", repo },
                DEFAULT_PUBLIC_STALE_MS,
                o.now?.() ?? Date.now(),
              );
              return hit?.verdict === true ? { checkedAt: hit.checkedAt } : undefined;
            },
            drop: (repo) => deleteVerdict(o.db, ctx.scope, { kind: "public", repo }),
            put: (repo) =>
              putVerdict(
                o.db,
                ctx.scope,
                { kind: "public", repo, sha: "", verdict: true },
                { now: o.now?.() ?? Date.now() },
              ),
          },
          backoff,
          ...(o.fetch ? { fetch: o.fetch } : {}),
        });
        const fetchOpt = o.fetch ? { fetch: o.fetch } : {};
        plan = await resolvePlanActions(jobPlan, {
          db: o.db,
          scope: ctx.scope,
          klass,
          // The credential and privacy decision is OUTSIDE the cache, so a cache hit can never
          // skip it, and verdicts learned with a token are kept apart from anonymous ones.
          base:
            o.resolver ??
            credentialedResolver(creds, (tk) =>
              cachedResolver({
                ...cacheOpts,
                credentialed: tk !== undefined,
                base: githubResolver(tk, { backoff, ...fetchOpt }),
              }),
            ),
          readFile: checkout.readFile,
          reachable:
            o.reachable ??
            credentialedReachability(creds, (tk) =>
              cachedReachability({
                ...cacheOpts,
                credentialed: tk !== undefined,
                base: githubReachability({ ...(tk ? { token: tk } : {}), backoff, ...fetchOpt }),
              }),
            ),
          ...(o.fetchAction ? { fetchTarball: o.fetchAction } : {}),
          warn: (m) => console.warn(`action pins: ${m}`),
        });
      } catch (err) {
        if (err instanceof PlanError) {
          // A plan rejection (policy, moved tag, unpinned or unreachable action, unsupported
          // feature) is deterministic and the user can act on it: a failure, never retried.
          // infra_error stays for transient causes (a resolver network error, a provider down).
          const msg = `${err.feature === "lint" ? "lint" : "policy"}: ${err.message}`;
          // Shown where the job's log would be, not only as the attempt's reason.
          await ctx.store.appendLog(0, new TextEncoder().encode(`${msg}\n`));
          o.out?.(job.jobKey, `[${job.jobKey}] ${msg}\n`);
          return { state: "failure", reason: msg };
        }
        // GitHub's limit outlasted this job's wait budget: nothing ran, so requeue the attempt
        // (once, after the reset) instead of failing the job (#621).
        const limited = rateLimitOf(err);
        if (limited) {
          const msg = err instanceof Error ? err.message : String(err);
          await ctx.store.appendLog(0, new TextEncoder().encode(`${msg}\n`));
          return {
            state: "infra_error",
            infraKind: "github_rate_limited",
            reason: msg,
            ...(limited.waitMs !== undefined ? { retryAfterMs: limited.waitMs } : {}),
          };
        }
        throw err;
      }
      // Stored before anything runs: a re-attach after a restart then needs no repo.
      await ctx.store.setPlan(JSON.stringify(plan));
      if (ctx.resume) {
        // A legacy attempt with no stored plan: it was just re-planned; replay its exec. Its
        // adoption block was written before the fetch.
        return run(ctx, plan, undefined);
      }
      // The job's own GitHub token, minted now that the job is known and revoked however it ends.
      // Only when the capped permissions need one (a write scope or a read beyond contents): a
      // public repo's job that needs nothing beyond contents read gets none, and stays as it was.
      let issued: IssuedJobToken | undefined;
      let githubToken: string | undefined;
      const notices: string[] = [...(ctx.notices ?? [])];
      // The proxy is used for the project's vault rules, or because a token needs holding.
      let useProxy = ctx.proxy?.vaultRules === true;
      if (o.jobTokens && repo?.installationId && jobKlass) {
        const plannedJob = job.planned ? (JSON.parse(job.planned) as PlannedJob) : undefined;
        // Behind the proxy the job holds a placeholder. Without it the real token goes in the
        // environment, and only for a class that may hold credentials.
        const envOk = jobKlass === "protected" || jobKlass === "release";
        if (ctx.proxy || envOk) {
          try {
            // Read now, at issue time: a project that is not live never holds a write token.
            const readOnly =
              (await effectiveChecksMode(
                o.settings ?? ambientSettings(),
                o.db,
                ctx.scope.orgId,
                ctx.scope.projectId,
              )) !== "live";
            const codeScanningUpload =
              jobKlass === "trusted_pr" &&
              (await effectivePrCodeScanningUpload(
                o.settings ?? ambientSettings(),
                o.db,
                ctx.scope.orgId,
                ctx.scope.projectId,
              ));
            const r = await o.jobTokens.issue({
              readOnly,
              codeScanningUpload,
              installationId: repo.installationId,
              owner: repo.owner,
              repo: repo.repo,
              klass: jobKlass,
              workflowYaml,
              jobId: plannedJob?.id ?? job.jobKey,
            });
            if ("none" in r) {
              notices.push(`[turntable] GITHUB_TOKEN is not set (${r.none})`);
              if (r.lowered) notices.push(`[turntable] ${SHADOW_LOWERED_NOTICE}`);
            } else if (egressForRun(ctx.run.plan, o.egress) === "open") {
              // A job holding a token never runs with open egress.
              await r.revoke();
              // The workflow's own request cannot be met under this run's egress policy: a
              // failure with the reason, not an infra error (nothing broke on our side). The
              // token is never widened or the egress opened to make it run.
              const why = `this job needs a GitHub token (a write permission, or a private repository), and a job with a token cannot run with open egress${r.needs.length > 0 ? ` (it needs: ${r.needs.join(", ")})` : ""}`;
              await ctx.store.appendLog(0, new TextEncoder().encode(`${why}\n`));
              o.out?.(job.jobKey, `[${job.jobKey}] ${why}\n`);
              return { state: "failure", reason: why };
            } else {
              issued = r;
              if (ctx.proxy) {
                ctx.proxy.setGithubToken(r.token);
                githubToken = PROXIED_TOKEN_PLACEHOLDER;
                useProxy = true;
              } else {
                githubToken = r.token;
              }
              const perms = Object.entries(r.permissions)
                .map(([k, v]) => `${k}:${v}`)
                .join(", ");
              notices.push(
                `[turntable] GITHUB_TOKEN for ${repo.owner}/${repo.repo}: ${perms} (${ctx.proxy ? "added by the proxy" : "in the environment"}), revoked when the job ends`,
                ...r.notes.map((n) => `[turntable] GITHUB_TOKEN: ${n}`),
                ...(r.lowered ? [`[turntable] ${SHADOW_LOWERED_NOTICE}`] : []),
              );
            }
          } catch (err) {
            // The job runs without a token rather than not at all; its log says so.
            notices.push(
              "[turntable] GITHUB_TOKEN is not available: the installation token could not be minted",
            );
            console.warn(
              `job token for ${repo.owner}/${repo.repo}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
      if (o.jobTokens && repo?.installationId && jobKlass && !ctx.proxy && !issued) {
        if (jobKlass !== "protected" && jobKlass !== "release") {
          notices.push(
            "[turntable] GITHUB_TOKEN is not set (this class may not hold a token, and no secrets proxy is running to attach one)",
          );
        }
      }
      // The job's OIDC request variables, when it asked and its class may mint. Only behind the
      // proxy, which holds the credential; a job with no proxy gets nothing and the log says so.
      let oidcVars: { requestUrl: string; requestToken: string } | undefined;
      if (o.jobOidc && jobKlass) {
        const r = await o.jobOidc.issue({
          orgId: ctx.scope.orgId,
          attemptId: ctx.attempt.id,
          klass: jobKlass,
          planned: job.planned,
        });
        if ("none" in r) {
          // Silent when the job never asked: most jobs do not.
          if (r.none !== "the job did not ask for it")
            notices.push(`[turntable] ACTIONS_ID_TOKEN_REQUEST_URL is not set (${r.none})`);
        } else if (!ctx.proxy) {
          notices.push(
            "[turntable] ACTIONS_ID_TOKEN_REQUEST_URL is not set (no secrets proxy is running to attach the credential)",
          );
        } else if (egressForRun(ctx.run.plan, o.egress) === "open") {
          return {
            state: "infra_error",
            reason:
              "this job asked for an OIDC identity token, and a job that can mint one cannot run with open egress",
          };
        } else {
          ctx.proxy.setOidcMinter(r.credentialFor);
          oidcVars = { requestUrl: r.requestUrl, requestToken: r.requestToken };
          useProxy = true;
          notices.push(
            "[turntable] ID token: ACTIONS_ID_TOKEN_REQUEST_URL points at this org's issuer, the credential is added by the proxy",
          );
        }
      }
      // A job with no network of its own that uploads artifacts reaches the artifact service
      // through the proxy, which lets it through to the upload endpoints and nothing else; the
      // credential it holds there is upload-only. With open egress it reaches the service itself.
      const artifactsViaProxy =
        ctx.proxy?.artifactUpload === true && egressForRun(ctx.run.plan, o.egress) !== "open";
      if (artifactsViaProxy) useProxy = true;
      // A job that uses none of vault rules, a token or an artifact upload is not proxied, and
      // its egress is unchanged.
      const { proxy: access, ...rest } = ctx;
      const jobCtx: AttemptContext = {
        ...rest,
        notices,
        ...(useProxy && access ? { proxy: access } : {}),
      };
      const revoke = (): void => void issued?.revoke();
      ctx.signal.addEventListener("abort", revoke, { once: true });
      // The job's control-plane cache, if configured and reachable. The URL carries a credential
      // that lasts as long as this attempt, so it is added now (after the plan was stored) and
      // revoked when the run ends, however it ends.
      const jobCache =
        o.cache && jobKlass
          ? await o.cache({
              run: dbRun,
              attemptId: ctx.attempt.id,
              scope: ctx.scope,
              klass: jobKlass,
              egress: egressForRun(ctx.run.plan, o.egress) === "open" ? "open" : "none",
            })
          : undefined;
      // Likewise the artifact credential (ACTIONS_RUNTIME_TOKEN), for upload and download-artifact.
      // Only a job that can use artifacts gets one (a plan with no artifact step and no local
      // action says it cannot), so an ordinary job stays adoptable (#761).
      const jobArtifacts =
        o.artifacts && jobKlass && !plannedNoArtifactAccess(ctx.job.planned)
          ? o.artifacts({
              runId: dbRun.id,
              attemptId: ctx.attempt.id,
              scope: ctx.scope,
              klass: jobKlass,
              egress: egressForRun(ctx.run.plan, o.egress) === "open" ? "open" : "none",
              local: dbRun.local === true,
              proxyRoute: artifactsViaProxy,
            })
          : undefined;
      // Whether another controller may re-attach to this job (#761, #787), recorded before its
      // exec starts, with what it needs to rebuild the job's credentials (no secret in it):
      // - behind the proxy, the proxy's spec (its credential and CA are derived from the master
      //   key, so the next controller registers the same ones), plus the GitHub token's
      //   permissions (it is minted again) and whether it had an OIDC minter;
      // - an artifact grant, its spec (derived the same way).
      // Not adoptable: a release-class job (its release-lane credential is not ours to rebuild);
      // a job holding a GitHub token in its own environment (no proxy: the adopter could not
      // rebuild its redaction set); a proxy or artifact service with no master key to derive from.
      // The cache grant is in memory too, but a job that loses it only loses its cache.
      const proxied = useProxy && access ? access : undefined;
      const adoptBlock =
        jobKlass === "release"
          ? "release lane"
          : issued && !proxied
            ? "job token"
            : proxied && !proxied.adopt
              ? "secrets proxy"
              : jobArtifacts && !jobArtifacts.adopt
                ? "artifact credential"
                : null;
      const adoptSpec: AdoptSpec = {
        v: 1,
        ...(proxied?.adopt ? { proxy: proxied.adopt } : {}),
        ...(issued && proxied && repo?.installationId
          ? {
              token: {
                installationId: repo.installationId,
                owner: repo.owner,
                repo: repo.repo,
                permissions: { ...issued.permissions },
              },
            }
          : {}),
        ...(oidcVars && proxied ? { oidc: true as const } : {}),
        ...(jobArtifacts?.adopt ? { artifact: jobArtifacts.adopt } : {}),
      };
      await ctx.store.setExec({
        adoptBlock,
        adoptSpec: adoptBlock === null ? JSON.stringify(adoptSpec) : null,
      });
      if (jobCache) jobCaches.set(ctx.attempt.id, jobCache);
      try {
        return await run(
          jobCtx,
          jobCache || jobArtifacts
            ? rebuildArgv({
                ...plan,
                ...(jobCache ? { cacheUrl: jobCache.url } : {}),
                ...(jobCache?.v2 ? { cacheV2: jobCache.v2 } : {}),
                ...(jobArtifacts
                  ? {
                      artifacts: { resultsUrl: jobArtifacts.resultsUrl, token: jobArtifacts.token },
                    }
                  : {}),
              })
            : plan,
          // The bucket's presigned URL replaces the bytes only for a sandbox that can reach it.
          (checkout.remote && egressForRun(ctx.run.plan, o.egress) === "open"
            ? checkout.remote()
            : undefined) ?? checkout.tarball,
          githubToken,
          [...(jobCache ? [jobCache.secret] : []), ...(jobArtifacts ? [jobArtifacts.token] : [])],
          oidcVars,
          jobKlass,
          {
            workflowYaml,
            needsOutputs,
            tree: checkout.treeSha,
            vaultRules: useProxy && ctx.proxy?.vaultRules === true,
            // A job token with any write scope, or an ID token, is a write the result cache must not skip.
            tokenWrite:
              oidcVars !== undefined ||
              (issued !== undefined && Object.values(issued.permissions).includes("write")),
          },
        );
      } finally {
        jobCaches.delete(ctx.attempt.id);
        jobCache?.release();
        jobArtifacts?.release();
        ctx.signal.removeEventListener("abort", revoke);
        // Revoked however it ends. A job handed off (#761) was behind the proxy (one holding its
        // token itself is not adoptable): it never held this token, and the next controller mints
        // its own with the same permissions (#787).
        await issued?.revoke();
      }
    } finally {
      checkout.dispose?.();
    }
  };

  // A re-attached or adopted attempt has no shadow handle (its row was written by the controller
  // that started the job): its row is finished here, whichever way the attempt ends. Never throws:
  // the cache cannot fail a job.
  const finishResumedShadow = async (ctx: AttemptContext, state: string): Promise<void> => {
    if (ctx.run.local) return;
    try {
      await finishShadow(o.db, ctx.scope, ctx.job.id, {
        conclusion: state,
        now: (o.now ?? Date.now)(),
      });
    } catch (e) {
      console.warn(
        `result cache: could not finish the shadow row: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  return async (ctx) => {
    // A fresh attempt has no sandbox yet: nothing to release.
    if (!ctx.resume) return attemptRunner(ctx);
    try {
      const outcome = await resumedAttempt(ctx);
      await finishResumedShadow(ctx, outcome.state);
      return outcome;
    } catch (err) {
      await finishResumedShadow(ctx, "infra_error");
      throw err;
    }
  };

  async function resumedAttempt(ctx: AttemptContext): Promise<AttemptOutcome> {
    const id = ctx.attempt.id;
    // The job-log lines an early exit writes. The stored log holds the dead worker's partial
    // output: when the runner exits before re-attaching, nothing can be replayed (the sandbox is
    // released), so that log is the only record and these lines are appended after it. A runner
    // that does re-attach resets the log itself (`executeJob`) before it replays the exec.
    let written = 0;
    let base: number | undefined;
    const store: AttemptContext["store"] = {
      ...ctx.store,
      appendLog: async (offset, bytes) => {
        if (handedOff.has(id)) return ctx.store.appendLog(offset, bytes);
        base ??= await logSize(o.db, ctx.scope, id).catch(() => 0);
        written = Math.max(written, base + offset + bytes.length);
        return ctx.store.appendLog(base + offset, bytes);
      },
    };
    const rctx: AttemptContext = { ...ctx, store };
    const release = async (reason: string): Promise<void> => {
      base ??= await logSize(o.db, ctx.scope, id).catch(() => 0);
      written = Math.max(written, base);
      // `rctx.store` adds the base itself, so the release line's offset is relative to it.
      await releaseInherited(rctx, reason, () => written - (base ?? 0));
    };
    handedOff.delete(id);
    try {
      if (ctx.signal.aborted) {
        await release("cancelled before re-attaching");
        return { state: "cancelled", reason: "cancelled by user" };
      }
      // An unusable adoption record is refused here too, whatever wraps this runner.
      const bad = parseAdoptSpec(ctx.attempt.adoptSpec);
      if (!ctx.refuseResume && invalidSpec(bad)) {
        ctx = {
          ...ctx,
          refuseResume: `re-attached attempt has an unusable adoption record (${bad.invalid}); not resumed`,
        };
      }
      if (ctx.refuseResume) {
        await release(ctx.refuseResume);
        return { state: "infra_error", reason: ctx.refuseResume };
      }
      const outcome = await attemptRunner(rctx);
      if (!handedOff.has(id)) await release(`ended before re-attaching: ${outcome.reason}`);
      return outcome;
    } catch (err) {
      if (!handedOff.has(id)) {
        await release(
          ctx.signal.aborted
            ? "cancelled before re-attaching"
            : `error before re-attaching: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
    } finally {
      handedOff.delete(id);
    }
  }
}

/** The rate limit behind an error (it is wrapped in an InfraError on the way up), if any. */
function rateLimitOf(err: unknown): RateLimitedError | undefined {
  for (let e: unknown = err, i = 0; e instanceof Error && i < 4; i++) {
    if (e instanceof RateLimitedError) return e;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}
