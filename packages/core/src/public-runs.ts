// The public run page (#736): `/public/<org>/<project>/runs/<run id>`, readable without signing
// in so a contributor to a public repo can see why a check failed. Nothing here is reachable
// unless the project opted in (`turntable policy set --public-runs on`) AND every repo bound to
// it was public at the last installation sync. Every other case answers the same 404, so the
// response does not say whether an org, a project or a run exists. The page shows the run, its
// jobs, steps and conclusions, and each job's log tail through the redactor. It never shows
// secrets, settings, the trust decision, audit data, sandbox ids or approvals.
import { redactString } from "@turntable/redact";
import type { Db } from "./db";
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
const MAX_JOBS = 100;
const LOG_TAIL_BYTES = 16_384;

const NOT_FOUND = (): Response =>
  new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

/** Untrusted text (forge or job output) for the page: redacted, then HTML-escaped. */
const safe = (v: string | null | undefined): string => esc(redactString(v ?? ""));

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
  return redactString(buf.subarray(from, completeLength(buf)).toString("utf8"));
}

export function createPublicRuns(o: { db: Db }): {
  handle(req: Request): Promise<Response | undefined>;
} {
  return {
    async handle(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/public/")) return undefined;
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
      const title = safe(run.runName ?? run.workflowName ?? run.workflowPath);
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
