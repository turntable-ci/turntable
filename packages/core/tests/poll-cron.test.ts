// The 5-field cron matcher behind `on: schedule` (#823): parse, tick lookup, the day-field rule.
import { describe, expect, test } from "bun:test";
import { cronMatches, latestTick, nextTick, parseCron } from "../src/poll/cron";
import { dueSchedule, workflowCrons } from "../src/poll/schedule";

const at = (iso: string): number => Date.parse(iso);

describe("parseCron", () => {
  test("accepts lists, ranges, steps and names", () => {
    expect(() => parseCron("*/15 0-6,22 1,15 JAN-MAR MON-FRI")).not.toThrow();
    expect(() => parseCron("5/20 * * * 7")).not.toThrow();
  });
  test.each([
    "* * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * * 13 *",
    "*/0 * * * *",
    "a * * * *",
    "5-1 * * * *",
    "* * * * * *",
  ])("rejects %p", (expr) => expect(() => parseCron(expr)).toThrow());
});

describe("next and latest tick", () => {
  test("nightly at 02:30 UTC", () => {
    const c = parseCron("30 2 * * *");
    expect(nextTick(c, at("2026-03-01T02:30:00Z"))).toBe(at("2026-03-02T02:30:00Z"));
    expect(nextTick(c, at("2026-03-01T00:00:00Z"))).toBe(at("2026-03-01T02:30:00Z"));
    expect(latestTick(c, at("2026-03-05T12:00:00Z"), 0)).toBe(at("2026-03-05T02:30:00Z"));
    // `after` is exclusive, `atOrBefore` inclusive.
    expect(latestTick(c, at("2026-03-05T02:30:59Z"), at("2026-03-05T02:30:00Z"))).toBeUndefined();
    expect(latestTick(c, at("2026-03-05T02:30:59Z"), at("2026-03-05T02:29:00Z"))).toBe(
      at("2026-03-05T02:30:00Z"),
    );
  });
  test("steps and weekdays", () => {
    const c = parseCron("*/20 9-10 * * 1");
    expect(nextTick(c, at("2026-03-02T09:40:00Z"))).toBe(at("2026-03-02T10:00:00Z"));
    // 2026-03-02 is a Monday; the next tick after Monday 10:40 is the next Monday.
    expect(nextTick(c, at("2026-03-02T10:40:00Z"))).toBe(at("2026-03-09T09:00:00Z"));
  });
  test("day of month OR day of week when both are set", () => {
    const c = parseCron("0 0 13 * 5");
    expect(cronMatches(c, at("2026-03-13T00:00:00Z"))).toBe(true); // the 13th (a Friday too)
    expect(cronMatches(c, at("2026-03-06T00:00:00Z"))).toBe(true); // a Friday
    expect(cronMatches(c, at("2026-03-14T00:00:00Z"))).toBe(false);
  });
  test("Sunday is 0 and 7; leap day", () => {
    expect(cronMatches(parseCron("0 0 * * 7"), at("2026-03-01T00:00:00Z"))).toBe(true);
    expect(nextTick(parseCron("0 0 29 2 *"), at("2026-03-01T00:00:00Z"), 3 * 366 * 1440)).toBe(
      at("2028-02-29T00:00:00Z"),
    );
  });
});

describe("workflowCrons and dueSchedule", () => {
  const yaml = (crons: string[]) =>
    `on:\n  schedule:\n${crons.map((c) => `    - cron: '${c}'\n`).join("")}jobs: {}\n`;
  test("reads valid crons and reports bad ones", () => {
    const bad: string[] = [];
    expect(workflowCrons(yaml(["0 2 * * *", "nope"]), (c) => bad.push(c))).toEqual(["0 2 * * *"]);
    expect(bad).toEqual(["nope"]);
    expect(workflowCrons("on: push\n")).toEqual([]);
  });
  test("only the latest missed tick is due (no backlog)", () => {
    const now = at("2026-03-10T03:00:00Z");
    const due = dueSchedule(["30 2 * * *"], now, at("2026-03-01T02:30:00Z"));
    expect(due).toEqual({ tick: at("2026-03-10T02:30:00Z"), cron: "30 2 * * *" });
    expect(dueSchedule(["30 2 * * *"], now, at("2026-03-10T02:30:00Z"))).toBeUndefined();
  });
  test("a workflow never seen before only fires for a fresh tick", () => {
    const c = ["30 2 * * *"];
    expect(dueSchedule(c, at("2026-03-10T03:00:00Z"), undefined)).toBeUndefined();
    expect(dueSchedule(c, at("2026-03-10T02:40:00Z"), undefined)?.tick).toBe(
      at("2026-03-10T02:30:00Z"),
    );
  });
  test("at most once every 5 minutes", () => {
    const c = ["* * * * *"];
    const last = at("2026-03-10T03:00:00Z");
    expect(dueSchedule(c, at("2026-03-10T03:04:30Z"), last)).toBeUndefined();
    expect(dueSchedule(c, at("2026-03-10T03:05:10Z"), last)?.tick).toBe(at("2026-03-10T03:05:00Z"));
  });
  test("the later of several crons wins", () => {
    const due = dueSchedule(
      ["0 1 * * *", "0 2 * * *"],
      at("2026-03-10T03:00:00Z"),
      at("2026-03-09T00:00:00Z"),
    );
    expect(due?.cron).toBe("0 2 * * *");
  });
});
