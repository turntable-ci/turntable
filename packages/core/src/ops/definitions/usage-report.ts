import { z } from "zod";
import { systemOrgId } from "../../audit/failures";
import { appendAudit, listAllOrgs, usageByDay, utcDayStart, type UsageDay } from "../../db";
import { defineOp } from "../define";

const DAY_MS = 86_400_000;

const row = z.object({
  day: z.string().describe("UTC day of the sandbox create, YYYY-MM-DD."),
  provider: z.string().describe("The provider kind, which is its berth id."),
  jobs: z.int().describe("Attempts that had a sandbox this day."),
  wall_minutes: z
    .number()
    .describe(
      "Sandbox create to confirmed destroy, summed. Where no destroy was confirmed, the attempt finish ends it.",
    ),
  est_cost_usd: z
    .number()
    .describe("Estimate from the berth catalog price, over the jobs that have a price."),
  priced_jobs: z.int().describe("How many of `jobs` the estimate covers."),
  avg_create_to_ready_ms: z.number().nullable(),
});

const input = z.object({
  days: z.int().min(1).max(92).default(7).describe("How many UTC days, ending today."),
});

const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const mapRow = (r: UsageDay) => ({
  day: r.day,
  provider: r.provider,
  jobs: r.jobs,
  wall_minutes: round3(r.wallMs / 60_000),
  est_cost_usd: round3(r.estCostMicroUsd / 1_000_000),
  priced_jobs: r.pricedJobs,
  avg_create_to_ready_ms: r.avgCreateToReadyMs,
});
const window = (now: number, days: number) => ({
  fromDay: new Date(utcDayStart(now) - (days - 1) * DAY_MS).toISOString().slice(0, 10),
  toDay: new Date(utcDayStart(now)).toISOString().slice(0, 10),
});
const totals = (rows: UsageDay[]) => ({
  total_jobs: rows.reduce((n, r) => n + r.jobs, 0),
  total_wall_minutes: round3(rows.reduce((n, r) => n + r.wallMs, 0) / 60_000),
  total_est_cost_usd: round3(rows.reduce((n, r) => n + r.estCostMicroUsd, 0) / 1_000_000),
});

export const usageReportOp = defineOp({
  name: "usage_report",
  summary: "Per UTC day and provider: jobs, sandbox minutes and estimated cost of the org.",
  description:
    "Returns, for the last `days` UTC days (today included, default 7, at most 92), one row per " +
    "day and provider with the number of jobs, the wall minutes of their sandboxes (create to " +
    "confirmed destroy), the estimated cost from the berth catalog's price and the mean " +
    "create-to-ready time. Each row is the sum of per-job rows recorded when the job finished, " +
    "so a total equals the sum of its jobs. The cost is an estimate (smallest size of the matching " +
    "container type) and covers only jobs on a priced provider (`priced_jobs`). Scoped to the " +
    "org, or to one project for a project-scoped token. Read-only.",
  input,
  output: z.object({
    rows: z.array(row),
    total_jobs: z.int(),
    total_wall_minutes: z.number(),
    total_est_cost_usd: z.number(),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "GET", path: "/usage/report" },
  async handler(ctx, inp) {
    const rows = await usageByDay(ctx.db, ctx.scope, window(ctx.now(), inp.days), ctx.now());
    return { rows: rows.map(mapRow), ...totals(rows) };
  },
});

export const instanceUsageReportOp = defineOp({
  name: "instance_usage_report",
  summary: "Per UTC day, org and provider: jobs, sandbox minutes and estimated cost.",
  description:
    "The instance view of `usage_report`: the same per-job rows summed per day, org and " +
    "provider, for pricing and cost routing. Org slugs come from the orgs' admins: untrusted " +
    "text. Only the instance administrator can call it. Read-only. Not an MCP tool.",
  input,
  output: z.object({
    rows: z.array(row.extend({ org: z.string().describe("The org slug.") })),
    total_jobs: z.int(),
    total_wall_minutes: z.number(),
    total_est_cost_usd: z.number(),
  }),
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/instance/usage-report" },
  mcp: false,
  async handler(ctx, inp) {
    const rows = await usageByDay(ctx.db, undefined, window(ctx.now(), inp.days), ctx.now());
    const slugs = new Map((await listAllOrgs(ctx.db)).map((o) => [o.id, o.slug]));
    await appendAudit(
      ctx.db,
      { orgId: await systemOrgId(ctx.db) },
      {
        principalKind: "instance",
        principalId: ctx.principal.id,
        op: "instance_usage_report",
        effect: "read",
        outcome: "ok",
        input: { days: inp.days },
      },
    );
    return {
      rows: rows.map((r) => ({ org: slugs.get(r.orgId) ?? r.orgId, ...mapRow(r) })),
      ...totals(rows),
    };
  },
});
