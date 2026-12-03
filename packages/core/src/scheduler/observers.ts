import type { AttemptObserver } from "./types";

/** One observer that calls each given one in turn; absent ones are skipped. A throw stops the rest, as one observer's would. */
export function combineObservers(...list: (AttemptObserver | undefined)[]): AttemptObserver {
  const all = list.filter((o): o is AttemptObserver => o !== undefined);
  return {
    started: (c) => all.forEach((o) => o.started(c)),
    finished: (c, out) => all.forEach((o) => o.finished(c, out)),
    tick: () => all.forEach((o) => o.tick?.()),
  };
}
