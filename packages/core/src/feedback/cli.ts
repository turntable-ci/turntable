// `turntable feedback send|list|triage` (#732). `send` talks to a server over REST with an org
// token read from a file, like `quotas get`. `list` and `triage` are the instance operator's
// tools on the host, against the data directory (the instance ops `feedback_list` and
// `feedback_triage` are the same reads and writes over an instance-administrator token).
import { createHttpClient, type SafeFetch } from "@turntable/net";
import { parseArgs } from "node:util";
import { baseString, parseBaseUrl } from "../channel/api";
import { openDatabase } from "../db";
import { listFeedback, triageFeedback } from "../db/repos";
import {
  FEEDBACK_KINDS,
  FEEDBACK_STATUSES,
  type FeedbackKind,
  type FeedbackStatus,
} from "../db/schema";
import { readTokenFile } from "../mcp/stdio";
import { resolveData } from "../release/lane-layout";

// C0, DEL, C1, zero-width, bidi marks and overrides, BOM (as channel/format.ts strips).
// stripping control characters is the point
const UNSAFE_CHARS = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\ufeff]+",
  "g",
);

export const FEEDBACK_USAGE = `Usage: turntable feedback send --url <https://host> --kind <${FEEDBACK_KINDS.join("|")}>
                              --text <text> [--run <id>] [--job <id>] [--org <slug>] [--token-file <path>]
       turntable feedback list [--status <${FEEDBACK_STATUSES.join("|")}>] [--kind <kind>] [--limit 20]
                               [--json] [--data-dir ./data]
       turntable feedback triage <id> --status <${FEEDBACK_STATUSES.join("|")}> [--note <text>] [--data-dir ./data]

send posts a note about Turntable itself with an org token. list and triage run on the server as
the instance operator and read every org's notes.`;

const env = (k: string): string | undefined => process.env[k]?.trim() || undefined;

export async function feedbackSend(args: string[], fetchImpl?: SafeFetch): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        url: { type: "string" },
        org: { type: "string" },
        kind: { type: "string" },
        text: { type: "string" },
        run: { type: "string" },
        job: { type: "string" },
        "token-file": { type: "string" },
        "allow-insecure": { type: "boolean", default: false },
      },
      strict: true,
    }));
  } catch (e) {
    console.error(`turntable feedback send: ${e instanceof Error ? e.message : "bad arguments"}`);
    return 2;
  }
  try {
    const url = values.url ?? env("TURNTABLE_URL");
    const tokenFile = values["token-file"] ?? env("TURNTABLE_TOKEN_FILE");
    if (!url || !tokenFile || !values.kind || !values.text) {
      throw new Error("--url, --kind, --text and a token file are required");
    }
    const base = parseBaseUrl(url, values["allow-insecure"]);
    const f = fetchImpl ?? createHttpClient({ allowHosts: [base.hostname] }).fetch;
    const org = values.org ?? env("TURNTABLE_ORG");
    const res = await f(new URL(`${baseString(base)}/api/v1/feedback`), {
      method: "POST",
      headers: {
        authorization: `Bearer ${readTokenFile(tokenFile)}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...(org ? { org } : {}),
        kind: values.kind,
        text: values.text,
        ...(values.run ? { run_id: values.run } : {}),
        ...(values.job ? { job_id: values.job } : {}),
      }),
      redirect: "error",
    });
    const body = (await res.json().catch(() => ({}))) as {
      id?: string;
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
    console.log(`feedback sent: ${body.id}`);
    return 0;
  } catch (e) {
    console.error(`turntable feedback send: ${e instanceof Error ? e.message : "failed"}`);
    return 1;
  }
}

const isKind = (v: string): v is FeedbackKind => (FEEDBACK_KINDS as readonly string[]).includes(v);
const isStatus = (v: string): v is FeedbackStatus =>
  (FEEDBACK_STATUSES as readonly string[]).includes(v);

export async function feedbackCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "send") return feedbackSend(rest);
  if (sub !== "list" && sub !== "triage") {
    console.error(FEEDBACK_USAGE);
    return 2;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        status: { type: "string" },
        kind: { type: "string" },
        note: { type: "string" },
        limit: { type: "string", default: "20" },
        json: { type: "boolean", default: false },
        "data-dir": { type: "string", default: process.env.TURNTABLE_DATA_DIR ?? "./data" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    console.error(`turntable feedback: ${e instanceof Error ? e.message : "bad arguments"}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.status !== undefined && !isStatus(values.status)) {
    console.error(`--status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    return 2;
  }
  if (values.kind !== undefined && !isKind(values.kind)) {
    console.error(`--kind must be one of ${FEEDBACK_KINDS.join(", ")}`);
    return 2;
  }
  const db = openDatabase(resolveData(values["data-dir"]).dbPath);
  try {
    if (sub === "triage") {
      const id = positionals[0];
      if (!id || values.status === undefined) {
        console.error(FEEDBACK_USAGE);
        return 2;
      }
      const row = await triageFeedback(db, id, {
        status: values.status as FeedbackStatus,
        note: values.note ?? null,
        by: "cli:local",
        now: Date.now(),
      });
      if (!row) {
        console.error(`no such feedback: ${id}`);
        return 1;
      }
      console.log(`${row.id} ${row.status}`);
      return 0;
    }
    const limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      console.error("--limit must be 1 to 100");
      return 2;
    }
    const rows = await listFeedback(db, {
      ...(values.status ? { status: values.status as FeedbackStatus } : {}),
      ...(values.kind ? { kind: values.kind as FeedbackKind } : {}),
      limit,
    });
    if (values.json) console.log(JSON.stringify(rows, null, 2));
    else {
      for (const r of rows) {
        // The text is untrusted: one line, control characters dropped.
        const text = r.text.replaceAll(UNSAFE_CHARS, " ").slice(0, 200);
        console.log(`${r.id} ${r.status.padEnd(9)} ${r.kind.padEnd(8)} ${r.orgSlug}  ${text}`);
      }
    }
    return 0;
  } finally {
    db.close();
  }
}
