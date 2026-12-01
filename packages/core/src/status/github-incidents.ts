// GitHub's public status feed (Statuspage API v2). An Actions incident opens a window in the
// record: what Turntable did during it is the evidence behind a reliability claim.
import type { StatusStore } from "./record";

export const GITHUB_INCIDENTS_URL = "https://www.githubstatus.com/api/v2/incidents.json";

interface RawIncident {
  id?: unknown;
  name?: unknown;
  impact?: unknown;
  created_at?: unknown;
  resolved_at?: unknown;
  components?: { name?: unknown }[];
}

export interface GithubIncident {
  id: string;
  name: string;
  impact: string;
  startedAt: number;
  resolvedAt: number | null;
}

/** The incidents that touch GitHub Actions, newest first. Anything malformed is skipped. */
export function parseGithubIncidents(body: unknown): GithubIncident[] {
  const list = (body as { incidents?: RawIncident[] } | null)?.incidents;
  if (!Array.isArray(list)) return [];
  const out: GithubIncident[] = [];
  for (const i of list) {
    if (typeof i.id !== "string" || typeof i.created_at !== "string") continue;
    if (!/^[A-Za-z0-9]+$/.test(i.id)) continue;
    const actions = (i.components ?? []).some(
      (c) => typeof c.name === "string" && /actions/i.test(c.name),
    );
    if (!actions) continue;
    const startedAt = Date.parse(i.created_at);
    if (Number.isNaN(startedAt)) continue;
    const resolved = typeof i.resolved_at === "string" ? Date.parse(i.resolved_at) : NaN;
    out.push({
      id: i.id,
      name: typeof i.name === "string" ? i.name.slice(0, 200) : "GitHub Actions incident",
      impact: typeof i.impact === "string" ? i.impact.slice(0, 20) : "none",
      startedAt,
      resolvedAt: Number.isNaN(resolved) ? null : resolved,
    });
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/** Fetches the feed and records each Actions incident with Turntable's behaviour in its window. */
export async function recordGithubIncidents(
  store: StatusStore,
  doFetch: (url: string, init: { signal: AbortSignal }) => Promise<Response> = (u, i) =>
    fetch(u, i),
): Promise<number> {
  const res = await doFetch(GITHUB_INCIDENTS_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`github status feed answered ${res.status}`);
  const found = parseGithubIncidents(await res.json());
  for (const i of found) store.upsertIncident(i);
  return found.length;
}
