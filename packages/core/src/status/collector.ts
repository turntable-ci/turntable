// Feeds the record: a once-a-minute sample of the database and the job queue, plus wrappers that
// turn real webhook deliveries and check run writes into observations. Reads aggregate columns
// only (timestamps and states), never a name, a log or a payload.
import type { Db } from "../db";
import { oldestInstanceHeld, startedWaits } from "../db/repos/status-samples";
import { CheckRunsError, type CheckRunsApi } from "../checks/client";
import { runtimeHealth } from "../health/monitor";
import type { StatusStore } from "./record";

export const SAMPLE_MS = 60_000;
/**
 * An attempt that only the instance is holding (no room, or not looked at yet) and that has waited
 * this long is a scheduling failure for that sample. A wait the tenant caused does not count.
 */
export const STUCK_QUEUE_MS = 15 * 60_000;

export class StatusCollector {
  #timer: ReturnType<typeof setInterval> | undefined;
  #last: number;
  readonly o: {
    db: Db;
    store: StatusStore;
    now?: () => number;
    log?: (m: string) => void;
  };
  constructor(o: { db: Db; store: StatusStore; now?: () => number; log?: (m: string) => void }) {
    this.o = o;
    this.#last = (o.now ?? Date.now)();
  }

  /** One sample. Public so a test can drive it. */
  async sample(): Promise<void> {
    const { db, store } = this.o;
    const now = (this.o.now ?? Date.now)();
    try {
      // `[last, now)`: a job that starts while this runs is counted by the next sample, once.
      const started = await startedWaits(db, this.#last, now);
      const oldest = await oldestInstanceHeld(db);
      this.#last = now;
      for (const j of started) store.jobStarted(j.waitMs, j.startedAt);
      store.observe("api", true, now);
      store.sampled(now);
      store.observe("scheduling", oldest === undefined || now - oldest < STUCK_QUEUE_MS, now);
    } catch (e) {
      store.observe("api", false, now);
      // This minute is recorded as down; a restart must not count it again.
      store.sampled(now);
      this.o.log?.(`status sample failed: ${e instanceof Error ? e.message : "error"}`);
    }
    const readers = runtimeHealth.snapshot().logReaders;
    if (readers.tracking > 0) store.observe("log_reads", readers.lagging.length === 0, now);
    // The record is best effort: a full or unwritable disk must not take the server down.
    try {
      store.prune();
      store.flush();
    } catch (e) {
      this.o.log?.(`status record write failed: ${e instanceof Error ? e.message : "error"}`);
    }
  }

  start(): void {
    if (this.#timer) return;
    // Minutes since the last recorded sample are downtime, not missing data.
    const down = this.o.store.markDowntime((this.o.now ?? Date.now)(), SAMPLE_MS);
    if (down > 0) this.o.log?.(`status record: ${down} sample minutes missed while stopped`);
    this.#timer = setInterval(() => {
      this.sample().catch((e: unknown) =>
        this.o.log?.(`status sample failed: ${e instanceof Error ? e.message : "error"}`),
      );
    }, SAMPLE_MS);
    (this.#timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    try {
      this.o.store.flush();
    } catch (e) {
      this.o.log?.(`status record write failed: ${e instanceof Error ? e.message : "error"}`);
    }
  }
}

/** Counts each check run write as a success or a failure. The write's own result is unchanged. */
export function observeCheckRuns(api: CheckRunsApi, store: StatusStore): CheckRunsApi {
  const seen = async <T>(p: Promise<T>): Promise<T> => {
    try {
      const v = await p;
      store.checkPosted(true);
      store.observe("check_posting", true);
      return v;
    } catch (e) {
      // A refusal the tenant caused (a revoked installation, a deleted repo) is not ours.
      const ours = !(e instanceof CheckRunsError) || e.retryable;
      if (ours) {
        store.checkPosted(false);
        store.observe("check_posting", false);
      }
      throw e;
    }
  };
  return {
    create: (...a) => seen(api.create(...a)),
    update: (...a) => seen(api.update(...a)),
    findByExternalId: api.findByExternalId.bind(api),
  } as CheckRunsApi;
}

/**
 * Counts a webhook delivery as ingest working (a 2xx) or not (a 5xx). A 4xx is not counted: bad
 * signatures, wrong methods and malformed requests come from anyone, and must not move the record
 * either way.
 */
export function observeIngest<
  H extends { handle(req: Request, peer?: string): Promise<Response | undefined> },
>(h: H, store: StatusStore): H {
  return {
    ...h,
    handle: async (req: Request, peer?: string) => {
      try {
        const res = await h.handle(req, peer);
        // A 503 is the route's answer before it checks a signature ("no GitHub App is
        // configured"), which anyone can ask for. It says nothing about ingest.
        if (
          res &&
          res.status !== 503 &&
          (res.status >= 500 || (res.status >= 200 && res.status < 300))
        )
          store.observe("ingest", res.status < 500);
        return res;
      } catch (e) {
        store.observe("ingest", false);
        throw e;
      }
    },
  };
}
