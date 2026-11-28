// GitHub's 5-field cron (`on: schedule: - cron:`), UTC. Written here, no dependency: minute, hour,
// day of month, month, day of week. Each field takes `*`, a number, a range `a-b`, a list `a,b`,
// and a step `*/n`, `a-b/n` or `a/n`. Months take JAN-DEC and weekdays SUN-SAT. As in cron, when
// both day fields are restricted a day matches if EITHER does.

export type Cron = {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dom: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dow: ReadonlySet<number>;
  domAny: boolean;
  dowAny: boolean;
};

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function value(tok: string, names: string[] | undefined, offset: number): number {
  if (/^\d+$/.test(tok)) return Number(tok);
  const i = names?.indexOf(tok.toUpperCase()) ?? -1;
  if (i < 0) throw new Error(`bad cron value "${tok}"`);
  return i + offset;
}

function field(
  text: string,
  min: number,
  max: number,
  names?: string[],
  offset = 0,
): { set: Set<number>; any: boolean } {
  const set = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", stepText, extra] = part.split("/");
    if (extra !== undefined || part === "") throw new Error(`bad cron field "${text}"`);
    if (stepText !== undefined && !/^\d+$/.test(stepText)) throw new Error(`bad cron step`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new Error("cron step must be at least 1");
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      const [a = "", b = "", c] = range.split("-");
      if (c !== undefined) throw new Error(`bad cron range "${range}"`);
      lo = value(a, names, offset);
      hi = value(b, names, offset);
    } else {
      lo = value(range, names, offset);
      hi = stepText === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range in "${text}"`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return { set, any: text.startsWith("*") };
}

/** Parses a 5-field expression; throws an Error naming the problem. */
export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error("a cron needs exactly 5 fields");
  const [mi, ho, dm, mo, dw] = f as [string, string, string, string, string];
  const dow = field(dw, 0, 7, DAYS, 0);
  // 7 is Sunday too.
  if (dow.set.delete(7)) dow.set.add(0);
  return {
    minute: field(mi, 0, 59).set,
    hour: field(ho, 0, 23).set,
    dom: field(dm, 1, 31).set,
    month: field(mo, 1, 12, MONTHS, 1).set,
    dow: dow.set,
    domAny: dm.startsWith("*"),
    dowAny: dow.any,
  };
}

/** Whether the UTC minute containing `ms` is a tick of the cron. */
export function cronMatches(c: Cron, ms: number): boolean {
  const d = new Date(ms);
  if (!c.minute.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours())) return false;
  if (!c.month.has(d.getUTCMonth() + 1)) return false;
  const dom = c.dom.has(d.getUTCDate());
  const dow = c.dow.has(d.getUTCDay());
  if (c.domAny || c.dowAny) return dom && dow;
  return dom || dow;
}

const MINUTE = 60_000;

/**
 * The latest tick in (`after`, `atOrBefore`] as the epoch ms of its minute, or undefined. Walks
 * back a minute at a time, at most `maxMinutes` (a year by default), so it stays cheap.
 */
export function latestTick(
  c: Cron,
  atOrBefore: number,
  after: number,
  maxMinutes = 366 * 1440,
): number | undefined {
  const top = Math.floor(atOrBefore / MINUTE) * MINUTE;
  for (let i = 0, t = top; i < maxMinutes && t > after; i++, t -= MINUTE) {
    if (cronMatches(c, t)) return t;
  }
  return undefined;
}

/** The first tick strictly after `from`, or undefined within `maxMinutes` (a year by default). */
export function nextTick(c: Cron, from: number, maxMinutes = 366 * 1440): number | undefined {
  const start = (Math.floor(from / MINUTE) + 1) * MINUTE;
  for (let i = 0; i < maxMinutes; i++) {
    const t = start + i * MINUTE;
    if (cronMatches(c, t)) return t;
  }
  return undefined;
}
