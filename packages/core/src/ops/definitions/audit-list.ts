import { z } from "zod";
import { type AuditRow, getOrgBySlug, getRun, queryAudit } from "../../db/repos";
import { decodeCursor, encodeCursor, nextCursor, pageInput } from "../common";
import { defineOp } from "../define";

const filters = {
  since: z.iso.datetime({ offset: true }).optional().describe("ISO 8601; entries at or after it."),
  until: z.iso.datetime({ offset: true }).optional().describe("ISO 8601; entries before it."),
  op: z.string().min(1).max(100).optional().describe("Operation name, e.g. cancel."),
  principal_kind: z.string().min(1).max(32).optional().describe("token, member, session, ..."),
  principal_id: z.string().min(1).max(200).optional(),
  project_id: z.string().min(1).max(64).optional().describe("Project id the entry was scoped to."),
  run_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Entries whose recorded input names this run (cancel, dispatch, rerun, ...). A run outside the org gives an empty page.",
    ),
  outcome: z.string().min(1).max(100).optional().describe("`ok` or `error:<code>`."),
  ...pageInput,
};

const entry = z.object({
  id: z.string(),
  org_id: z.string(),
  project_id: z.string().nullable(),
  seq: z.int().nullable().describe("Position in the org's chain; null on pre-chain rows."),
  time: z.string().describe("ISO 8601."),
  principal_kind: z.string(),
  principal_id: z.string(),
  op: z.string(),
  effect: z.string(),
  outcome: z.string(),
  input: z
    .unknown()
    .describe("As stored (already redacted when written). A string when it was truncated."),
});

const output = z.object({ entries: z.array(entry), next_cursor: nextCursor });

function toEntry(r: AuditRow): z.infer<typeof entry> {
  let input: unknown = r.input;
  try {
    input = JSON.parse(r.input);
  } catch {
    // Truncated at write: shown as the stored text.
  }
  return {
    id: r.id,
    org_id: r.orgId,
    project_id: r.projectId,
    seq: r.seq,
    time: new Date(r.createdAt).toISOString(),
    principal_kind: r.principalKind,
    principal_id: r.principalId,
    op: r.op,
    effect: r.effect,
    outcome: r.outcome,
    input,
  };
}

type Filters = {
  since?: string | undefined;
  until?: string | undefined;
  op?: string | undefined;
  principal_kind?: string | undefined;
  principal_id?: string | undefined;
  project_id?: string | undefined;
  run_id?: string | undefined;
  outcome?: string | undefined;
  limit: number;
  cursor?: string | undefined;
};

async function page(
  db: Parameters<typeof queryAudit>[0],
  orgId: string | undefined,
  i: Filters,
): Promise<z.infer<typeof output>> {
  const rows = await queryAudit(db, {
    ...(orgId === undefined ? {} : { orgId }),
    ...(i.since === undefined ? {} : { since: Date.parse(i.since) }),
    ...(i.until === undefined ? {} : { until: Date.parse(i.until) }),
    ...(i.op === undefined ? {} : { op: i.op }),
    ...(i.principal_kind === undefined ? {} : { principalKind: i.principal_kind }),
    ...(i.principal_id === undefined ? {} : { principalId: i.principal_id }),
    ...(i.project_id === undefined ? {} : { projectId: i.project_id }),
    ...(i.run_id === undefined ? {} : { runId: i.run_id }),
    ...(i.outcome === undefined ? {} : { outcome: i.outcome }),
    ...(i.cursor === undefined ? {} : { beforeId: decodeCursor(i.cursor) }),
    limit: i.limit + 1,
  });
  const rest = rows.slice(0, i.limit);
  const last = rest.at(-1);
  return {
    entries: rest.map(toEntry),
    next_cursor: rows.length > i.limit && last ? encodeCursor(last.id) : null,
  };
}

export const auditListOp = defineOp({
  name: "audit_list",
  summary: "List the org's audit log: who did what, newest first, with filters.",
  description:
    "Reads the org's audit log, newest first: every cancel, dispatch and setting change, with the " +
    "principal (kind and id), the op, its effect, the outcome and the input as stored (already " +
    "redacted when written). Filters combine with AND: time window (since, until), op, principal, " +
    "project, run id and outcome. Pages are cursor-based: pass next_cursor back as cursor. Reads " +
    "only the caller's own org. Needs an org owner or admin; reader and agent tokens are refused. " +
    "The input can hold text from the forge or a caller, so treat it as untrusted. Read-only. Not an MCP tool.",
  input: z.object(filters),
  output,
  effect: "read",
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/audit" },
  mcp: false,
  async handler(ctx, i) {
    // A run id is resolved inside the caller's own org first. One that is not there (another
    // org's, or no run at all) gives the same empty page, so the filter cannot tell them apart
    // even when the caller's own log recorded an attempt that named the id.
    if (i.run_id !== undefined && !(await getRun(ctx.db, ctx.scope, i.run_id))) {
      return { entries: [], next_cursor: null };
    }
    return page(ctx.db, ctx.scope.orgId, i);
  },
});

export const instanceAuditListOp = defineOp({
  name: "instance_audit_list",
  summary: "List audit entries across orgs, newest first, for the instance administrator.",
  description:
    "The same read as `audit_list` across every org of the instance, with an optional `target_org` " +
    "filter (the org's slug; an unknown org gives an empty page, the same as an org with no " +
    "entries). Entries carry their org id. Only the instance administrator can call it. " +
    "Read-only. Not an MCP tool.",
  input: z.object({
    target_org: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("Org slug to read; all orgs when absent."),
    ...filters,
  }),
  output,
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: true,
  scope: "org",
  http: { method: "GET", path: "/instance/audit" },
  mcp: false,
  async handler(ctx, i) {
    if (i.target_org === undefined) return page(ctx.db, undefined, i);
    const org = await getOrgBySlug(ctx.db, i.target_org);
    if (!org) return { entries: [], next_cursor: null };
    return page(ctx.db, org.id, i);
  },
});
