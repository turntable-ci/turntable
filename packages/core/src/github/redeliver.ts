// Redelivery after an ingest pause (#1023). While paused the webhook endpoint answers 503, so GitHub
// records those deliveries as failed. On resume this asks GitHub's App API for the deliveries since
// the pause and re-sends the ones that never succeeded. A redelivery reuses the delivery GUID, so
// the webhook handler's dedupe makes it ingest once. Bounded and paced.
import type { AppAuth } from "./app-auth";
import { type SafeFetch, safeFetch } from "@turntable/net";

export const REDELIVER_MAX = 200;
export const REDELIVER_MAX_PAGES = 10;
export const REDELIVER_GAP_MS = 250;
/**
 * GitHub stamps `delivered_at` with its own clock and the pause start is this server's, so the
 * window opens this much earlier. A wider window is safe: a delivery that already succeeded is
 * skipped, and a redelivery is deduped by delivery id.
 */
export const REDELIVER_MARGIN_MS = 5 * 60_000;

export type RedeliverResult = {
  /** Failed deliveries found since the pause (distinct GUIDs with no 2xx). */
  failed_found: number;
  redelivered: number;
  errors: number;
  /** Deliveries GitHub says cannot be redelivered (not an error: nothing more to try). */
  skipped: number;
  /** Why attempts failed or were skipped, per delivery id (first REDELIVER_MAX_FAILURES). */
  failures: RedeliverFailure[];
  /** True when the cap or the page bound stopped the run: call `instance_ingest_resume` again. */
  truncated: boolean;
  skipped_reason: string | null;
};

export const REDELIVER_MAX_FAILURES = 20;
export const REDELIVER_RETRY_BACKOFF_MS = 2_000;
/** GitHub's answers meaning this delivery can never be redelivered: skip it, with the reason. */
const UNREDELIVERABLE = new Set([404, 410, 422]);

export type RedeliverFailure = {
  /** The delivery GUID. */
  delivery: string;
  status: number;
  /** GitHub's own message, trimmed. Never a payload. */
  message: string;
  outcome: "error" | "skipped";
};

async function githubMessage(res: Response): Promise<string> {
  try {
    const text = (await res.text()).slice(0, 2_000);
    try {
      const m = (JSON.parse(text) as { message?: unknown }).message;
      if (typeof m === "string") return m.slice(0, 200);
    } catch {
      // not JSON
    }
    return text.replace(/\s+/g, " ").trim().slice(0, 200);
  } catch {
    return "";
  }
}

type Delivery = {
  id: number;
  guid: string;
  delivered_at: string;
  status_code: number;
};

export async function redeliverSince(
  auth: AppAuth,
  sinceMs: number,
  o: {
    fetch?: SafeFetch;
    sleep?: (ms: number) => Promise<void>;
    max?: number;
    log?: (line: string) => void;
    gapMs?: number;
    retryBackoffMs?: number;
  } = {},
): Promise<RedeliverResult> {
  const f: SafeFetch = o.fetch ?? safeFetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = o.log ?? ((line: string) => console.warn(line));
  const max = o.max ?? REDELIVER_MAX;
  const headers = async (): Promise<Record<string, string>> => ({
    authorization: `Bearer ${await auth.appJwt()}`,
    accept: "application/vnd.github+json",
    "user-agent": "turntable",
  });
  const out: RedeliverResult = {
    failed_found: 0,
    redelivered: 0,
    errors: 0,
    skipped: 0,
    failures: [],
    truncated: false,
    skipped_reason: null,
  };
  // newest first; the newest id per GUID wins, and a GUID with any 2xx attempt is done
  const ok = new Set<string>();
  const failed = new Map<string, number>();
  let cursor: string | undefined;
  let reachedSince = false;
  let pages = 0;
  try {
    for (; pages < REDELIVER_MAX_PAGES && !reachedSince; pages++) {
      const q = new URLSearchParams({ per_page: "100" });
      if (cursor) q.set("cursor", cursor);
      const res = await f(`${auth.apiBase}/app/hook/deliveries?${q}`, {
        headers: await headers(),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        out.skipped_reason = `GitHub answered HTTP ${res.status} listing deliveries`;
        return out;
      }
      const items = (await res.json()) as Delivery[];
      if (!Array.isArray(items) || items.length === 0) {
        reachedSince = true;
        break;
      }
      for (const d of items) {
        if (Date.parse(d.delivered_at) < sinceMs - REDELIVER_MARGIN_MS) {
          reachedSince = true;
          continue;
        }
        if (d.status_code >= 200 && d.status_code < 300) ok.add(d.guid);
        else if (!failed.has(d.guid)) failed.set(d.guid, d.id);
      }
      const next = /<[^>]*[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/.exec(
        res.headers.get("link") ?? "",
      );
      if (!next) break;
      cursor = decodeURIComponent(next[1] as string);
      if (pages === REDELIVER_MAX_PAGES - 1 && !reachedSince) out.truncated = true;
    }
    // Oldest first, so a capped run sends the earliest ones and the next call continues after them
    // (a redelivered GUID then has a 2xx attempt and drops out of the next listing).
    const todo = [...failed].filter(([guid]) => !ok.has(guid)).sort((a, b) => a[1] - b[1]);
    out.failed_found = todo.length;
    for (const [guid, id] of todo.slice(0, max)) {
      const attempt = async (): Promise<Response> =>
        f(`${auth.apiBase}/app/hook/deliveries/${id}/attempts`, {
          method: "POST",
          headers: await headers(),
          signal: AbortSignal.timeout(30_000),
        });
      let r = await attempt();
      // Rate limit or a GitHub-side failure: once more after a backoff.
      if (r.status === 429 || r.status >= 500) {
        await sleep(o.retryBackoffMs ?? REDELIVER_RETRY_BACKOFF_MS);
        r = await attempt();
      }
      if (r.ok) out.redelivered++;
      else {
        const outcome = UNREDELIVERABLE.has(r.status) ? "skipped" : "error";
        if (outcome === "skipped") out.skipped++;
        else out.errors++;
        const message = await githubMessage(r);
        log(`redelivery ${outcome}: delivery ${guid} HTTP ${r.status} ${message}`);
        if (out.failures.length < REDELIVER_MAX_FAILURES) {
          out.failures.push({ delivery: guid, status: r.status, message, outcome });
        }
      }
      await sleep(o.gapMs ?? REDELIVER_GAP_MS);
    }
    if (todo.length > max) out.truncated = true;
  } catch (e) {
    out.skipped_reason = `redelivery stopped: ${e instanceof Error ? e.message : "error"}`;
  }
  return out;
}
