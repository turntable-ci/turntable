import { describe, expect, test } from "bun:test";
import type { ActEvent } from "../src/events";
import { summarize } from "../src/events";
import { decide } from "../src/run-job";

const ev = (result: string): ActEvent[] => [
  { type: "job-start", jobId: "j", inferred: true, time: "t" },
  { type: "job-end", jobId: "j", result, time: "t" },
];

describe("decide with stub need jobs (#841)", () => {
  test("a failed stub makes act exit 1, but the job's own success is the result", () => {
    const r = decide({ state: "exited", exitCode: 1 }, summarize(ev("success")), true);
    expect(r.state).toBe("success");
  });

  test("a job's own failure stays a failure", () => {
    expect(decide({ state: "exited", exitCode: 1 }, summarize(ev("failure")), true).state).toBe(
      "failure",
    );
  });

  test("all needs succeeded (no failed stub): a non-zero exit after a recorded success is infra_error", () => {
    const r = decide({ state: "exited", exitCode: 1 }, summarize(ev("success")), false);
    expect(r.state).toBe("infra_error");
  });

  test("without stubs a non-zero exit with a success result is still not trusted", () => {
    expect(decide({ state: "exited", exitCode: 1 }, summarize(ev("success"))).state).toBe(
      "infra_error",
    );
  });

  test("no job result with stubs is still infra_error", () => {
    expect(decide({ state: "exited", exitCode: 1 }, summarize([]), true).state).toBe("infra_error");
  });

  test("a killed or lost exec is never read as success", () => {
    const sum = summarize(ev("success"));
    expect(decide({ state: "lost" }, sum, true).state).toBe("infra_error");
    expect(decide({ state: "killed", reason: "killed" }, sum, true).state).toBe("infra_error");
  });
});
