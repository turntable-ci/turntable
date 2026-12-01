// Public, unauthenticated: /status (the page) and /status.json (the export). Both serve the
// aggregate record only. A recorder that holds nothing yet still answers, with "no data".
import { esc, pageHeaders, renderPage } from "../pages/server-pages";
import { COMPONENTS, type IncidentRecord, type StatusStore } from "./record";
import { buildStatus, type StatusExport } from "./view";

const LABELS: Record<(typeof COMPONENTS)[number], string> = {
  api: "API",
  ingest: "Webhook ingest",
  scheduling: "Scheduling",
  check_posting: "Check posting",
  log_reads: "Log reads",
};
const STATE_TEXT = {
  operational: "Operational",
  degraded: "Degraded",
  outage: "Outage",
  no_data: "No data",
} as const;

const fmtMs = (ms: number | null): string =>
  ms === null ? "n/a" : ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`;
const fmtPct = (p: number | null): string => (p === null ? "n/a" : `${p}%`);

function incidentHtml(i: IncidentRecord): string {
  const b = i.behaviour;
  const when = `${new Date(i.startedAt).toISOString()} to ${i.resolvedAt ? new Date(i.resolvedAt).toISOString() : "ongoing"}`;
  const what = b
    ? `${b.jobsStarted} jobs started, ${b.checksPosted} of ${b.checksAttempted} check writes succeeded, queue p95 ${esc(fmtMs(b.p95QueueMs))}. Runs ${b.runsKeptStarting ? "kept starting" : "did not start"}; ${b.checksKeptPosting === null ? "no checks were attempted" : b.checksKeptPosting ? "checks kept posting" : "checks did not keep posting"}.`
    : "No record of Turntable's behaviour for this window.";
  return `<li><strong>${esc(i.name)}</strong> (GitHub, ${esc(i.impact)}) <br>${esc(when)}<br>${what}</li>`;
}

export function renderStatusPage(s: StatusExport): string {
  const current = COMPONENTS.map(
    (c) => `<tr><td>${esc(LABELS[c])}</td><td>${STATE_TEXT[s.current[c]]}</td></tr>`,
  ).join("");
  const days = s.days
    .toReversed()
    .map(
      (d) =>
        `<tr><td>${esc(d.date)}</td><td>${fmtPct(d.overall)}</td><td>${esc(fmtMs(d.p95QueueMs))}</td><td>${d.jobsStarted}</td></tr>`,
    )
    .join("");
  const incidents = s.incidents.length
    ? `<ul>${s.incidents.map(incidentHtml).join("")}</ul>`
    : "<p>No GitHub Actions incidents recorded.</p>";
  return renderPage({
    title: "Turntable status",
    body: `<h2>Current state</h2><table><thead><tr><th>Component</th><th>State</th></tr></thead><tbody>${current}</tbody></table>
<h2>GitHub Actions incidents</h2>${incidents}
<h2>Last 90 days</h2><p>Availability is the share of successful probes. Queue time is the p95 wait before a job started (UTC days). <a href="/status.json">Export as JSON</a>.</p>
<table><thead><tr><th>Day</th><th>Availability</th><th>Queue p95</th><th>Jobs started</th></tr></thead><tbody>${days}</tbody></table>`,
  });
}

export interface StatusHandler {
  handle(req: Request): Promise<Response | undefined>;
}

export function createStatusHandler(
  store: StatusStore,
  now: () => number = Date.now,
): StatusHandler {
  return {
    async handle(req) {
      const path = new URL(req.url).pathname;
      if (path !== "/status" && path !== "/status.json") return undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      const s = buildStatus(store, now());
      const head = req.method === "HEAD";
      if (path === "/status.json") {
        return new Response(head ? null : JSON.stringify(s, null, 2), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=60",
            "x-content-type-options": "nosniff",
            "access-control-allow-origin": "*",
          },
        });
      }
      const h = pageHeaders({ noStore: false });
      h.set("cache-control", "public, max-age=60");
      return new Response(head ? null : renderStatusPage(s), { headers: h });
    },
  };
}
