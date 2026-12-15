// Test timings and sharding (#1039): a job uploads its JUnit XML, and a later job asks which test
// files belong to its shard. The XML is untrusted: parseJunit is bounded and never expands an
// entity. Only per-file durations are stored, not test names.
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  getShardPlan,
  listTestDurations,
  MAX_TIMING_PAIRS,
  putShardPlan,
  recordTestTimings,
  TIMING_BATCHES,
} from "../../db/repos";
import {
  cleanTestPath,
  FILE_MAX_CHARS,
  JUNIT_MAX_BYTES,
  JunitError,
  parseJunit,
} from "../../test-timing/junit";
import { median, planShards } from "../../test-timing/shard";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";

const MAX_SHARDS = 256;
const MAX_FILES = 20_000;
const DEFAULT_RUNS = 10;

const workflowField = z
  .string()
  .min(1)
  .max(256)
  .describe("The workflow, as its path or name. Timings are kept per workflow and job.");
const jobField = z.string().min(1).max(128).describe("The job id within the workflow.");
const runsField = z
  .int()
  .min(1)
  .max(TIMING_BATCHES)
  .default(DEFAULT_RUNS)
  .describe(`How many of the newest uploads to take the median over, 1 to ${TIMING_BATCHES}.`);

function projectScope(ctx: OpContext): { orgId: string; projectId: string } {
  if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
  return { orgId: ctx.scope.orgId, projectId: ctx.scope.projectId };
}

export const uploadTestTimings = defineOp({
  name: "upload_test_timings",
  summary: "Record per-file test durations from a job's JUnit XML.",
  description:
    "Parses JUnit XML (any JUnit reporter, including `bun test --reporter=junit`) and stores the " +
    "summed duration of each test file for a workflow and job, so shard_test_files can balance " +
    `later runs. Keeps the newest ${TIMING_BATCHES} uploads per workflow and job and drops older ` +
    "ones. Only file paths and durations are stored: no test or case names. A test case is " +
    "attributed to its `file` attribute, else its test suite's file or path-like name, else a " +
    "path-like `classname`; cases with none are counted as unattributed and skipped. The XML is " +
    `untrusted and parsed with fixed caps (${JUNIT_MAX_BYTES} bytes, no entity expansion). ` +
    "Needs a token of at least operator role.",
  input: z.object({
    workflow: workflowField,
    job: jobField,
    junit_xml: z
      .string()
      .min(1)
      .max(JUNIT_MAX_BYTES)
      .describe("The JUnit XML text. Large: it is left out of the audit log."),
  }),
  output: z.object({
    batch_id: z.string(),
    files: z.int().describe("Test files with a duration recorded."),
    tests: z.int().describe("Test cases read."),
    unattributed: z.int().describe("Test cases with no file, skipped."),
    retained_uploads: z.int().describe("Uploads now kept for this workflow and job."),
  }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  logOmitFields: ["junit_xml"],
  maxBodyBytes: JUNIT_MAX_BYTES * 2 + 4096,
  http: { method: "POST", path: "/test-timings" },
  async handler(ctx, input) {
    const scope = projectScope(ctx);
    let parsed;
    try {
      parsed = parseJunit(input.junit_xml);
    } catch (e) {
      if (e instanceof JunitError) throw new OpError("invalid_input", `junit_xml: ${e.message}`);
      throw e;
    }
    if (parsed.files.length === 0) {
      throw new OpError(
        "invalid_input",
        "junit_xml has no test case with a usable file; nothing to record",
      );
    }
    let res;
    try {
      res = await recordTestTimings(ctx.db, scope, {
        workflow: input.workflow,
        job: input.job,
        files: parsed.files,
        now: ctx.now(),
      });
    } catch (e) {
      if (e instanceof Error && e.message === "too many pairs") {
        throw new OpError(
          "conflict",
          `this project already has timings for ${MAX_TIMING_PAIRS} workflow and job pairs`,
        );
      }
      throw e;
    }
    return {
      batch_id: res.batchId,
      files: parsed.files.length,
      tests: parsed.tests,
      unattributed: parsed.unattributed,
      retained_uploads: res.retainedBatches,
    };
  },
});

/** Each file's median over its durations, keyed by the path as recorded. */
async function medians(
  ctx: OpContext,
  q: { workflow: string; job: string; runs: number },
): Promise<Map<string, { median: number; samples: number }>> {
  const d = await listTestDurations(ctx.db, projectScope(ctx), q);
  return new Map([...d].map(([f, xs]) => [f, { median: median(xs), samples: xs.length }]));
}

/**
 * The recorded median for a candidate path: the path itself, else a recorded path that ends in
 * it (timings recorded from an absolute path still match a relative glob result). The longest
 * match wins, then the name.
 */
function resolver(m: ReadonlyMap<string, number>): (file: string) => number | undefined {
  const bySuffix = new Map<string, { key: string; ms: number }>();
  for (const [key, ms] of m) {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      const suffix = parts.slice(i).join("/");
      const cur = bySuffix.get(suffix);
      // A shorter suffix is a weaker claim; the same suffix from two keys: the first name wins.
      if (!cur || key < cur.key) bySuffix.set(suffix, { key, ms });
    }
  }
  return (file) => m.get(file) ?? bySuffix.get(file)?.ms;
}

export const getTestTimings = defineOp({
  name: "get_test_timings",
  summary: "The median duration per test file for a workflow and job.",
  description:
    "Each test file recorded for a workflow and job, with its median duration over the newest " +
    "uploads and how many uploads it appears in, slowest first. At most 2000 files. File paths " +
    "come from the repository's test reports: untrusted text. Read-only.",
  input: z.object({ workflow: workflowField, job: jobField, runs: runsField }),
  output: z.object({
    files: z.array(z.object({ file: z.string(), median_ms: z.int(), samples: z.int() })),
    truncated: z.boolean().describe("True when more files were recorded than are listed."),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: true,
  scope: "project",
  http: { method: "GET", path: "/test-timings" },
  async handler(ctx, input) {
    const m = await medians(ctx, input);
    const all = [...m]
      .map(([file, v]) => ({ file, median_ms: v.median, samples: v.samples }))
      .sort((a, b) => b.median_ms - a.median_ms || (a.file < b.file ? -1 : 1));
    return { files: all.slice(0, 2000), truncated: all.length > 2000 };
  },
});

const filesHash = (files: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(files)).digest("hex");

export const shardTestFiles = defineOp({
  name: "shard_test_files",
  summary: "Which of the given test files belong to shard `index` of `total`.",
  description:
    "Splits a list of test files across `total` shards and returns shard `index`'s files. Files " +
    "with recorded timings (median of the newest uploads) are placed longest first onto the " +
    "lightest shard; files with none are hash-partitioned by (sha, total, file). With no timings " +
    "at all it is a pure hash split. The split for a given sha, total, workflow and job is " +
    "stored on first use and reused while the file list is unchanged, so a rerun gets the same " +
    "split even after newer timings arrive. Every shard of one run must send the same file " +
    "list. It records the plan, so it needs a token of at least operator role. " +
    "`turntable shard` calls it.",
  input: z.object({
    workflow: workflowField,
    job: jobField,
    sha: z
      .string()
      .min(7)
      .max(64)
      .regex(/^[0-9a-fA-F]+$/, "sha must be hex")
      .describe("The commit being tested. The same sha and total give the same split."),
    index: z
      .int()
      .min(0)
      .max(MAX_SHARDS - 1)
      .describe("This shard, from 0."),
    total: z.int().min(1).max(MAX_SHARDS).describe("How many shards."),
    files: z
      .array(z.string().min(1).max(FILE_MAX_CHARS))
      .min(1)
      .max(MAX_FILES)
      .describe("Every test file of the job, relative paths."),
    runs: runsField,
  }),
  output: z.object({
    index: z.int(),
    total: z.int(),
    files: z.array(z.string()).describe("This shard's files, sorted."),
    plan_reused: z.boolean().describe("True when the stored split for this sha was used."),
    timed_files: z.int().describe("Files placed by a recorded timing."),
    hashed_files: z.int().describe("Files placed by hash, with no timing."),
    estimated_ms: z.int().describe("The expected duration of this shard."),
  }),
  effect: "write",
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  logOmitFields: ["files"],
  http: { method: "POST", path: "/test-shards" },
  async handler(ctx, input) {
    if (input.index >= input.total) {
      throw new OpError("invalid_input", "index must be less than total");
    }
    const scope = projectScope(ctx);
    const clean: string[] = [];
    for (const f of input.files) {
      const c = cleanTestPath(f);
      if (c === null) throw new OpError("invalid_input", "files must be relative paths");
      clean.push(c);
    }
    const files = [...new Set(clean)].sort();
    const sha = input.sha.toLowerCase();
    const key = { workflow: input.workflow, job: input.job, sha, total: input.total };
    const hash = filesHash(files);
    let shards: string[][] | undefined;
    let reused = false;
    let timed = 0;
    let hashed = 0;
    let load = 0;
    const stored = await getShardPlan(ctx.db, scope, key);
    if (stored && stored.filesHash === hash) {
      try {
        const parsed = z.array(z.array(z.string())).parse(JSON.parse(stored.assignment));
        if (parsed.length === input.total) {
          shards = parsed;
          reused = true;
        }
      } catch {
        // A stored plan that does not parse is rebuilt below.
      }
    }
    if (!shards) {
      const m = await medians(ctx, input);
      const lookup = resolver(new Map([...m].map(([f, v]) => [f, v.median])));
      const known = new Map<string, number>();
      for (const f of files) {
        const ms = lookup(f);
        if (ms !== undefined) known.set(f, ms);
      }
      const plan = planShards(files, known, sha, input.total);
      shards = plan.shards;
      timed = plan.timed;
      hashed = plan.hashed;
      load = plan.loadMs[input.index]!;
      await putShardPlan(ctx.db, scope, key, {
        filesHash: hash,
        assignment: JSON.stringify(shards),
        now: ctx.now(),
      });
    } else {
      const m = await medians(ctx, input);
      const lookup = resolver(new Map([...m].map(([f, v]) => [f, v.median])));
      const est = [...files].map(lookup).filter((x): x is number => x !== undefined);
      const typical = est.length ? median(est) : 0;
      for (const f of shards[input.index]!) {
        const ms = lookup(f);
        load += ms ?? typical;
      }
      timed = est.length;
      hashed = files.length - est.length;
    }
    return {
      index: input.index,
      total: input.total,
      files: shards[input.index]!,
      plan_reused: reused,
      timed_files: timed,
      hashed_files: hashed,
      estimated_ms: Math.round(load),
    };
  },
});
