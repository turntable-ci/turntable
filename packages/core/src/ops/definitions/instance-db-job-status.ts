// `instance_db_job_status` (#1018): the outcome of a background job started by `instance_db_stats`
// or `instance_db_vacuum`. Instance administrator only, REST only.
import { z } from "zod";
import { getAdminJob } from "../../db/admin-jobs";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const instanceDbJobStatusOp = defineOp({
  name: "instance_db_job_status",
  summary: "State and result of a database job (stats scan or vacuum) by job id.",
  description:
    "Reads a job started by `instance_db_stats` or `instance_db_vacuum`: `state` is `running`, `done` or `failed`, " +
    "`phase` says what it is doing, and `result` holds the job's output once it is done (for a vacuum: the mode, " +
    "the database and WAL bytes before and after, and the bytes freed; for a stats scan: the table and index " +
    "sizes). `error` holds the reason when it failed. Jobs are kept in the server's memory, the last 20 finished " +
    "ones: after a restart the id is unknown and the op says so (a vacuum that was interrupted is rolled back, " +
    "nothing is half done). Poll it every few seconds. Only the instance administrator can call it. Read-only. " +
    "Not an MCP tool.",
  input: z.object({
    job_id: z.string().min(1).max(64).describe("The `job_id` the starting op returned."),
  }),
  output: z.object({
    job_id: z.string(),
    kind: z.string(),
    state: z.enum(["running", "done", "failed"]),
    phase: z.string(),
    started_at: z.int(),
    finished_at: z.int().nullable(),
    result: z.record(z.string(), z.unknown()).nullable(),
    error: z.string().nullable(),
  }),
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "GET", path: "/instance/db-jobs/{job_id}" },
  mcp: false,
  async handler(_ctx, i) {
    const j = getAdminJob(i.job_id);
    if (!j)
      throw new OpError("not_found", "no such job (jobs are forgotten when the server restarts)");
    return {
      job_id: j.id,
      kind: j.kind,
      state: j.state,
      phase: j.phase,
      started_at: j.startedAt,
      finished_at: j.finishedAt,
      result: j.result,
      error: j.error,
    };
  },
});
