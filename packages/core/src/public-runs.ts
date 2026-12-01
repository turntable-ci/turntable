// The public run page (#736): `/public/<org>/<project>/runs/<run id>`, readable without signing
// in so a contributor to a public repo can see why a check failed. Nothing here is reachable
// unless the project opted in (`turntable policy set --public-runs on`) AND every repo bound to
// it was public at the last installation sync. Every other case answers the same 404, so the
// response does not say whether an org, a project or a run exists. The page shows the run, its
// jobs, steps and conclusions, and each job's log tail through the redactor. It never shows
// secrets, settings, the trust decision, audit data, sandbox ids or approvals.
import { redactString } from "@turntable/redact";
import { isTryRun } from "./run/try-run";
import type { Db } from "./db";
import type { GithubFacts } from "./github/api";
import { clientAddress, parseTrustedProxies, type TrustedProxies } from "./github/trusted-proxies";
import {
  getRunRow,
  listAttempts,
  listJobs,
  listSteps,
  logSize,
  publicRunTarget,
  readLogRange,
} from "./db/repos";
import { completeLength, leadingPartial } from "./ops/utf8";
import { esc, pageHeaders, renderPage } from "./pages/server-pages";

const PATH = /^\/public\/([^/]+)\/([^/]+)\/runs\/([^/]+)\/?$/;
/** Most jobs and log bytes one page shows. */
const MAX_JOBS = 50;
/** Requests one client may make per window, and how long a visibility answer is trusted. */
const RATE_MAX = 60;
const RATE_WINDOW_MS = 60_000;
const VISIBLE_TTL_MS = 60_000;
const HIDDEN_TTL_MS = 15_000;
const MAX_TRACKED = 10_000;
const LOG_TAIL_BYTES = 16_384;

const NOT_FOUND = (): Response =>
  new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

/** Untrusted text (forge or job output) for the page: redacted, then HTML-escaped. */
const safe = (v: string | null | undefined): string => esc(redactString(v ?? ""));
/** For a value `renderPage` escapes itself (the title): redacted only, so it is not escaped twice. */
const redacted = (v: string | null | undefined): string => redactString(v ?? "");

const iso = (ms: number | null | undefined): string =>
  ms === null || ms === undefined ? "" : new Date(ms).toISOString();

/** The log tail of one attempt, on character boundaries, redacted. */
async function logTail(
  db: Db,
  scope: { orgId: string; projectId: string },
  attemptId: string,
): Promise<string> {
  const total = await logSize(db, scope, attemptId);
  const start = Math.max(0, total - LOG_TAIL_BYTES);
  const buf = await readLogRange(db, scope, attemptId, start, total);
  const from = start > 0 ? leadingPartial(buf) : 0;
  let text = buf.subarray(from, completeLength(buf)).toString("utf8");
  // A cut line may hold the tail of a secret whose prefix is gone, which no pattern would catch:
  // drop the partial first line.
  if (start > 0) {
    const nl = text.indexOf("\n");
    text = nl === -1 ? "" : text.slice(nl + 1);
  }
  return redactString(text);
}

export function createPublicRuns(o: {
  db: Db;
  /** Asked for GitHub's answer on each repo's visibility. Without it nothing is shown. */
  facts?: Pick<GithubFacts, "isRepoPublic">;
  trustedProxies?: TrustedProxies;
  now?: () => number;
}): {
  handle(req: Request, peer?: string): Promise<Response | undefined>;
} {
  const now = o.now ?? Date.now;
  const trusted = o.trustedProxies ?? parseTrustedProxies(undefined);
  const hits = new Map<string, { count: number; resetAt: number }>();
  const visible = new Map<string, { pub: boolean; until: number }>();

  /** True when this client is over its budget. Every request counts, found or not. */
  const overLimit = (key: string): boolean => {
    const t = now();
    if (hits.size >= MAX_TRACKED) {
      for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
      if (hits.size >= MAX_TRACKED) hits.clear();
    }
    const h = hits.get(key);
    if (!h || h.resetAt <= t) {
      hits.set(key, { count: 1, resetAt: t + RATE_WINDOW_MS });
      return false;
    }
    h.count += 1;
    return h.count > RATE_MAX;
  };

  /** GitHub's current answer for one binding, cached briefly. Unknown or any error is not public. */
  const isPublicNow = async (
    installationId: string | null,
    forgeRepoId: string | null,
  ): Promise<boolean> => {
    if (!o.facts?.isRepoPublic || !installationId || !forgeRepoId) return false;
    const key = `${installationId}:${forgeRepoId}`;
    const hit = visible.get(key);
    const t = now();
    if (hit && hit.until > t) return hit.pub;
    let pub = false;
    try {
      pub = await o.facts.isRepoPublic(installationId, forgeRepoId);
    } catch {
      pub = false;
    }
    if (visible.size >= MAX_TRACKED) visible.clear();
    visible.set(key, { pub, until: t + (pub ? VISIBLE_TTL_MS : HIDDEN_TTL_MS) });
    return pub;
  };

  return {
    async handle(req, peer) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/public/")) return undefined;
      if (overLimit(clientAddress(req.headers, peer, trusted))) {
        return new Response("too many requests", {
          status: 429,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "retry-after": String(RATE_WINDOW_MS / 1000),
          },
        });
      }
      if (req.method !== "GET" && req.method !== "HEAD") return NOT_FOUND();
      const m = PATH.exec(url.pathname);
      if (!m) return NOT_FOUND();
      let orgSlug: string, projectSlug: string, runId: string;
      try {
        [orgSlug, projectSlug, runId] = [m[1]!, m[2]!, m[3]!].map(decodeURIComponent) as [
          string,
          string,
          string,
        ];
      } catch {
        return NOT_FOUND();
      }
      const target = await publicRunTarget(o.db, orgSlug, projectSlug);
      if (!target) return NOT_FOUND();
      // Every read below is scoped to the resolved project, so a run id of another project or
      // org is a 404 here too.
      const scope = { orgId: target.orgId, projectId: target.projectId };
      const run = await getRunRow(o.db, scope, runId);
      if (!run) return NOT_FOUND();
      // Only a run of a repo bound to the project NOW, and public per GitHub right now. A run of a
      // repo since unbound, a run with no repo and a local run are never shown.
      if (run.local || !run.repo || isTryRun(run.plan)) return NOT_FOUND();
      const binding = target.repos.find((r) => r.fullName === run.repo);
      if (!binding) return NOT_FOUND();
      // Every bound repo must be public, not only this run's: the project is one public surface.
      for (const r of target.repos) {
        if (!(await isPublicNow(r.installationId, r.forgeRepoId))) return NOT_FOUND();
      }
      const jobs = (await listJobs(o.db, scope, run.id)).slice(0, MAX_JOBS);
      const rows: string[] = [];
      for (const job of jobs) {
        const attempts = await listAttempts(o.db, scope, job.id);
        const latest = attempts.at(-1);
        let steps = "";
        let log = "";
        if (latest) {
          steps = (await listSteps(o.db, scope, latest.id))
            .map((st) => `<tr><td>${safe(st.name)}</td><td>${esc(st.result ?? "")}</td></tr>`)
            .join("");
          log = await logTail(o.db, scope, latest.id);
        }
        rows.push(
          `<section><h2>${safe(job.name)} <span class="tt-muted">${esc(job.state)}</span></h2>` +
            (steps ? `<table><tbody>${steps}</tbody></table>` : "") +
            (log
              ? `<details><summary>Log (last ${LOG_TAIL_BYTES / 1024} KiB)</summary><pre>${esc(log)}</pre></details>`
              : "") +
            `</section>`,
        );
      }
      const title = redacted(run.runName ?? run.workflowName ?? run.workflowPath);
      const body =
        `<p class="tt-muted">${esc(target.orgSlug)}/${esc(target.slug)} · ${esc(run.event)} · ${safe(run.ref)}` +
        `${run.sha ? ` · ${esc(run.sha.slice(0, 12))}` : ""} · ${esc(run.status)}` +
        `${run.createdAt ? ` · ${esc(iso(run.createdAt))}` : ""}</p>` +
        (rows.length ? rows.join("\n") : "<p>No jobs yet.</p>");
      const headers = pageHeaders({});
      headers.set("x-robots-tag", "noindex");
      return new Response(req.method === "HEAD" ? null : renderPage({ title, body }), {
        status: 200,
        headers,
      });
    },
  };
}
