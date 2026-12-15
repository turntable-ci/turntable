// `turntable shard`: the CLI for upload_test_timings and shard_test_files (#1039). It prints one
// test file per line for a step to pass to its runner. A REST client: it never opens the
// database, and the token is read from a file, never the command line.
import { createHttpClient, type SafeFetch } from "@turntable/net";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { baseString, parseBaseUrl } from "../channel/api";
import { readTokenFile } from "../mcp/stdio";

export const SHARD_USAGE = `Usage: turntable shard --index <i> --total <n> --glob <pattern> [--glob ...]
                       [--workflow <name>] [--job <id>] [--sha <commit>] [--cwd <dir>] [--json]
                       --url <https://host> --org <slug> --project <slug> [--token-file <path>]
       turntable shard upload --junit <file> [--workflow <name>] [--job <id>]
                       --url <https://host> --org <slug> --project <slug> [--token-file <path>]

shard prints the test files of shard <i> of <n> (from 0), one per line. The files are what the
globs match under --cwd. Files with recorded timings are balanced longest first; files with none
are split by hash, so the first run, with no timings, is a plain hash split. The split for one
commit and shard count is stored and repeats on a rerun.
upload sends a JUnit XML report (for example \`bun test --reporter=junit --reporter-outfile=r.xml\`)
so later runs balance by it. Only file paths and durations are kept.
--workflow, --job and --sha default to GITHUB_WORKFLOW, GITHUB_JOB and GITHUB_SHA. The token
(an operator token) is read from --token-file or TURNTABLE_TOKEN_FILE; --url and --org also
read TURNTABLE_URL and TURNTABLE_ORG.`;

const env = (k: string): string | undefined => process.env[k]?.trim() || undefined;

async function post<T>(
  baseUrl: URL,
  token: string,
  path: string,
  body: unknown,
  fetchImpl?: SafeFetch,
): Promise<T> {
  const f = fetchImpl ?? createHttpClient({ allowHosts: [baseUrl.hostname] }).fetch;
  const res = await f(new URL(`${baseString(baseUrl)}/api/v1${path}`), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "content-type": "application/json",
    },
    redirect: "error",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const b = (await res.json()) as { error?: { message?: string } };
      message = b.error?.message ?? message;
    } catch {
      // not JSON
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

/** The files the globs match under `cwd`, relative with forward slashes, sorted, no duplicates. */
export function expandGlobs(globs: readonly string[], cwd: string): string[] {
  const out = new Set<string>();
  for (const g of globs) {
    for (const f of new Glob(g).scanSync({ cwd, onlyFiles: true, dot: false })) {
      const rel = f.replaceAll("\\", "/");
      // node_modules is never a test of this repository.
      if (!rel.split("/").includes("node_modules")) out.add(rel);
    }
  }
  return [...out].sort();
}

export async function shardCommand(args: string[], fetchImpl?: SafeFetch): Promise<number> {
  const upload = args[0] === "upload";
  let values;
  try {
    ({ values } = parseArgs({
      args: upload ? args.slice(1) : args,
      options: {
        url: { type: "string" },
        org: { type: "string" },
        project: { type: "string" },
        workflow: { type: "string" },
        job: { type: "string" },
        sha: { type: "string" },
        index: { type: "string" },
        total: { type: "string" },
        glob: { type: "string", multiple: true },
        cwd: { type: "string" },
        junit: { type: "string" },
        "token-file": { type: "string" },
        "allow-insecure": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      strict: true,
    }));
  } catch (e) {
    console.error(
      `turntable shard: ${e instanceof Error ? e.message : "bad arguments"}\n\n${SHARD_USAGE}`,
    );
    return 2;
  }
  try {
    const url = values.url ?? env("TURNTABLE_URL");
    const org = values.org ?? env("TURNTABLE_ORG");
    const project = values.project;
    const tokenFile = values["token-file"] ?? env("TURNTABLE_TOKEN_FILE");
    const workflow = values.workflow ?? env("GITHUB_WORKFLOW");
    const job = values.job ?? env("GITHUB_JOB");
    if (!url || !org || !project || !tokenFile)
      throw new Error("--url, --org, --project and a token file are required");
    if (!workflow || !job) throw new Error("--workflow and --job are required outside a job");
    const baseUrl = parseBaseUrl(url, values["allow-insecure"]);
    const token = readTokenFile(tokenFile);
    if (upload) {
      if (!values.junit) throw new Error("--junit is required");
      const r = await post<{ files: number; tests: number; unattributed: number }>(
        baseUrl,
        token,
        "/test-timings",
        { org, project, workflow, job, junit_xml: readFileSync(values.junit, "utf8") },
        fetchImpl,
      );
      console.log(
        values.json
          ? JSON.stringify(r)
          : `recorded ${r.files} files from ${r.tests} tests (${r.unattributed} without a file)`,
      );
      return 0;
    }
    const sha = values.sha ?? env("GITHUB_SHA");
    if (!sha) throw new Error("--sha is required outside a job");
    if (values.index === undefined || values.total === undefined)
      throw new Error("--index and --total are required");
    if (!values.glob?.length) throw new Error("at least one --glob is required");
    const index = Number(values.index);
    const total = Number(values.total);
    if (!Number.isInteger(index) || !Number.isInteger(total) || index < 0 || index >= total)
      throw new Error("--index must be an integer from 0 and below --total");
    const files = expandGlobs(values.glob, values.cwd ?? process.cwd());
    if (files.length === 0) throw new Error("no file matches --glob");
    const r = await post<{ files: string[] } & Record<string, unknown>>(
      baseUrl,
      token,
      "/test-shards",
      { org, project, workflow, job, sha, index, total, files },
      fetchImpl,
    );
    console.log(values.json ? JSON.stringify(r) : r.files.join("\n"));
    return 0;
  } catch (e) {
    console.error(`turntable shard: ${e instanceof Error ? e.message : "failed"}`);
    return 1;
  }
}
