import { expect, test } from "bun:test";
import { chainedAudit } from "../src/db";
import { placeJob } from "../src/scheduler/placement";
import { recordPlacement } from "../src/scheduler/placement-record";
import { seedWorld } from "./ops-helpers";

test("a placement is recorded with every candidate and the choice", async () => {
  const { db, a } = await seedWorld();
  const info = (name: string, egressPolicy: string[]) =>
    ({ name, isolation: "gvisor", os: ["linux"], network: { egressPolicy } }) as never;
  const d = placeJob(
    [
      { info: info("p1", ["none", "open"]), price: 1 },
      { info: info("p2", ["open"]), price: 0.5 },
    ],
    { os: "linux", minIsolation: "container", egress: "none", secretBearing: false },
    "cost",
  );
  await recordPlacement(db, a.scope, { runId: "run1", jobId: "job1" }, d);
  const rows = await chainedAudit(db, a.orgId, 0, 10);
  const row = rows.find((r) => r.op === "placement.choose");
  expect(row).toBeDefined();
  const input = JSON.parse(row!.input as string);
  expect(input).toMatchObject({ runId: "run1", chosen: "p1", policy: "cost" });
  expect(input.candidates).toContainEqual({ provider: "p2", rejected: "egress" });
});

test("a record with many candidates stays valid JSON under the audit input limit", async () => {
  const { db, a } = await seedWorld();
  const cands = Array.from({ length: 60 }, (_, i) => ({
    info: {
      name: `provider-name-${String(i).padStart(3, "0")}`,
      isolation: "gvisor",
      os: ["linux"],
      network: { egressPolicy: ["none"] },
    } as never,
    price: i + 1,
  }));
  const d = placeJob(
    cands,
    { os: "linux", minIsolation: "container", egress: "none", secretBearing: false },
    "cost",
  );
  await recordPlacement(db, a.scope, { runId: "run2", jobId: "job2" }, d);
  const rows = await chainedAudit(db, a.orgId, 0, 10);
  const row = rows.find((r) => r.op === "placement.choose");
  const input = JSON.parse(row!.input as string);
  expect(input.chosen).toBe("provider-name-000");
  expect(input.candidateCount).toBe(60);
  expect(input.candidates.length).toBeLessThan(60);
});
