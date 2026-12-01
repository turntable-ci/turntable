// A workflow lockfile records the numeric ids of each action's owner and repository, so a repo
// that was renamed, transferred or deleted and recreated under the same name is refused even
// when its tags and commits look right. This reads those ids from GitHub.
import { PlanError, WORKFLOW_LOCK_FEATURE, WORKFLOW_LOCK_PATH } from "@turntable/act-runner";
import {
  type Backoff,
  fetchWithBackoff,
  RateLimitedError,
  type SafeFetch,
  safeFetch,
} from "@turntable/net";
import { InfraError } from "@turntable/provider-sdk";

export interface RepoIdentity {
  ownerId: number;
  repoId: number;
}

/** The ids of owner/repo, or undefined when GitHub says it does not exist. Throws InfraError when GitHub is unreachable. */
export type RepoIdentityChecker = (
  owner: string,
  repo: string,
) => Promise<RepoIdentity | undefined>;

export interface GithubRepoIdentityOptions {
  fetch?: SafeFetch;
  token?: string;
  apiBase?: string;
  backoff?: Backoff;
}

export function githubRepoIdentity(o: GithubRepoIdentityOptions = {}): RepoIdentityChecker {
  const f = o.fetch ?? safeFetch;
  const base = o.apiBase ?? "https://api.github.com";
  const seen = new Map<string, Promise<RepoIdentity | undefined>>();
  return (owner, repo) => {
    const full = `${owner}/${repo}`;
    const key = full.toLowerCase();
    let p = seen.get(key);
    if (!p) {
      p = (async () => {
        const init = {
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": "turntable",
            ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
          },
          signal: AbortSignal.timeout(30_000),
        };
        let res: Response;
        try {
          res = o.backoff
            ? await fetchWithBackoff(f, `${base}/repos/${full}`, init, o.backoff)
            : await f(`${base}/repos/${full}`, init);
        } catch (e) {
          if (e instanceof RateLimitedError) {
            throw new InfraError(`checking a locked action's repository: ${e.message}`, e);
          }
          throw new InfraError(`cannot reach GitHub to check a locked action's repository`, e);
        }
        if (res.status === 404) return undefined;
        if (!res.ok) {
          throw new InfraError(`checking a locked action's repository failed: HTTP ${res.status}`);
        }
        const body = (await res.json()) as { id?: unknown; owner?: { id?: unknown } };
        if (typeof body.id !== "number" || typeof body.owner?.id !== "number") {
          throw new InfraError(`GitHub returned no ids for ${full}`);
        }
        return { ownerId: body.owner.id, repoId: body.id };
      })();
      seen.set(key, p);
      p.catch(() => seen.delete(key));
    }
    return p;
  };
}

/** Refuses an action whose repository is not the one the lock recorded. */
export async function checkLockedIdentity(
  check: RepoIdentityChecker,
  repo: string,
  locked: { key: string; ownerId?: number; repoId?: number },
): Promise<void> {
  if (locked.ownerId === undefined && locked.repoId === undefined) return;
  const [owner = "", name = ""] = repo.split("/");
  const got = await check(owner, name);
  if (!got) {
    throw new PlanError(
      WORKFLOW_LOCK_FEATURE,
      `${repo} is locked in ${WORKFLOW_LOCK_PATH} (${locked.key}) but the repository was not found`,
    );
  }
  if (
    (locked.ownerId !== undefined && got.ownerId !== locked.ownerId) ||
    (locked.repoId !== undefined && got.repoId !== locked.repoId)
  ) {
    throw new PlanError(
      WORKFLOW_LOCK_FEATURE,
      `${repo} is not the repository ${WORKFLOW_LOCK_PATH} locked for ${locked.key}: owner_id ${got.ownerId} and repo_id ${got.repoId}, locked ${locked.ownerId ?? "-"} and ${locked.repoId ?? "-"}; it was renamed, transferred or recreated`,
    );
  }
}
