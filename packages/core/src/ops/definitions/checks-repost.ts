import { z } from "zod";
import { assertTryRunVisible } from "../try-visibility";
import { getRunRow, markRunChecksRepost } from "../../db/repos";
import { defineOp } from "../define";
import { OpError } from "../errors";

export const checksRepost = defineOp({
  name: "checks_repost",
  // A repost writes to the forge under the App: a person's call, not an agent's.
  mcp: false,
  summary: "Re-post the GitHub check runs of a finished run from its stored job results.",
  description:
    "For a run whose checks are green or red here but missing on GitHub (`checks_for_sha` shows " +
    "`posted: false`). Forgets the stored check ids of the run's finished jobs and queues them " +
    "for the check reporter, which creates and completes each check again from the stored " +
    "result, at any run age. Idempotent per commit and check name: a check of that name that " +
    "already exists on GitHub is updated, not duplicated, so calling it twice is safe. Jobs not finished " +
    "yet are left to their own events. The posting happens in the reporter's next sweep, a few " +
    "seconds later; poll `checks_for_sha`. Needs the release_operator role. Writes and is " +
    "audited. Not available over MCP.",
  input: z.object({ run_id: z.string().min(1).max(64) }),
  output: z.object({
    run_id: z.string(),
    queued: z.array(z.string()).describe("Job keys whose checks will be posted again."),
    unfinished: z.array(z.string()).describe("Job keys left alone: not finished."),
  }),
  auditDetail: (o) => ({ queued: o.queued.length, unfinished: o.unfinished.length }),
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/runs/{run_id}/checks/repost" },
  async handler(ctx, input) {
    const target = await getRunRow(ctx.db, ctx.scope, input.run_id);
    if (!target) throw new OpError("not_found", "run not found");
    assertTryRunVisible(ctx, target);
    const out = await markRunChecksRepost(ctx.db, ctx.scope, input.run_id);
    if (!out) throw new OpError("not_found", "run not found");
    return { run_id: input.run_id, queued: out.marked, unfinished: out.unfinished };
  },
});
