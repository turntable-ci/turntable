// `on: schedule`: the poller turns a workflow's cron entries into at most one run per poll, on the
// default branch's tip, through the same ingest path a push takes (same trust decision: the
// default branch is protected, same caps, same dedupe marker).
//  - The tick a run is for is part of its marker (`schedule:<tick ISO>`), so a tick runs once and
//    the last fired tick survives a restart (it is read back from the markers).
//  - Missed ticks never pile up: only the LATEST tick since the last fired one is due, so a
//    restart after a long stop runs the workflow once.
//  - Like GitHub, a workflow runs at most once every 5 minutes.
//  - A workflow never seen before gets a baseline marker (now) and fires nothing: adding a cron
//    does not run a stale tick, and the first tick after the baseline fires whatever the poll
//    interval is (ticks between polls are caught by the look-back from the baseline).
//  - Markers are pruned: the latest tick per workflow and the baseline are kept.
import { parse } from "yaml";
import { type Cron, latestTick, parseCron } from "./cron";

export const SCHEDULE_MIN_INTERVAL_MS = 5 * 60_000;
export const SCHEDULE_BASELINE_EVENT = "schedule-baseline";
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
  // YAML 1.1 reads a bare `on` key as boolean true (the planner falls back the same way).
  const root = doc as { on?: unknown; true?: unknown } | null;
  const on = root?.on ?? root?.true;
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

/** What the poller remembers of a workflow's schedule: its latest fired tick and its baseline. */
export type ScheduleMarks = { tick?: number | undefined; baseline?: number | undefined };

/**
 * The tick to run now, if any: the latest one across the crons that is after the last fired tick
 * (plus the 5 minute minimum interval) and after the baseline. Nothing without either mark.
 */
export function dueSchedule(
  crons: readonly string[],
  now: number,
  marks: ScheduleMarks,
): ScheduleDue | undefined {
  const bounds: number[] = [];
  if (marks.tick !== undefined) bounds.push(marks.tick + SCHEDULE_MIN_INTERVAL_MS - 1);
  if (marks.baseline !== undefined) bounds.push(marks.baseline);
  if (bounds.length === 0) return undefined;
  const after = Math.max(...bounds);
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
