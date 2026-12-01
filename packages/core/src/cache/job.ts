// Giving a job its cache: a grant for its namespace and the URL its cache client talks to. The
// grant exists only for the life of the attempt (the caller releases it in a finally), and is
// refused for a job whose sandbox has no network path to the service.
import type { Db } from "../db";
import { getProjectCacheReleaseRestore, type Run } from "../db/repos";
import type { TrustClass } from "../trust";
import { namespaceFor } from "./namespace";
import type { CacheService } from "./service";

export type JobCacheRequest = {
  run: Run;
  attemptId: string;
  scope: { orgId: string; projectId: string };
  klass: TrustClass;
  /** The sandbox's egress: only `open` can reach the service. */
  egress: "none" | "open";
};

export type JobCache = {
  url: string;
  /**
   * Set when the v2 service is on: the job also gets ACTIONS_CACHE_SERVICE_V2. `resultsUrl` and
   * `token` become ACTIONS_RESULTS_URL and ACTIONS_RUNTIME_TOKEN only when the job has no artifact
   * credential (which already sets both, and which the v2 service accepts as the bearer).
   */
  v2?: { resultsUrl: string; token: string };
  /** The credential inside the URL. The runner registers it for log redaction. */
  secret: string;
  /** The sandbox's `$HOME`: act's workspace is `<home>/.cache/act/<id>/hostexecutor`. */
  setHome(home: string): void;
  /** The job's workspace when the runner knows it outright (container mode): act's own path. */
  setBase(base: string): void;
  release(): void;
};

export type JobCacheProvider = (req: JobCacheRequest) => Promise<JobCache | undefined>;

export function jobCacheProvider(db: Db, service: CacheService): JobCacheProvider {
  return async (req) => {
    // No network path means no cache: the job keeps act's local, per-sandbox cache.
    if (req.egress !== "open") return undefined;
    if (req.run.local) return undefined;
    const own = namespaceFor(req.scope, req.klass, {
      event: req.run.event,
      ref: req.run.ref,
      prNumber: req.run.prNumber ?? null,
    });
    const releaseRestore = await getProjectCacheReleaseRestore(db, req.scope);
    const token = service.grants.issue({
      attemptId: req.attemptId,
      own,
      releaseRestore,
      egress: req.egress,
    });
    return {
      url: service.urlFor(token),
      ...(service.v2 ? { v2: { resultsUrl: service.resultsUrl, token } } : {}),
      secret: token,
      setHome: (home) =>
        service.grants.setWorkspace(
          req.attemptId,
          `${home === "/" ? "" : home}/.cache/act/job/hostexecutor`,
        ),
      setBase: (base) => service.grants.setWorkspace(req.attemptId, base),
      release: () => service.grants.revoke(req.attemptId),
    };
  };
}
