import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { FleetSandbox, Provider, ReapGuard } from "@turntable/provider-sdk";
import { createAttempt, createJob, type Db } from "../src/db";
import { listEvents } from "../src/db/repos/events";
import * as s from "../src/db/schema";
import {
  AGE_SLACK_MS,
  ALERT_EVERY_MS,
  ATTEMPT_LABEL,
  INSTANCE_LABEL,
  FINISHED_GRACE_MS,
  TRANSITIONAL_MAX_MS,
  UNKNOWN_GRACE_MS,
  createSandboxReaper,
  type ReaperAlert,
} from "../src/scheduler/sandbox-reaper";
import { seedWorld, type Tenant } from "./ops-helpers";

const NOW = 1_800_000_000_000;
const FLEET_LABEL = "fleet";
const ME = "inst-me";
const HOUR = 3_600_000;
let db: Db;
let a: Tenant;
let clock: number;
let logs: string[];
let alerts: ReaperAlert[];

/** A fake provider: a fleet of sandboxes (ours carry the fleet label), reap checks it like the real one. */
class FakeFleet {
  boxes = new Map<string, FleetSandbox & { foreign?: boolean }>();
  deleted: string[] = [];
  reapCalls: string[] = [];
  listCalls = 0;
  failList = false;
  asProvider(): Provider {
    return {
      listFleet: async () => {
        this.listCalls++;
        if (this.failList) throw new Error("listing failed");
        return [...this.boxes.values()].filter((b) => !b.foreign);
      },
      reap: async (id: string, guard: ReapGuard) => {
        this.reapCalls.push(id);
        const b = this.boxes.get(id);
        if (!b) return "gone";
        if (b.foreign || b.labels[FLEET_LABEL] !== "1") throw new Error("not labelled");
        if (guard.states && !guard.states.includes(b.state)) return "changed";
        if (guard.stateSinceBefore !== undefined && !(b.stateSince < guard.stateSinceBefore))
          return "changed";
        if (guard.createdBefore !== undefined && !(b.createdAt < guard.createdBefore))
          return "changed";
        this.boxes.delete(id);
        this.deleted.push(id);
        return "deleted";
      },
    } as unknown as Provider;
  }
  add(
    id: string,
    o: {
      state?: string;
      age?: number;
      since?: number;
      attempt?: string;
      foreign?: boolean;
      /** The instance label: ours by default, `none` for one made before the label, or another id. */
      instance?: string | "none";
    } = {},
  ): void {
    const createdAt = clock - (o.age ?? 2 * HOUR);
    this.boxes.set(id, {
      id,
      name: id,
      labels: {
        [FLEET_LABEL]: o.foreign ? "0" : "1",
        ...(o.attempt ? { [ATTEMPT_LABEL]: o.attempt } : {}),
        ...((o.instance ?? ME) === "none" ? {} : { [INSTANCE_LABEL]: o.instance ?? ME }),
      },
      createdAt,
      state: o.state ?? "started",
      stateSince: o.since ?? createdAt,
      ...(o.foreign ? { foreign: true } : {}),
    });
  }
}

let fleet: FakeFleet;

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  clock = NOW;
  logs = [];
  alerts = [];
  fleet = new FakeFleet();
});

async function attempt(
  state: string,
  over: { finishedAt?: number | null; lease?: number | null; ttl?: number | null } = {},
): Promise<string> {
  const job = (await createJob(db, a.scope, {
    runId: a.runId,
    jobKey: `j-${Math.random().toString(36).slice(2)}`,
    name: "j",
  }))!;
  const at = (await createAttempt(db, a.scope, { jobId: job.id, provider: "fake" }))!;
  await db.orm
    .update(s.jobAttempts)
    .set({
      state,
      finishedAt: over.finishedAt === undefined ? null : over.finishedAt,
      leaseExpiresAt: over.lease === undefined ? null : over.lease,
      sandboxTtlSeconds: over.ttl === undefined ? null : over.ttl,
    })
    .where(eq(s.jobAttempts.id, at.id));
  return at.id;
}

const reaper = (mode: "on" | "dry-run" | "off" = "on", extra: { maxDeletes?: number } = {}) =>
  createSandboxReaper({
    db,
    providers: () => fleet.asProvider(),
    providerNames: ["fake"],
    mode,
    instanceId: ME,
    now: () => clock,
    intervalMs: 1000,
    log: (m) => logs.push(m),
    onAlert: (x) => alerts.push(x),
    ...extra,
  });

describe("each reason deletes", () => {
  test("error state", async () => {
    fleet.add("sbx-err", { state: "error", age: 60_000 });
    const r = await reaper().tick();
    expect(r.actions).toEqual([{ sandboxId: "sbx-err", reason: "error_state" }]);
    expect(fleet.deleted).toEqual(["sbx-err"]);
  });

  test("transitional state over 30 minutes, not under", async () => {
    fleet.add("sbx-stuck", { state: "starting", since: clock - TRANSITIONAL_MAX_MS - 1000 });
    fleet.add("sbx-fresh", { state: "stopping", since: clock - 60_000, age: 60_000 });
    const r = await reaper().tick();
    expect(r.actions).toEqual([{ sandboxId: "sbx-stuck", reason: "stuck_transitional" }]);
    expect(fleet.boxes.has("sbx-fresh")).toBe(true);
  });

  test("owner finished, after its grace", async () => {
    const done = await attempt("failure", { finishedAt: clock - 2 * FINISHED_GRACE_MS });
    const recent = await attempt("success", { finishedAt: clock - 1000 });
    fleet.add("sbx-done", { attempt: done });
    fleet.add("sbx-recent", { attempt: recent });
    const r = await reaper().tick();
    expect(r.actions).toEqual([{ sandboxId: "sbx-done", reason: "attempt_finished" }]);
    expect(fleet.boxes.has("sbx-recent")).toBe(true);
  });

  test("owner unknown (no label, or an id nothing has), after its grace", async () => {
    fleet.add("sbx-nolabel");
    fleet.add("sbx-ghost", { attempt: "no-such-attempt" });
    fleet.add("sbx-new", { age: UNKNOWN_GRACE_MS - 1000 });
    const r = await reaper().tick();
    expect(r.actions.map((x) => [x.sandboxId, x.reason]).toSorted()).toEqual([
      ["sbx-ghost", "attempt_unknown"],
      ["sbx-nolabel", "attempt_unknown"],
    ]);
    expect(fleet.boxes.has("sbx-new")).toBe(true);
  });

  test("owner found by its recorded sandbox id when the label is missing", async () => {
    const id = await attempt("failure", { finishedAt: clock - 2 * FINISHED_GRACE_MS });
    await db.orm
      .update(s.jobAttempts)
      .set({ sandboxId: "sbx-old" })
      .where(eq(s.jobAttempts.id, id));
    fleet.add("sbx-old");
    expect((await reaper().tick()).actions).toEqual([
      { sandboxId: "sbx-old", reason: "attempt_finished" },
    ]);
  });

  test("owner on no controller: queued, or running with a long-lapsed lease", async () => {
    const queued = await attempt("queued");
    const lapsed = await attempt("running", { lease: clock - HOUR });
    fleet.add("sbx-queued", { attempt: queued });
    fleet.add("sbx-lapsed", { attempt: lapsed });
    const r = await reaper().tick();
    expect(r.actions.map((x) => x.reason)).toEqual(["attempt_not_running", "attempt_not_running"]);
    expect(fleet.deleted.toSorted()).toEqual(["sbx-lapsed", "sbx-queued"]);
  });

  test("older than the job's cap plus grace", async () => {
    const id = await attempt("queued", { ttl: 3600 });
    fleet.add("sbx-old", { attempt: id, age: 3600_000 + AGE_SLACK_MS + 60_000 });
    expect((await reaper().tick()).actions).toEqual([{ sandboxId: "sbx-old", reason: "over_age" }]);
  });

  test("archived", async () => {
    fleet.add("sbx-arch", { state: "archived", age: 60_000 });
    expect((await reaper().tick()).actions).toEqual([
      { sandboxId: "sbx-arch", reason: "archived" },
    ]);
  });
});

describe("what is left alone", () => {
  test("a running attempt with a live lease (an adopted exec included) is not reaped for owner or age", async () => {
    const id = await attempt("running", { lease: clock + 30_000, ttl: 600 });
    fleet.add("sbx-run", { attempt: id, age: 10 * HOUR });
    const r = await reaper().tick();
    expect(r.actions).toEqual([]);
    expect(fleet.reapCalls).toEqual([]);
  });

  test("never touches foreign labels: not listed, and a direct reap of one is refused", async () => {
    fleet.add("sbx-foreign", { state: "error", foreign: true });
    fleet.add("sbx-own", { state: "error" });
    await reaper().tick();
    expect(fleet.deleted).toEqual(["sbx-own"]);
    expect(fleet.boxes.has("sbx-foreign")).toBe(true);
    expect(fleet.reapCalls).not.toContain("sbx-foreign");
    await expect(fleet.asProvider().reap!("sbx-foreign", {})).rejects.toThrow();
    expect(fleet.boxes.has("sbx-foreign")).toBe(true);
  });

  test("another instance's sandbox is never reaped, whatever its state, owner or age", async () => {
    const done = await attempt("failure", { finishedAt: clock - 2 * HOUR });
    fleet.add("sbx-other-err", { state: "error", instance: "inst-other" });
    fleet.add("sbx-other-arch", { state: "archived", instance: "inst-other" });
    fleet.add("sbx-other-done", { attempt: done, instance: "inst-other" });
    fleet.add("sbx-other-old", { age: 100 * HOUR, instance: "inst-other" });
    fleet.add("sbx-other-stuck", {
      state: "starting",
      since: clock - HOUR,
      instance: "inst-other",
    });
    const r = await reaper().tick();
    expect(r.actions).toEqual([]);
    expect(fleet.reapCalls).toEqual([]);
    expect(fleet.boxes.size).toBe(5);
  });

  test("a sandbox with our fleet label but no instance label: only error, archived, stuck and 2x age", async () => {
    const done = await attempt("failure", { finishedAt: clock - 2 * HOUR });
    const queued = await attempt("queued", { ttl: 600 });
    const queuedOld = await attempt("queued", { ttl: 600 });
    const none = { instance: "none" } as const;
    fleet.add("legacy-err", { state: "error", ...none });
    fleet.add("legacy-arch", { state: "archived", ...none });
    fleet.add("legacy-stuck", { state: "stopping", since: clock - HOUR, ...none });
    // the owner-based and plain age reasons do not apply
    fleet.add("legacy-unknown", { ...none });
    fleet.add("legacy-finished", { attempt: done, ...none });
    fleet.add("legacy-not-running", {
      attempt: queued,
      age: 2 * (600_000 + AGE_SLACK_MS) - 1000,
      ...none,
    });
    // past twice the cap does
    fleet.add("legacy-over-age", {
      attempt: queuedOld,
      age: 2 * (600_000 + AGE_SLACK_MS) + 1000,
      ...none,
    });
    const r = await reaper().tick();
    expect(r.actions.map((x) => [x.sandboxId, x.reason]).toSorted()).toEqual([
      ["legacy-arch", "archived"],
      ["legacy-err", "error_state"],
      ["legacy-over-age", "over_age"],
      ["legacy-stuck", "stuck_transitional"],
    ]);
    for (const k of ["legacy-unknown", "legacy-finished", "legacy-not-running"]) {
      expect(fleet.boxes.has(k)).toBe(true);
    }
  });

  test("a sandbox that changed since the listing (guard fails on the fresh get) is kept", async () => {
    fleet.add("sbx-flip", { state: "error", age: 60_000 });
    const p = fleet.asProvider();
    const list = p.listFleet!;
    p.listFleet = async () => {
      const l = await list();
      fleet.boxes.get("sbx-flip")!.state = "started"; // recovered after the listing
      return l;
    };
    const r = await createSandboxReaper({
      db,
      providers: () => p,
      providerNames: ["fake"],
      mode: "on",
      instanceId: ME,
      now: () => clock,
    }).tick();
    expect(r.actions).toEqual([]);
    expect(fleet.boxes.has("sbx-flip")).toBe(true);
  });

  test("an unreadable fleet deletes nothing and does not throw", async () => {
    fleet.add("sbx-err", { state: "error" });
    fleet.failList = true;
    const r = await reaper().tick();
    expect(r.actions).toEqual([]);
    expect(fleet.deleted).toEqual([]);
    expect(logs.join("\n")).toContain("skipped fake");
  });
});

describe("modes, bounds and the alert", () => {
  test("dry-run logs what it would delete and deletes nothing", async () => {
    fleet.add("sbx-err", { state: "error" });
    const r = await reaper("dry-run").tick();
    expect(r.actions).toEqual([{ sandboxId: "sbx-err", reason: "error_state" }]);
    expect(fleet.reapCalls).toEqual([]);
    expect(logs.join("\n")).toContain("would delete sbx-err (error_state)");
    expect(alerts).toEqual([]);
  });

  test("off lists nothing", async () => {
    fleet.add("sbx-err", { state: "error" });
    await reaper("off").tick();
    expect(fleet.listCalls).toBe(0);
  });

  test("each deletion is audited with its id and reason", async () => {
    fleet.add("sbx-err", { state: "error" });
    await reaper().tick();
    expect(logs).toContain("sandbox reaper: deleted sbx-err (error_state)");
  });

  test("api use is rate limited and deletions per tick are capped", async () => {
    for (let i = 0; i < 5; i++) fleet.add(`sbx-${i}`, { state: "error" });
    const r = reaper("on", { maxDeletes: 2 });
    expect((await r.tick()).actions.length).toBe(2);
    expect((await r.tick()).listed).toBe(0); // inside the interval: no request
    expect(fleet.listCalls).toBe(1);
    clock += 2000;
    expect((await r.tick()).actions.length).toBe(2);
  });

  test("the alert lands in each org's event feed, once, with counts by reason", async () => {
    const done = await attempt("failure", { finishedAt: clock - 2 * FINISHED_GRACE_MS });
    fleet.add("sbx-done", { attempt: done });
    fleet.add("sbx-err", { state: "error" }); // no attempt, so no org: log only
    const r = reaper();
    expect((await r.tick()).alerted).toBe(true);
    const evs = await listEvents(
      db,
      { orgId: a.scope.orgId },
      {
        after: 0,
        limit: 50,
        types: ["infra.sandbox_reaped"],
      },
    );
    expect(evs).toHaveLength(1);
    expect(evs[0]!.runId).toBeNull();
    expect(JSON.parse(evs[0]!.payload)).toMatchObject({
      deleted: 1,
      by_reason: { attempt_finished: 1 },
    });
    clock += 5000;
    fleet.add("sbx-err2", { state: "error" });
    expect((await r.tick()).alerted).toBe(false);
    expect(
      await listEvents(
        db,
        { orgId: a.scope.orgId },
        { after: 0, limit: 50, types: ["infra.sandbox_reaped"] },
      ),
    ).toHaveLength(1);
  });

  test("one alert per hour, with counts by reason", async () => {
    const r = reaper();
    fleet.add("sbx-1", { state: "error" });
    fleet.add("sbx-2", { state: "archived" });
    expect((await r.tick()).alerted).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.deleted).toBe(2);
    expect(alerts[0]!.byReason).toEqual({ error_state: 1, archived: 1 });
    expect(logs.some((l) => l.startsWith("ALERT sandbox reaper deleted 2"))).toBe(true);
    // More deletions inside the hour: no second alert, the counts carry over.
    clock += 5000;
    fleet.add("sbx-3", { state: "error" });
    expect((await r.tick()).alerted).toBe(false);
    clock += ALERT_EVERY_MS;
    fleet.add("sbx-4", { state: "error" });
    expect((await r.tick()).alerted).toBe(true);
    expect(alerts[1]!.deleted).toBe(2);
    // Nothing deleted, nothing to say.
    clock += ALERT_EVERY_MS + 5000;
    expect((await r.tick()).alerted).toBe(false);
    expect(alerts).toHaveLength(2);
  });
});
