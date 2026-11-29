import { z } from "zod";
import { systemOrgId } from "../../audit/failures";
import { appendAudit, cacheUsageByOrgClass, listAllOrgs } from "../../db";
import { defineOp } from "../define";

export const instanceCacheUsageOp = defineOp({
  name: "instance_cache_usage",
  summary: "Job cache bytes per org and trust class, for the instance administrator.",
  description:
    "Reports, per org and trust class, the bytes and entries of committed cache entries and the " +
    "bytes and entries of pending reservations (uploads that have not committed), plus the totals, " +
    "for capacity checks against the disk and backup limits. Counts and sizes only: no key, " +
    "version, project or blob content. Read from the database, so it is the same in every process. " +
    "Org slugs come from the orgs' admins: untrusted text. Only the instance administrator can call it. Read-only. Not an MCP tool.",
  input: z.object({}),
  output: z.object({
    total_committed_bytes: z.int(),
    total_pending_bytes: z.int(),
    orgs: z.array(
      z.object({
        org: z.string().describe("The org slug."),
        committed_bytes: z.int(),
        pending_bytes: z.int(),
        classes: z.array(
          z.object({
            class: z.string().describe("The trust class of the job that wrote the entries."),
            committed_bytes: z.int(),
            committed_entries: z.int(),
            pending_bytes: z.int().describe("Reserved by uploads that have not committed."),
            pending_entries: z.int(),
          }),
        ),
      }),
    ),
  }),
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/instance/cache-usage" },
  mcp: false,
  async handler(ctx) {
    const rows = await cacheUsageByOrgClass(ctx.db);
    const slugs = new Map((await listAllOrgs(ctx.db)).map((o) => [o.id, o.slug]));
    const byOrg = new Map<string, typeof rows>();
    for (const r of rows) byOrg.set(r.orgId, [...(byOrg.get(r.orgId) ?? []), r]);
    const sum = (xs: typeof rows, f: (r: (typeof rows)[number]) => number) =>
      xs.reduce((n, r) => n + f(r), 0);
    const orgs = [...byOrg.entries()]
      .map(([id, rs]) => ({
        org: slugs.get(id) ?? id,
        committed_bytes: sum(rs, (r) => r.committedBytes),
        pending_bytes: sum(rs, (r) => r.pendingBytes),
        classes: rs.map((r) => ({
          class: r.klass,
          committed_bytes: r.committedBytes,
          committed_entries: r.entries,
          pending_bytes: r.pendingBytes,
          pending_entries: r.pendingEntries,
        })),
      }))
      .toSorted((a, b) => a.org.localeCompare(b.org));
    await appendAudit(
      ctx.db,
      { orgId: await systemOrgId(ctx.db) },
      {
        principalKind: "instance",
        principalId: ctx.principal.id,
        op: "instance_cache_usage",
        effect: "read",
        outcome: "ok",
        input: { orgs: orgs.length },
      },
    );
    return {
      total_committed_bytes: sum(rows, (r) => r.committedBytes),
      total_pending_bytes: sum(rows, (r) => r.pendingBytes),
      orgs,
    };
  },
});
