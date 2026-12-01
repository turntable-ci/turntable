// The optional one-comment summary of a pull request's jobs (#735). A per-project setting, off by
// default (`pr_summary_comment`). One comment per pull request, found by a hidden marker and edited
// in place, never a second one. It holds job names, states and one link, and never log text.
import { type SafeFetch, safeFetch } from "@turntable/net";
import { plain } from "./mapping";

/** The hidden first line of the comment: how a later update finds it. */
export const PR_SUMMARY_MARKER = "<!-- turntable:pr-summary -->";

/** Most job rows in the table; the rest are counted in one line. */
export const PR_SUMMARY_MAX_ROWS = 60;

export type SummaryJob = { name: string; state: string };

const STATE_LABEL: Record<string, string> = {
  queued: "⏳ queued",
  running: "🔄 running",
  success: "✅ passed",
  failure: "❌ failed",
  infra_error: "⚠️ infrastructure error",
  awaiting_approval: "⏸ awaiting approval",
  cancelled: "🚫 cancelled",
  skipped: "⏭ skipped",
};

/** A job name as one table cell: bounded, one line, with no markup or link syntax. */
function cell(text: string): string {
  return plain(text, 80).replaceAll(/[|\\<>[\]()*_~!&]/g, (c) => `\\${c}`);
}

/**
 * The comment body: the marker, a heading, a table of jobs and states, and one link to the run.
 * Only job names (cleaned), states and the run URL go in: no log, step or error text.
 */
export function renderPrSummary(o: {
  jobs: readonly SummaryJob[];
  runUrl?: string | undefined;
}): string {
  const lines = [PR_SUMMARY_MARKER, "### Turntable jobs", ""];
  lines.push("| Job | State |", "| --- | --- |");
  for (const j of o.jobs.slice(0, PR_SUMMARY_MAX_ROWS)) {
    lines.push(`| ${cell(j.name)} | ${STATE_LABEL[j.state] ?? j.state} |`);
  }
  const more = o.jobs.length - PR_SUMMARY_MAX_ROWS;
  if (more > 0) lines.push("", `and ${more} more jobs`);
  if (o.runUrl) lines.push("", `[View the run](${o.runUrl})`);
  return `${lines.join("\n")}\n`;
}

export interface PrCommentsApi {
  /** The id of the App's own comment with the marker on this pull request, if there is one. */
  find(token: string, repo: string, pr: number): Promise<string | undefined>;
  create(token: string, repo: string, pr: number, body: string): Promise<string>;
  update(token: string, repo: string, id: string, body: string): Promise<void>;
}

export class PrCommentsError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, what: string) {
    super(`GitHub ${what} failed: HTTP ${status}`);
    this.status = status;
    this.retryable = status === 0 || status === 429 || status >= 500;
  }
}

/** Pages of comments looked through for the marker (100 each). */
const MAX_PAGES = 10;

export function githubPrCommentsApi(
  o: { baseUrl?: string; fetch?: SafeFetch; timeoutMs?: number } = {},
): PrCommentsApi {
  const base = (o.baseUrl ?? "https://api.github.com").replace(/\/$/, "");
  const doFetch: SafeFetch = o.fetch ?? safeFetch;
  async function call(
    token: string,
    method: "GET" | "POST" | "PATCH",
    path: string,
    what: string,
    body?: unknown,
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          // The token goes in this header and nowhere else: never a URL, an error or a log.
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "turntable",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
      });
    } catch {
      throw new PrCommentsError(0, what);
    }
    if (!res.ok) throw new PrCommentsError(res.status, what);
    return res.json();
  }
  const safeRepo = (repo: string): string => {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new PrCommentsError(400, "repo");
    return repo;
  };
  const safePr = (pr: number): number => {
    if (!Number.isSafeInteger(pr) || pr < 1) throw new PrCommentsError(400, "pull request");
    return pr;
  };
  return {
    async find(token, repo, pr) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const json = (await call(
          token,
          "GET",
          `/repos/${safeRepo(repo)}/issues/${safePr(pr)}/comments?per_page=100&page=${page}`,
          "list comments",
        )) as { id?: number; body?: string; user?: { type?: string } | null }[];
        if (!Array.isArray(json)) throw new PrCommentsError(502, "list comments");
        // Only a bot's comment counts: a person who pastes the marker is not ours to edit.
        const hit = json.find(
          (c) =>
            typeof c.id === "number" &&
            c.user?.type === "Bot" &&
            typeof c.body === "string" &&
            c.body.startsWith(PR_SUMMARY_MARKER),
        );
        if (hit) return String(hit.id);
        if (json.length < 100) return undefined;
      }
      return undefined;
    },
    async create(token, repo, pr, body) {
      const json = (await call(
        token,
        "POST",
        `/repos/${safeRepo(repo)}/issues/${safePr(pr)}/comments`,
        "create comment",
        { body },
      )) as { id?: number };
      if (typeof json.id !== "number") throw new PrCommentsError(502, "create comment");
      return String(json.id);
    },
    async update(token, repo, id, body) {
      if (!/^\d+$/.test(id)) throw new PrCommentsError(400, "comment id");
      await call(
        token,
        "PATCH",
        `/repos/${safeRepo(repo)}/issues/comments/${id}`,
        "update comment",
        { body },
      );
    },
  };
}
