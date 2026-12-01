import { describe, expect, test } from "bun:test";
import { formatTable, percentile, sampleFromJobs, summarize } from "./bench-ci-speed";

describe("bench-ci-speed", () => {
  test("percentile uses nearest rank", () => {
    const v = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(10);
    expect(percentile(v, 95)).toBe(19);
    expect(percentile([5], 95)).toBe(5);
    expect(() => percentile([], 50)).toThrow();
  });

  test("summarize and table", () => {
    const row = summarize({
      label: "x",
      repo: "o/r",
      samples: [
        { queueS: 1, wallS: 10 },
        { queueS: 3, wallS: 30 },
      ],
    });
    expect(row).toMatchObject({ n: 2, queueP50: 1, queueP95: 3, wallP50: 10, wallP95: 30 });
    expect(formatTable([row])).toContain("| x | o/r | 2 | 1.0 | 3.0 | 10.0 | 30.0 |");
  });

  test("sampleFromJobs computes queue and wall, skips incomplete runs", () => {
    const jobs = [
      {
        created_at: "2026-01-01T00:00:00Z",
        started_at: "2026-01-01T00:00:04Z",
        completed_at: "2026-01-01T00:01:04Z",
      },
      {
        created_at: "2026-01-01T00:00:00Z",
        started_at: "2026-01-01T00:00:10Z",
        completed_at: "2026-01-01T00:02:04Z",
      },
    ];
    expect(sampleFromJobs(jobs)).toEqual({ queueS: 4, wallS: 120 });
    expect(
      sampleFromJobs([{ created_at: jobs[0]!.created_at, started_at: null, completed_at: null }]),
    ).toBeNull();
  });
});
