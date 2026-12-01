// Feeds the record: a once-a-minute sample of the database and the job queue, plus wrappers that
// turn real webhook deliveries and check run writes into observations. Reads aggregate columns
// only (timestamps and states), never a name, a log or a payload.
import { and, eq, gte, isNotNull } from "drizzle-orm";
import type { Db } from "../db";
import { jobs } from "../db/schema";
import type { CheckRunsApi } from "../checks/client";
import { runtimeHealth } from "../health/monitor";
import type { StatusStore } from "./record";

export const SAMPLE_MS = 60_000;
/** A job that has waited this long in the queue is a scheduling failure for that sample. */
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
      const started = await db.orm
        .select({ created: jobs.createdAt, started: jobs.startedAt })
        .from(jobs)
        .where(and(isNotNull(jobs.startedAt), gte(jobs.startedAt, this.#last)));
      for (const j of started) {
        if (j.started !== null) store.jobStarted(Math.max(0, j.started - j.created), j.started);
      }
      const queued = await db.orm
        .select({ created: jobs.createdAt })
        .from(jobs)
        .where(eq(jobs.state, "queued"))
        .orderBy(jobs.createdAt)
        .limit(1);
      this.#last = now;
      store.observe("api", true, now);
      const oldest = queued[0]?.created;
      store.observe("scheduling", oldest === undefined || now - oldest < STUCK_QUEUE_MS, now);
    } catch (e) {
      store.observe("api", false, now);
      this.o.log?.(`status sample failed: ${e instanceof Error ? e.message : "error"}`);
    }
    const readers = runtimeHealth.snapshot().logReaders;
    if (readers.tracking > 0) store.observe("log_reads", readers.lagging.length === 0, now);
    store.prune();
    store.flush();
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.sample(), SAMPLE_MS);
    (this.#timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.o.store.flush();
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
      store.checkPosted(false);
      store.observe("check_posting", false);
      throw e;
    }
  };
  return {
    create: (...a) => seen(api.create(...a)),
    update: (...a) => seen(api.update(...a)),
    findByExternalId: api.findByExternalId.bind(api),
  } as CheckRunsApi;
}

/** Counts each webhook delivery as ingest working (anything but a 5xx) or not. */
export function observeIngest<
  H extends { handle(req: Request, peer?: string): Promise<Response | undefined> },
>(h: H, store: StatusStore): H {
  return {
    ...h,
    handle: async (req: Request, peer?: string) => {
      try {
        const res = await h.handle(req, peer);
        if (res) store.observe("ingest", res.status < 500);
        return res;
      } catch (e) {
        store.observe("ingest", false);
        throw e;
      }
    },
  };
}
