// `on: schedule`: the poller turns a workflow's cron entries into at most one run per poll, on the
// default branch's tip, through the same ingest path a push takes (same trust decision: the
// default branch is protected, same caps, same dedupe marker).
//  - The tick a run is for is part of its marker (`schedule:<tick ISO>`), so a tick runs once and
//    the last fired tick survives a restart (it is read back from the markers).
//  - Missed ticks never pile up: only the LATEST tick since the last fired one is due, so a
//    restart after a long stop runs the workflow once.
//  - Like GitHub, a workflow runs at most once every 5 minutes.
//  - A workflow with no marker yet (new, or the instance never saw it) only fires for a tick that
//    is at most FIRST_SEEN_GRACE_MS old: adding a cron does not run a tick from hours ago.
import { parse } from "yaml";
import { type Cron, latestTick, parseCron } from "./cron";

export const SCHEDULE_MIN_INTERVAL_MS = 5 * 60_000;
export const FIRST_SEEN_GRACE_MS = 15 * 60_000;
/** Most cron entries read from one workflow. */
const MAX_CRONS = 10;

export type ScheduleDue = { tick: number; cron: string };

/** The cron strings under `on.schedule`, valid ones only (a bad one is reported through `bad`). */
export function workflowCrons(yaml: string, bad?: (cron: string, why: string) => void): string[] {
  let doc: unknown;
  try {
    doc = parse(yaml, { merge: true });
  } catch {
    return [];
  }
  const on = (doc as { on?: unknown } | null)?.on;
  const list =
    on !== null && typeof on === "object" ? (on as { schedule?: unknown }).schedule : undefined;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const e of list.slice(0, MAX_CRONS)) {
    const cron = (e as { cron?: unknown } | null)?.cron;
    if (typeof cron !== "string") continue;
    try {
      parseCron(cron);
      out.push(cron.trim());
    } catch (err) {
      bad?.(cron, err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

/** The tick to run now, if any: the latest one across the crons that is after the last fired. */
export function dueSchedule(
  crons: readonly string[],
  now: number,
  last: number | undefined,
): ScheduleDue | undefined {
  const after =
    last === undefined ? now - FIRST_SEEN_GRACE_MS : last + SCHEDULE_MIN_INTERVAL_MS - 1;
  let best: ScheduleDue | undefined;
  for (const cron of crons) {
    const parsed: Cron = parseCron(cron);
    const tick = latestTick(parsed, now, after);
    if (tick !== undefined && (best === undefined || tick > best.tick)) best = { tick, cron };
  }
  return best;
}

/** The marker event of a tick. */
export const scheduleEvent = (tick: number): string => `schedule:${new Date(tick).toISOString()}`;
