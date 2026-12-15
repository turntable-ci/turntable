// The shipped settings. Migrating a setting onto the registry (#321) means adding it here and
// reading it through the resolver; its environment variable keeps working as the env layer.
import { z } from "zod";
import { UNTRUSTED_RUN_APPROVALS } from "../db/schema";
import {
  approvalPolicyLoosening,
  approvalPolicyMap,
  MAX_REQUIRED_APPROVALS,
} from "../approvals/policy-setting";
import { readFileSync } from "node:fs";
import {
  DEFAULT_CREATE_CONCURRENCY,
  DEFAULT_ORG_CPU_LIMIT,
  HARD_MAX_LIVE,
  MAX_CREATE_CONCURRENCY,
} from "@turntable/provider-daytona";
import { PLACEMENT_POLICIES } from "../scheduler/placement";
import { refuseLabelMap } from "../scheduler/sandbox-size";
import { FULL_HISTORY_FACTOR } from "../run/git-fetch";
import { DEFAULT_DEPLOY_NAME_PATTERNS } from "../secrets/deploy-patterns";
import { createSettingsRegistry, defineSetting, type SettingDef } from "./define";

/** How many backups `db_backup` keeps when nothing says otherwise. */
export const DEFAULT_BACKUP_KEEP = 10;

export const backupKeepSetting = defineSetting({
  key: "backup_keep",
  scope: "instance",
  type: z.int().min(1).max(10_000),
  default: DEFAULT_BACKUP_KEEP,
  role: "instance_admin",
  // Retention is a safety net, but a value in an agent's context is not an operator's decision.
  // Instance settings are not MCP tools at all; this keeps the rule on the definition.
  mcpEditable: false,
  mcpReason: "instance settings are changed by the instance administrator, never by an agent",
  description: "How many backups to keep under `<data-dir>/backups`, newest first.",
  env: ["TURNTABLE_BACKUP_KEEP"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "backup.keep",
});

export const walCheckpointIntervalSetting = defineSetting({
  key: "wal_checkpoint_interval_seconds",
  scope: "instance",
  type: z
    .int()
    .min(0)
    .max(86400)
    .refine((v) => v === 0 || v >= 10, "must be 0 or at least 10"),
  default: 60,
  role: "instance_admin",
  mcpEditable: false,
  mcpReason: "instance settings are changed by the instance administrator, never by an agent",
  description:
    "Seconds between SQLite WAL checkpoints (10 to 86400, or 0 to turn the checkpointer off). Each round runs a PASSIVE checkpoint, and a TRUNCATE one when the WAL file is over `wal_truncate_threshold_mb`. No effect on Postgres.",
  env: ["TURNTABLE_WAL_CHECKPOINT_SECONDS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "wal.checkpoint_seconds",
});

export const walTruncateThresholdSetting = defineSetting({
  key: "wal_truncate_threshold_mb",
  scope: "instance",
  type: z.int().min(16).max(1048576),
  default: 1024,
  role: "instance_admin",
  mcpEditable: false,
  mcpReason: "instance settings are changed by the instance administrator, never by an agent",
  description:
    "WAL file size in MiB (16 to 1048576) above which a checkpoint round tries to TRUNCATE the file, and above which `instance_doctor` warns. No effect on Postgres.",
  env: ["TURNTABLE_WAL_TRUNCATE_MB"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "wal.truncate_mb",
});

export const walJournalSizeLimitSetting = defineSetting({
  key: "wal_journal_size_limit_mb",
  scope: "instance",
  type: z.int().min(1).max(1048576),
  default: 256,
  role: "instance_admin",
  mcpEditable: false,
  mcpReason: "instance settings are changed by the instance administrator, never by an agent",
  description:
    "SQLite `journal_size_limit` in MiB (1 to 1048576): the WAL file is cut back to this size after each reset. Applied at open as 256 and re-applied from this setting by the checkpointer. No effect on Postgres.",
  env: ["TURNTABLE_WAL_JOURNAL_LIMIT_MB"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "wal.journal_limit_mb",
});

/** Days a finished attempt's log is kept by the disk and s3 adapters (#1012). */
export const DEFAULT_LOG_RETENTION_DAYS = 30;

const logSettingBase = {
  scope: "instance",
  role: "instance_admin",
  mcpEditable: false,
  mcpReason: "instance settings are changed by the instance administrator, never by an agent",
} as const;

const logUrl = z.string().refine(
  (v) => {
    if (v === "") return true;
    try {
      const u = new URL(v);
      return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
    } catch {
      return false;
    }
  },
  { message: "an http(s) URL with no username or password, or empty" },
);

/** Which adapter stores job logs. Read once at boot: a change takes effect on the next start. */
export const logStoreSetting = defineSetting({
  ...logSettingBase,
  key: "log_store",
  type: z.enum(["disk", "s3", "clickhouse", "sqlite"]),
  default: "disk",
  description:
    "Where job logs are stored: `disk` (files under the log directory, the default), `s3` (an S3-compatible bucket, spooled on disk while an attempt runs), `clickhouse` or `sqlite` (the main database). Read at boot, so a change applies after a restart. Logs already in another adapter stay readable only while they are in the database; copy them with `log_store_migrate`.",
  env: ["TURNTABLE_LOG_STORE"],
  // `db` was the old name of `sqlite`.
  envParse: (raw) => {
    const v = raw.trim().toLowerCase();
    return v === "db" ? "sqlite" : v;
  },
  toml: "log.store",
});

export const logDirSetting = defineSetting({
  ...logSettingBase,
  key: "log_dir",
  type: z.string().max(1024),
  default: "",
  description:
    "Directory of the `disk` adapter's log files. Empty means `logs` under the data directory. Read at boot.",
  env: ["TURNTABLE_LOG_DIR"],
  toml: "log.dir",
});

export const logRetentionDaysSetting = defineSetting({
  ...logSettingBase,
  key: "log_retention_days",
  type: z.int().min(1).max(36500),
  default: DEFAULT_LOG_RETENTION_DAYS,
  description:
    "Days the `disk` and `s3` adapters keep a finished attempt's log; a sweeper deletes older ones (a bucket lifecycle rule is the backstop for s3). A running attempt is never deleted.",
  env: ["TURNTABLE_LOG_RETENTION_DAYS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "log.retention_days",
});

export const logMaxBytesSetting = defineSetting({
  ...logSettingBase,
  key: "log_max_bytes",
  type: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  default: 0,
  description:
    "Most bytes the `disk` adapter keeps in total; when over, the oldest finished attempts go first. 0 means no cap. Running attempts are never removed.",
  env: ["TURNTABLE_LOG_MAX_BYTES"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "log.max_bytes",
});

export const logS3EndpointSetting = defineSetting({
  ...logSettingBase,
  key: "log_s3_endpoint",
  type: logUrl,
  default: "",
  description:
    "Base URL of the S3-compatible API for the `s3` log adapter, for example `https://<account>.r2.cloudflarestorage.com` or `http://minio:9000`. No credentials in the URL. Read at boot.",
  env: ["TURNTABLE_LOG_S3_ENDPOINT"],
  toml: "log.s3.endpoint",
});

export const logS3BucketSetting = defineSetting({
  ...logSettingBase,
  key: "log_s3_bucket",
  type: z.string().max(63),
  default: "",
  description:
    "Name of the private bucket that holds the `s3` log adapter's objects. Read at boot.",
  env: ["TURNTABLE_LOG_S3_BUCKET"],
  toml: "log.s3.bucket",
});

export const logS3RegionSetting = defineSetting({
  ...logSettingBase,
  key: "log_s3_region",
  type: z.string().max(40),
  default: "auto",
  description:
    "Region used to sign requests to the `s3` log bucket: `auto` for Cloudflare R2, the real region (for example `eu-west-1`) for AWS S3. Read at boot.",
  env: ["TURNTABLE_LOG_S3_REGION"],
  toml: "log.s3.region",
});

/** Hours `create_org_token` waits, for an org that had a token, after its last token ended. */
export const DEFAULT_ORG_TOKEN_REMINT_DELAY_HOURS = 24;
export const MIN_ORG_TOKEN_REMINT_DELAY_HOURS = 1;

export const orgTokenRemintDelaySetting = defineSetting({
  key: "org_remint_delay_hours",
  scope: "instance",
  type: z.int().min(MIN_ORG_TOKEN_REMINT_DELAY_HOURS).max(8760),
  default: DEFAULT_ORG_TOKEN_REMINT_DELAY_HOURS,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it guards against re-minting a tenant's access, so only a person changes it",
  description:
    "Hours `create_org_token` is refused for an org that has had a token, counted from when its last token was revoked or expired (1 to 8760). An org that never had a token is not delayed.",
  warning:
    "Lowering this shortens the window in which a stolen instance token that gets an org's tokens revoked cannot mint itself a new one.",
  env: ["TURNTABLE_ORG_REMINT_DELAY_HOURS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "org_remint_delay_hours",
});

/** Hours an action repo found public is remembered before GitHub is asked again (#889). */
export const DEFAULT_PUBLIC_REPO_TTL_HOURS = 24;

export const publicRepoTtlSetting = defineSetting({
  key: "action_public_ttl_hours",
  scope: "instance",
  type: z.int().min(1).max(168),
  default: DEFAULT_PUBLIC_REPO_TTL_HOURS,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it bounds how long a repo made private is still read with a token, so only a person changes it",
  description:
    "Hours an action repo that GitHub reported public is remembered before GitHub is asked again (1 to 168). When GitHub cannot be reached or answers 5xx, an answer up to 7 days old is used instead of failing the job. A 404 or a private answer refuses at once and forgets the entry.",
  warning:
    "Raising this lengthens the window in which a repo made private is still read with the run's token.",
  env: ["TURNTABLE_ACTION_PUBLIC_TTL_HOURS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "action_public_ttl_hours",
});

/** Minutes between exports of every org's latest audit anchor, besides one on each checkpoint. */
export const DEFAULT_AUDIT_ANCHOR_EXPORT_MINUTES = 60;

/** A URL with no credentials: a secret in a setting would be stored and shown in the clear. */
const anchorSinkUrl = z.string().refine(
  (v) => {
    if (v === "") return true;
    try {
      const u = new URL(v);
      return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
    } catch {
      return false;
    }
  },
  { message: "an http(s) URL with no username or password, or an empty string to turn it off" },
);

export const auditAnchorSinkUrlSetting = defineSetting({
  key: "audit_anchor_sink_url",
  scope: "instance",
  type: anchorSinkUrl,
  default: "",
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides where the audit anchors go, so only the instance administrator changes it",
  description:
    "Where each org's latest audit anchor (chain head hash, sequence and time, signed with the org's audit key) is POSTed on every checkpoint and on the interval below. Empty turns the export off. The body is only the org id, sequence, head hash, time and signature. It is signed with `TURNTABLE_AUDIT_WEBHOOK_SECRET` or `TURNTABLE_AUDIT_WEBHOOK_SECRET_FILE`, never with a value kept here. A sink on a private address needs `TURNTABLE_NET_ALLOW_HOSTS`.",
  warning:
    "Clearing or repointing this removes the off-instance copy that detects a database rolled back to an earlier state.",
  env: ["TURNTABLE_AUDIT_ANCHOR_SINK_URL"],
  toml: "audit.anchor_sink_url",
});

export const auditAnchorExportIntervalSetting = defineSetting({
  key: "audit_anchor_export_minutes",
  scope: "instance",
  type: z.int().min(1).max(1440),
  default: DEFAULT_AUDIT_ANCHOR_EXPORT_MINUTES,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it decides how stale the off-instance audit anchor may get, so only a person changes it",
  description:
    "Minutes between exports of each org's latest audit anchor to `audit_anchor_sink_url`, besides the one on every checkpoint (1 to 1440).",
  env: ["TURNTABLE_AUDIT_ANCHOR_EXPORT_MINUTES"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "audit.anchor_export_minutes",
});

/** Instance-level OpenTelemetry trace export (#1003). Off by default. */
export const otelEnabledSetting = defineSetting({
  key: "otel_enabled",
  scope: "instance",
  type: z.boolean(),
  default: false,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it starts outbound traffic to a collector, so only a person decides",
  description:
    "Exports one OpenTelemetry trace per run (spans for the run, each job, each attempt, its phases and its steps) over OTLP/HTTP to `otel_endpoint`, and sets `TRACEPARENT` in each job's environment. Spans carry identifiers, states, durations and cache facts only: never log lines, environment values or secrets. Off by default. Export goes through the outbound client, so a collector on a private address needs `TURNTABLE_NET_ALLOW_HOSTS`.",
  warning: "Run, job and workflow names and timings leave the instance for the collector.",
  env: ["TURNTABLE_OTEL_ENABLED"],
  envParse: (raw) =>
    raw === "1" || raw === "true" ? true : raw === "0" || raw === "false" ? false : raw,
  toml: "otel.enabled",
});

export const otelEndpointSetting = defineSetting({
  key: "otel_endpoint",
  scope: "instance",
  type: anchorSinkUrl,
  default: "",
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides where run telemetry goes, so only the instance administrator changes it",
  description:
    "The OTLP/HTTP collector base URL, for example `http://localhost:4318`. Spans are POSTed to `<endpoint>/v1/traces` as OTLP JSON. An http(s) URL with no username or password; request headers come from `otel_headers_ref`. Empty turns the export off.",
  env: ["TURNTABLE_OTEL_ENDPOINT"],
  toml: "otel.endpoint",
});

export const otelHeadersRefSetting = defineSetting({
  key: "otel_headers_ref",
  scope: "instance",
  type: z.string().regex(/^[A-Za-z0-9_.-]{0,100}$/, {
    message: "a secret name (letters, digits, _ . -) or empty",
  }),
  default: "",
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides which stored secret is sent to the collector, so only a person changes it",
  description:
    "The name of a secret in the system org's secrets store whose value holds the export request headers as `name=value` pairs separated by commas (the `OTEL_EXPORTER_OTLP_HEADERS` format), for example an `Authorization` header. The value is never kept in a setting. Empty sends no extra headers.",
  env: ["TURNTABLE_OTEL_HEADERS_REF"],
  toml: "otel.headers_ref",
});

export const otelSampleRateSetting = defineSetting({
  key: "otel_sample_rate",
  scope: "instance",
  type: z.number().min(0).max(1),
  default: 1,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how much telemetry leaves the instance, so only a person changes it",
  description:
    "The share of runs whose trace is exported, from 0 to 1. The decision is made once per run from its trace id, so every span of a run is kept or dropped together and `TRACEPARENT` carries the decision.",
  env: ["TURNTABLE_OTEL_SAMPLE_RATE"],
  envParse: (raw) => (/^\d*\.?\d+$/.test(raw) ? Number(raw) : raw),
  toml: "otel.sample_rate",
});

/** Most log bytes one `job_log` grep call walks, and the registry default for it. */
export const DEFAULT_JOB_LOG_GREP_SCAN_BYTES = 32 * 1024 * 1024;

export const jobLogGrepScanBytesSetting = defineSetting({
  key: "job_log_grep_scan_bytes",
  scope: "instance",
  type: z.int().min(65_536).max(1_073_741_824),
  default: DEFAULT_JOB_LOG_GREP_SCAN_BYTES,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it bounds the work one read call may do, so only the instance administrator changes it",
  description:
    "Most log bytes one `job_log` grep call walks from its offset (65536 to 1073741824). A log past it stops with `stopped: scan_budget` and is paged on with `next_offset`. `max_bytes` and `max_matches` cap only the output.",
  env: ["TURNTABLE_JOB_LOG_GREP_SCAN_BYTES"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "job_log.grep_scan_bytes",
});

export const DEFAULT_JOB_LOG_GREP_DEADLINE_MS = 2000;

export const sandboxCostPerVcpuMinuteSetting = defineSetting({
  key: "sandbox_cost_per_vcpu_minute",
  scope: "instance",
  type: z.number().min(0).max(1_000_000),
  default: 0,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it is the instance's price list for the cost estimates, so only the instance administrator changes it",
  description:
    "Price of one vCPU-minute of sandbox time, in any currency, used by `run_insights` to estimate cost: sandbox minutes times the sandbox's vCPU count (1 when unknown) times this price. 0 (the default) means no price is set and the cost is null.",
  env: ["TURNTABLE_SANDBOX_COST_PER_VCPU_MINUTE"],
  envParse: (raw) => (/^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw),
  toml: "insights.sandbox_cost_per_vcpu_minute",
});

export const jobLogGrepDeadlineSetting = defineSetting({
  key: "job_log_grep_deadline_ms",
  scope: "instance",
  type: z.int().min(200).max(10_000),
  default: DEFAULT_JOB_LOG_GREP_DEADLINE_MS,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it bounds the server time one read call may take, so only the instance administrator changes it",
  description:
    "Wall-clock milliseconds one `job_log` grep call may run (200 to 10000). When it runs out the call returns `stopped: deadline` with a `next_offset` at the last line it finished, and the caller pages on. Separate from `job_log_grep_scan_bytes`.",
  env: ["TURNTABLE_JOB_LOG_GREP_DEADLINE_MS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "job_log.grep_deadline_ms",
});

/** Which agent principals may start a `workflow_dispatch` run (`run_dispatch_agents`, per project). */
export const RUN_DISPATCH_AGENTS = ["none", "unprivileged", "any"] as const;
export type RunDispatchAgents = (typeof RUN_DISPATCH_AGENTS)[number];

export const runDispatchAgentsSetting = defineSetting({
  key: "run_dispatch_agents",
  scope: "project",
  type: z.enum(RUN_DISPATCH_AGENTS),
  default: "unprivileged",
  // Loosening is the instance administrator's, as for `untrusted_run_approval`: an org owner may
  // tighten it (unprivileged, then none) but never loosen it.
  role: "owner",
  instanceAdminOnly: true,
  strictness: ["any", "unprivileged", "none"],
  trust: "tighten_only",
  // A protected or release run can hold deploy credentials and an agent reads untrusted text, so
  // a value in an agent's context must not widen what agents may dispatch.
  mcpEditable: false,
  mcpReason:
    "it decides whether agents may dispatch protected or release runs, so only a person changes it",
  description:
    "Which agent tokens may start a `workflow_dispatch` run with `run_dispatch`: `none` (never), `unprivileged` (only a run below the protected class: not the default branch, a protected ref or a release tag) or `any` (a release run still waits for its human approval, unless the project's `release_approval_level` is `auto`, which lets an agent dispatch a release run whenever this is not `none`). A person's token is not affected.",
  toml: "run_dispatch_agents",
});

/** Whether a project's release runs wait for a human (`release_approval_level`, per project). */
export const RELEASE_APPROVAL_LEVELS = ["human", "auto"] as const;
export type ReleaseApprovalLevel = (typeof RELEASE_APPROVAL_LEVELS)[number];

export const releaseApprovalLevelSetting = defineSetting({
  key: "release_approval_level",
  scope: "project",
  type: z.enum(RELEASE_APPROVAL_LEVELS),
  default: "human",
  // Loosening is the instance administrator's alone (with a reason): an org owner may only
  // tighten it (auto, then human), and no token or MCP call loosens it. Not `tighten_only`: that
  // trust class gives the loosening to the org's owner, which is the opposite of this setting.
  role: "owner",
  instanceAdminOnly: true,
  strictness: ["auto", "human"],
  mcpEditable: false,
  mcpReason: "it removes the human stop from a release, so only the instance administrator sets it",
  description:
    "Whether a release run of this project waits for a person: `human` (default: a release run is created awaiting approval by a release operator, and each job in a protected environment waits for an environment approval) or `auto` (a release run is created queued and no job in a protected environment is held, whichever environment it uses, each audited as `release.auto_released` and `environment.auto_released`; an agent token may dispatch a release run unless `run_dispatch_agents` is `none`). It never creates an approval statement: the release lane signs without one only when the release lane's own approval policy pin says `auto` for the org. Untrusted pull request holds are not affected. Only the instance administrator sets `auto`, with a reason; an org owner may set it back to `human`.",
  warning:
    "Release runs of this project then go end to end with no human stop: no run approval and no environment approval, in the signing environment or any other protected environment. Whoever can push or dispatch a release ref can release.",
  loosens: (before, after) =>
    after === "auto" && before !== "auto"
      ? ["release runs no longer wait for a human (run approval and environment approval)"]
      : [],
  toml: "release_approval_level",
});

/** Who may cancel a run of class `protected` or `release` with `cancel_run` (`cancel_protected`, per project). */
export const CANCEL_PROTECTED = ["humans", "agents_with_reason", "operators", "any"] as const;
export type CancelProtected = (typeof CANCEL_PROTECTED)[number];

const CANCEL_PROTECTED_LOOSENING: readonly CancelProtected[] = [
  "humans",
  "agents_with_reason",
  "operators",
  "any",
];

export const cancelProtectedSetting = defineSetting({
  key: "cancel_protected",
  scope: "project",
  type: z.enum(CANCEL_PROTECTED),
  default: "operators",
  role: "owner",
  instanceAdminOnly: true,
  strictness: ["any", "operators", "agents_with_reason", "humans"],
  // Loosening is the instance administrator's alone (with a reason): an org owner may only
  // tighten it. Not `tighten_only`, which would give the loosening to the org's owner.
  mcpEditable: false,
  mcpReason:
    "it decides whether agents may cancel protected or release runs, so only the instance administrator changes it",
  description:
    "Who may cancel a `protected` or `release` run with `cancel_run`: `operators` (default: any token of operator role or higher, agents included, the same role that dispatches runs), `agents_with_reason` (an agent token may cancel only with a non-empty reason of 1-500 characters, which is redacted, stored and shown as `cancel_reason`; without one it is refused), `humans` (signed-in users and tokens of kind person; an agent token is refused) or `any`. A run of any other class is cancelled by any operator, as before. An org owner may tighten it; only the instance administrator loosens it, with a reason.",
  loosens: (before, after) => {
    const order: readonly unknown[] = CANCEL_PROTECTED_LOOSENING;
    if (order.indexOf(after) <= order.indexOf(before)) return [];
    if (after === "agents_with_reason")
      return ["an agent token may cancel protected and release runs, with a reason"];
    if (after === "operators")
      return ["any operator-role token, agents included, may cancel protected and release runs"];
    return ["anyone who can cancel a run may cancel protected and release runs"];
  },
  toml: "cancel_protected",
});

export const untrustedRunApprovalSetting = defineSetting({
  key: "untrusted_run_approval",
  scope: "project",
  type: z.enum(UNTRUSTED_RUN_APPROVALS),
  default: "no_agents",
  // Loosening is the instance administrator's, so no org token may do it. `role` is the least
  // role that may tighten it; `instanceAdminOnly` and `strictness` enforce the one-way rule.
  role: "owner",
  instanceAdminOnly: true,
  // An org owner may tighten it (any, then no_agents, then human) but never loosen it, and a
  // reset to the looser default is a loosening: only the instance administrator does that.
  strictness: ["any", "no_agents", "human"],
  trust: "tighten_only",
  // Raising it to `any` lets agents approve: a value in an agent's context is not a human decision.
  mcpEditable: false,
  mcpReason: "it decides whether agents may approve runs, so only a person changes it",
  description:
    "Who may approve a run held for an untrusted author: `human` (an enrolled approver's signed statement only; assumes the org `hardware` key policy, since a key file on a machine where agents run lets an agent sign), `no_agents` (not over MCP, not with an agent token) or `any`.",
  toml: "untrusted_run_approval",
});

/** Longest `pr_approval_label`: GitHub's own limit for a label name. */
export const PR_APPROVAL_LABEL_MAX = 50;

/** A label name with no control characters, or an empty string for off. */
const prApprovalLabel = z
  .string()
  .max(PR_APPROVAL_LABEL_MAX)
  .refine((v) => v === v.trim() && !/[\u0000-\u001f\u007f,]/.test(v), {
    message: "a label name with no surrounding spaces, commas or control characters",
  });

export const prApprovalLabelSetting = defineSetting({
  key: "pr_approval_label",
  scope: "project",
  type: prApprovalLabel,
  default: "",
  // Setting it lets a label release an untrusted pull request, so it is the instance
  // administrator's, as for `untrusted_run_approval`, and never an agent's.
  role: "owner",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides what releases an untrusted pull request, so only a person changes it",
  description:
    "For a repo in `prMode: approval`: a GitHub label (for example `ci:approved`) that releases a pull request run waiting for approval. Empty is off. The label counts only when its latest `labeled` event was made by a human (not a Bot, not the PR's author) with write, maintain or admin access, after the head was pushed and after the run was created, and it approves that exact sha. A new push needs a new label. The released run keeps its untrusted class: no secrets. The signed approval keeps working.",
  warning:
    "Every user with write access to the repo can then approve a pull request by adding the label, with no passkey. It runs the PR's code in a sandbox without secrets.",
  loosens: (before, after) =>
    after !== "" && after !== before
      ? [`a pull request label (${after}) now releases untrusted runs`]
      : [],
  env: ["TURNTABLE_PR_APPROVAL_LABEL"],
  toml: "pr_approval_label",
});

export const schedulesSetting = defineSetting({
  key: "schedules",
  scope: "project",
  type: z.enum(["on", "off"]),
  default: "on",
  role: "admin",
  // Turning it off only stops runs, and turning it on lets a workflow's own cron start runs of the
  // default branch (protected), which a push there already does.
  mcpEditable: true,
  description:
    "Whether workflows with `on: schedule` run for this project: `on` runs them on the default branch's tip at their cron times (UTC, at most once every 5 minutes per workflow, and one run after downtime, never a backlog), `off` ignores every cron. Scheduled runs count under the project's caps and `maxRunsPerHour`.",
  env: ["TURNTABLE_SCHEDULES"],
  toml: "schedules",
});

/** The values of `result_cache`; `on` is refused until reuse ships (slice 2 of #870). */
export const RESULT_CACHE_MODES = ["off", "shadow", "on"] as const;
export type ResultCacheMode = (typeof RESULT_CACHE_MODES)[number];

export const resultCacheSetting = defineSetting({
  key: "result_cache",
  scope: "project",
  type: z.enum(RESULT_CACHE_MODES),
  default: "off",
  role: "admin",
  // Shadow only records what would have been reused; nothing is reused in this slice.
  refuse: (v: ResultCacheMode) =>
    v === "on"
      ? "result_cache `on` is not available yet: reusing a result needs the shadow results reviewed first (#870). Use `shadow` to record what would be reused."
      : undefined,
  mcpEditable: true,
  description:
    "Job result cache for this project: `off` (default), `shadow` (compute each job's result key, record whether an earlier successful result of an allowed trust class would have been reused, and compare with the real conclusion; every job still runs) or `on` (reuse a passed result for a job with identical inputs; not available yet).",
  env: ["TURNTABLE_RESULT_CACHE"],
  toml: "result_cache",
});

/** The values of `result_cache_uplift`. */
export const RESULT_CACHE_UPLIFTS = ["off", "merge_group_to_push"] as const;
export type ResultCacheUplift = (typeof RESULT_CACHE_UPLIFTS)[number];

export const resultCacheUpliftSetting = defineSetting({
  key: "result_cache_uplift",
  scope: "project",
  type: z.enum(RESULT_CACHE_UPLIFTS),
  default: "off",
  role: "owner",
  instanceAdminOnly: true,
  strictness: ["merge_group_to_push", "off"],
  trust: "tighten_only",
  // It lets a lower class's result satisfy a protected job: a value in an agent's context is not a
  // human decision.
  mcpEditable: false,
  mcpReason:
    "it lets a merge group's result satisfy the push to a protected ref, so only a person changes it",
  warning:
    "A result produced by a merge group (trusted_pr) may then stand in for the protected push of the same tree. The risk is that inputs of the lower class, such as its trust-scoped actions/cache, influence a pass the protected run would have computed itself.",
  description:
    "Whether a passed merge_group result may satisfy the following push to a protected ref: `off` (default; the result cache follows the artifact consume rule only) or `merge_group_to_push` (same commit tree and an identical result key; never into release, never from untrusted pull requests).",
  env: ["TURNTABLE_RESULT_CACHE_UPLIFT"],
  toml: "result_cache_uplift",
});

export const RESULT_CACHE_TTL_DAYS_MIN = 1;
export const RESULT_CACHE_TTL_DAYS_MAX = 30;
export const RESULT_CACHE_TTL_DAYS_DEFAULT = 14;

export const resultCacheTtlDaysSetting = defineSetting({
  key: "result_cache_ttl_days",
  scope: "project",
  type: z.int().min(RESULT_CACHE_TTL_DAYS_MIN).max(RESULT_CACHE_TTL_DAYS_MAX),
  default: RESULT_CACHE_TTL_DAYS_DEFAULT,
  role: "admin",
  mcpEditable: true,
  description:
    "Days a recorded job result stays usable by the result cache (1 to 30). The periodic sweep deletes older entries.",
  env: ["TURNTABLE_RESULT_CACHE_TTL_DAYS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "result_cache_ttl_days",
});

/** The values of `checks_mode`; the same three the `projects.checks_mode` column has always held. */
export const CHECKS_MODE_VALUES = ["off", "shadow", "live"] as const;

export const checksModeSetting = defineSetting({
  key: "checks_mode",
  scope: "project",
  type: z.enum(CHECKS_MODE_VALUES),
  // The column's own default, so a project nobody set keeps the mode it has today.
  default: "off",
  // Owner or admin: `live` posts real `turntable / <job>` checks to the repo, which can gate merges.
  role: "admin",
  mcpEditable: true,
  description:
    "What this project reports to GitHub as check runs: `off` (nothing), `shadow` (neutral `shadow / <job>` checks that never gate a merge) or `live` (real `turntable / <job>` conclusions). Stored in the project's `checks_mode` column, which the checks reporter reads; a value from the environment or `turntable.toml` locks it.",
  warning: "`live` posts checks that can block merges when a branch rule requires them.",
  toml: "checks_mode",
});

export const checksSkipPathFilteredSetting = defineSetting({
  key: "checks_skip_path_filtered",
  scope: "project",
  type: z.boolean(),
  default: false,
  role: "admin",
  // A skipped check satisfies a required-check rule, so only a person opts a project in.
  mcpEditable: false,
  mcpReason: "a skipped check satisfies a required-check rule, so only a person opts a project in",
  description:
    "When on and `checks_mode` is `shadow` or `live`, a bound workflow whose event matches but whose `paths` or `paths-ignore` filter excludes the change gets one `skipped` check per job, so a required check resolves instead of staying pending. A workflow whose event does not match gets nothing. In `shadow` mode the checks are neutral, as every shadow check is. No skipped check is posted for a commit that a held, capped or refused candidate shares, and one posted earlier is replaced by a pending check when such a candidate appears. A skip that was blocked is not retried, so its check stays pending. Off by default.",
  toml: "checks_skip_path_filtered",
});

export const prCodeScanningUploadSetting = defineSetting({
  key: "pr_code_scanning_upload",
  scope: "project",
  type: z.boolean(),
  default: false,
  // Owner or admin may change it; turning it on is a loosening, so a web session needs a fresh
  // passkey step-up and no token (org, instance or MCP) may enable it.
  role: "admin",
  trust: "tighten_only",
  strictValue: false,
  mcpEditable: false,
  mcpReason: "it lets pull request code write code scanning data, so only a person changes it",
  description:
    "Lets a job of a trusted pull request keep `security_events: write` in its GITHUB_TOKEN when its workflow declares it, so a CodeQL analyze step can upload SARIF on pull requests. Only that scope: every other write stays lowered to read. An untrusted pull request never gets it, and a project whose `checks_mode` is not `live` stays read-only.",
  warning:
    "Code of a trusted pull request can then write code scanning data for the repository: upload analyses and change alert state. It is limited to trusted authors.",
  loosens: (before, after) =>
    after === true && before !== true
      ? ["a trusted pull request job can now write code scanning data (security_events: write)"]
      : [],
  toml: "pr_code_scanning_upload",
});

/** One summary comment per pull request, edited in place (#735). Off unless a project opts in. */
export const prSummaryCommentSetting = defineSetting({
  key: "pr_summary_comment",
  scope: "project",
  type: z.boolean(),
  default: false,
  role: "admin",
  // It makes the App write to pull requests: a person decides, not an agent.
  mcpEditable: false,
  mcpReason: "it makes the GitHub App write comments on pull requests, so only a person opts in",
  description:
    "When on, Turntable keeps one comment on each pull request with a table of the run's jobs and their states and a link to the run, edited in place as the run progresses (never a second comment). It holds job names, states and one link, never log text. The comment is written whatever the project's `checks_mode` is: turning this on is the opt-in. Needs the GitHub App's `issues: write` permission. Off by default.",
  warning:
    "The GitHub App writes a comment on every pull request of the project's bound repos. Job names come from the workflow and are shown in the comment.",
  toml: "pr_summary_comment",
});

/** Runs a step again once after a transient failure (#741). Off unless a project opts in. */
export const stepRetrySetting = defineSetting({
  key: "step_retry",
  scope: "project",
  type: z.boolean(),
  default: false,
  role: "admin",
  // It re-runs steps that may have side effects: an agent must not turn it on.
  mcpEditable: false,
  mcpReason: "it re-runs steps that may have side effects, so only a person opts a project in",
  description:
    "When on, a `run:` step that fails with a known transient signature (a connection reset or timeout, a TLS handshake timeout, a registry or gateway 503 or 504) is run once more, at most once. Anything else is never retried: a test assertion, a policy refusal, a timeout or cancel, or a step with a custom `shell:`. Each retry is recorded as `retries` on the step in `job_steps` and listed in the check summary. Off by default. Host mode only: steps in a container (docker mode) are not retried. Never applied to a job with an `environment:` or to a release-class run. Set `TT_NO_RETRY=1` in a step's `env:` to opt that step out. A step with side effects (a deploy, a publish, a POST) must be safe to run twice, or opt out.",
  toml: "step_retry",
});

/** Queue pending runs of a concurrency group instead of replacing them (#730). Off unless a project opts in. */
export const MAX_CONCURRENCY_QUEUE = 100;

export const concurrencyQueueMaxSetting = defineSetting({
  key: "concurrency_queue_max",
  scope: "project",
  type: z.int().min(0).max(MAX_CONCURRENCY_QUEUE),
  default: 0,
  role: "admin",
  mcpEditable: false,
  mcpReason: "it changes how many runs queue and use sandboxes, so only a person sets it",
  description:
    "How many pending runs one concurrency group (a workflow `concurrency:` without `cancel-in-progress`) keeps waiting, in order, instead of GitHub's rule that a newer pending run cancels the older one (0 to 100). 0 is off and matches GitHub: one running and one pending run. With a value of N, up to N runs wait behind the running one and start in the order they were created; when more would wait, the oldest waiting run is cancelled. A run that has started is never cancelled, and `cancel-in-progress: true` groups are unchanged.",
  toml: "concurrency_queue_max",
});

/** How long after an org's last approver revocation `bootstrap_approver` stays refused. */
export const DEFAULT_APPROVER_REBOOTSTRAP_DELAY_HOURS = 24;

export const approverRebootstrapDelaySetting = defineSetting({
  key: "approver_rebootstrap_delay_hours",
  // An org setting whose default is the instance-wide value: an org without a stored value, an
  // environment variable or a file entry gets the 24 hours.
  scope: "org",
  type: z.int().min(1).max(8760),
  default: DEFAULT_APPROVER_REBOOTSTRAP_DELAY_HOURS,
  role: "owner",
  // A stolen instance token must not be able to revoke every approver and enrol its own key at
  // once, so only the instance administrator changes the delay, and never through an agent.
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it guards who may enrol an org's release approvers, so only a person changes it",
  description:
    "Hours after an org's last approver was revoked before `bootstrap_approver` may enrol a new first approver (at least 1). An org that never had an approver has no delay.",
  env: ["TURNTABLE_APPROVER_REBOOTSTRAP_DELAY_HOURS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "approver_rebootstrap_delay_hours",
});

/**
 * Per-environment approval policy (#345): how many distinct people an environment needs, whether
 * the author of a run may approve it, and the key-type policy (#152). A map keyed by environment
 * name, because the registry's scopes are instance, org and project and an environment is none
 * of them; one org setting holds them all. The approval engine and `turntable approvals policy`
 * read and write it through the resolver, so a value in the environment or `turntable.toml` locks
 * it for both.
 */
export const approvalPolicySetting = defineSetting({
  key: "approval_policy",
  scope: "org",
  type: approvalPolicyMap,
  default: {},
  // Lowering it removes the two-person rule, so no org token sets it, whatever its role.
  role: "owner",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how many people must approve a release, so only a person changes it",
  description: `Approval policy per environment, a map from environment name to \`required\` (distinct approvers, 1 to ${MAX_REQUIRED_APPROVALS}), \`allow_author_approval\` (default false) and \`key_policy\` (\`any\` or \`hardware\`, default \`any\`). An environment with no entry is \`production\` and \`release\` at two approvers (the author excluded) and every other one ungated; while an org has exactly one owner or admin, those two default to one approver who may be the author, and the org moves to two for good when a second joins.`,
  warning:
    "Lowering this weakens human approval: one approver, the author approving their own run, or any key instead of a hardware key. A solo setup needs it; a team does not.",
  loosens: approvalPolicyLoosening,
  // The same map in the environment applies to every org on the instance.
  env: ["TURNTABLE_APPROVAL_POLICY"],
  envParse: (raw) => {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  },
  toml: "approval_policy",
});

/** The scheduling classes of a project: `yield` work gives way to `normal` work (see the scheduler). */
export const SCHEDULING_CLASSES = ["normal", "yield"] as const;
export type SchedulingClass = (typeof SCHEDULING_CLASSES)[number];

export const schedulingClassSetting = defineSetting({
  key: "scheduling_class",
  scope: "project",
  type: z.enum(SCHEDULING_CLASSES),
  default: "normal",
  // Instance operator only: a class is a decision about whose work the shared fleet serves first.
  role: "owner",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it decides whose work the shared fleet serves first, so only the instance administrator changes it",
  description:
    "How the project's jobs share the fleet: `normal`, or `yield` (a yield job is claimed only while no normal job is waiting, and is preempted and requeued when a normal job waits at a cap).",
  toml: "scheduling_class",
});

/**
 * Anti-thrash for `yield` projects (#355): after this many preemptions of one job inside the
 * window, the job is no longer preempted until it finishes (the window runs out first, or it ends).
 * 0, the default, means no limit: normal work waits only for a teardown.
 */
export const DEFAULT_PREEMPT_MAX_PER_JOB = 0;
export const DEFAULT_PREEMPT_WINDOW_MINUTES = 60;

export const preemptMaxPerJobSetting = defineSetting({
  key: "preempt_max_per_job",
  scope: "instance",
  type: z.int().min(0).max(1000),
  default: DEFAULT_PREEMPT_MAX_PER_JOB,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how much a yield job may be disturbed, so only a person changes it",
  description:
    "How many times one `yield` job may be preempted inside `preempt_window_minutes` (0 to 1000). 0 means no limit and is the default. With 1 or more, the job is not preempted again after that until it finishes: normal work waits for it and the job runs to the end. Trade-off: the cap bounds wasted yield minutes but can make normal work wait for a capped yield job, so on a shared hosted instance enable it only with the affected tenants' agreement.",
  env: ["TURNTABLE_PREEMPT_MAX_PER_JOB"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "scheduler.preempt_max_per_job",
});

export const preemptWindowMinutesSetting = defineSetting({
  key: "preempt_window_minutes",
  scope: "instance",
  type: z.int().min(1).max(10_080),
  default: DEFAULT_PREEMPT_WINDOW_MINUTES,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how much a yield job may be disturbed, so only a person changes it",
  description:
    "The window, in minutes, over which `preempt_max_per_job` counts the preemptions of one job (1 to 10080). Used only when `preempt_max_per_job` is 1 or more.",
  env: ["TURNTABLE_PREEMPT_WINDOW_MINUTES"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "scheduler.preempt_window_minutes",
});

/** Who may create an org for themselves from the web (`self_serve_orgs`). */
export const SELF_SERVE_ORGS = ["off", "allowlist", "any"] as const;
export type SelfServeOrgs = (typeof SELF_SERVE_ORGS)[number];
export const MAX_SELF_SERVE_ORG_LOGINS = 200;

export const selfServeOrgsSetting = defineSetting({
  key: "self_serve_orgs",
  scope: "instance",
  type: z.enum(SELF_SERVE_ORGS),
  default: "allowlist",
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides who may create orgs on this instance, so only a person changes it",
  description:
    "Who may create an org for themselves after signing in with GitHub: `off` (nobody; only the instance administrator creates orgs), `allowlist` (only the GitHub logins in `self_serve_org_logins`) or `any` (any GitHub account that signs in).",
  warning:
    "`any` lets every GitHub account that can reach this instance create an org and use its sandbox quota.",
  env: ["TURNTABLE_SELF_SERVE_ORGS"],
  toml: "auth.self_serve_orgs",
});

export const selfServeOrgLoginsSetting = defineSetting({
  key: "self_serve_org_logins",
  scope: "instance",
  type: z.array(z.string().regex(/^[A-Za-z0-9-]{1,39}$/)).max(MAX_SELF_SERVE_ORG_LOGINS),
  default: [] as string[],
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides who may create orgs on this instance, so only a person changes it",
  description:
    "GitHub logins (at most 200, compared without regard to case) that may create an org when `self_serve_orgs` is `allowlist`. In the environment, a comma-separated list.",
  env: ["TURNTABLE_SELF_SERVE_ORG_LOGINS"],
  envParse: (raw) =>
    raw
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v !== ""),
  toml: "auth.self_serve_org_logins",
});

/** Secret names that look like deploy or publish credentials (#657). */
export const deployNamePatternsSetting = defineSetting({
  key: "deploy_name_patterns",
  scope: "instance",
  type: z.array(z.string().regex(/^[A-Za-z0-9_*]{1,128}$/)).max(100),
  default: [...DEFAULT_DEPLOY_NAME_PATTERNS],
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides which secrets get the narrow default scope, so only a person changes it",
  description:
    "Name patterns (`*` matches any run of characters, case-insensitive, at most 100) for secrets that look like deploy or publish credentials, such as `NPM_TOKEN` or `*_DEPLOY_*`. Saving a matching secret stores it for the protected class only, requires a named environment and returns a warning, unless the caller passes `allow_broad_scope` (audited). In the environment, a comma-separated list.",
  warning:
    "Removing a pattern lets secrets with that name be saved for any class and without an environment.",
  loosens: (before, after) =>
    before
      .filter((p) => !after.includes(p))
      .map((p) => `secrets named like ${p} are no longer narrowed`),
  env: ["TURNTABLE_DEPLOY_NAME_PATTERNS"],
  envParse: (raw) =>
    raw
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v !== ""),
  toml: "vault.deploy_name_patterns",
});

/** Web sessions (#430): how long one may sit idle, and how long it lives at most. */
export const DEFAULT_SESSION_IDLE_HOURS = 12;
export const DEFAULT_SESSION_ABSOLUTE_DAYS = 7;

export const sessionIdleHoursSetting = defineSetting({
  key: "session_idle_hours",
  scope: "instance",
  type: z.int().min(1).max(168),
  default: DEFAULT_SESSION_IDLE_HOURS,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it decides how long a stolen browser session stays usable, so only a person changes it",
  description:
    "Hours a web session may sit unused before it is signed out (1 to 168). Each request from the session restarts the clock.",
  warning: "Raising this lengthens the time a session left open in a browser stays usable.",
  env: ["TURNTABLE_SESSION_IDLE_HOURS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "auth.session_idle_hours",
});

export const sessionAbsoluteDaysSetting = defineSetting({
  key: "session_absolute_days",
  scope: "instance",
  type: z.int().min(1).max(90),
  default: DEFAULT_SESSION_ABSOLUTE_DAYS,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it decides how long a stolen browser session stays usable, so only a person changes it",
  description:
    "Days a web session lives at most, however active it is (1 to 90). After that the person signs in with GitHub again.",
  warning: "Raising this lengthens the time a stolen session can be used.",
  env: ["TURNTABLE_SESSION_ABSOLUTE_DAYS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "auth.session_absolute_days",
});

/** Seconds a SIGTERM waits for running attempts after it starts a drain (#446). */
export const DEFAULT_DRAIN_TIMEOUT_SECONDS = 600;

export const drainTimeoutSecondsSetting = defineSetting({
  key: "drain_timeout_seconds",
  scope: "instance",
  type: z.int().min(0).max(3600),
  default: DEFAULT_DRAIN_TIMEOUT_SECONDS,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason:
    "it decides how long a shutdown waits for tenants' running jobs, so only a person changes it",
  description:
    "Seconds a SIGTERM waits for running attempts to finish before the server exits (0 to 3600). The server stops starting new attempts at once; attempts still running at the timeout are left for the next boot's reconcile.",
  env: ["TURNTABLE_DRAIN_TIMEOUT_SECONDS"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "scheduler.drain_timeout_seconds",
});

/**
 * Per-org and per-project `runs-on` label maps (#492). A map from a label to the NAME of a size
 * class the instance operator defined; a tenant never defines a
 * class, so it can reach only sizes the operator chose, still clamped by the operator's ceilings.
 * Project beats org beats the instance map; an untrusted run ignores all of them. Two keys because
 * a setting key is unique across scopes. No environment variable: the layers are the file and the
 * database.
 */
const runnerLabelMap = z
  .record(z.string().min(1).max(100), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/))
  .refine((m) => Object.keys(m).length <= 64, {
    message: "at most 64 labels",
  });
const runnerLabelsCommon = {
  type: runnerLabelMap,
  default: {} as Record<string, string>,
  role: "release_operator" as const,
  refuse: (m: Record<string, string>, ctx?: { orgSlug?: string }) => refuseLabelMap(m, ctx),
  // A bigger class costs the instance more: a value in an agent's context is not a human decision.
  mcpEditable: false,
  mcpReason: "it chooses how large a tenant's sandboxes are, so only a person changes it",
};

export const orgRunnerLabelsSetting = defineSetting({
  ...runnerLabelsCommon,
  key: "runner_labels",
  scope: "org",
  description:
    "Maps a `runs-on` label to the name of a sandbox size class the instance operator defined, for every project of the org. Overrides the instance label map; a project's `project_runner_labels` overrides this. A class the operator has not defined, or has not made available to the org (`tenantSelectable`, `orgs`), is refused, and the operator's ceilings still apply. An untrusted pull request ignores it.",
  toml: "runner_labels",
});

export const projectRunnerLabelsSetting = defineSetting({
  ...runnerLabelsCommon,
  key: "project_runner_labels",
  scope: "project",
  description:
    "Maps a `runs-on` label to the name of a sandbox size class the instance operator defined, for this project. Overrides the org's `runner_labels` and the instance label map. A class the operator has not defined, or has not made available to the org (`tenantSelectable`, `orgs`), is refused, and the operator's ceilings still apply. An untrusted pull request ignores it.",
  toml: "runner_labels",
});

/** How the org's jobs are spread over the configured providers (#744). Hard filters come first. */
export const placementPolicySetting = defineSetting({
  key: "placement_policy",
  scope: "org",
  type: z.enum(PLACEMENT_POLICIES),
  default: "balanced",
  role: "owner",
  mcpEditable: false,
  mcpReason:
    "it decides which provider runs a tenant's jobs and so what they cost, so only a person changes it",
  description:
    "How a job picks a provider when several are configured: `cost`, `latency`, `reliability`, or `balanced` (the three weighted equally). It only ranks the providers that pass the hard filters (today OS, isolation for the trust class and egress enforcement; GPU, region, ceilings and budget are not applied yet), so no value can send a job to a provider that cannot enforce its egress policy. The choice and every candidate's score or rejection are recorded in the audit log. No price, latency or reliability data is wired yet, so providers tie and the instance default (`default_provider`) is kept.",
  toml: "placement_policy",
});

/** Turns placement on for the org (#744). Off by default: routing stays as `org_provider` and the instance default say. */
export const placementEnabledSetting = defineSetting({
  key: "placement_enabled",
  scope: "org",
  type: z.boolean(),
  default: false,
  role: "owner",
  mcpEditable: false,
  mcpReason:
    "it decides which provider runs a tenant's jobs and so what they cost, so only a person changes it",
  description:
    "When on, a job whose project and org name no provider (`project_provider` and `org_provider` empty) is placed over every active provider the org can use, by `placement_policy`, after the hard filters. A provider below the run's isolation floor or unable to enforce its egress policy is never chosen; with none left the job fails closed with a reason. Off by default: jobs go to the named provider, else the instance default.",
  toml: "placement_enabled",
});

/** The cap a newly added project starts with (#659). Existing projects keep what they have. */
export const DEFAULT_PROJECT_MAX_CONCURRENT = 2;

export const defaultProjectMaxConcurrentSetting = defineSetting({
  key: "default_project_max_concurrent",
  scope: "org",
  type: z.int().min(0).max(1000),
  default: DEFAULT_PROJECT_MAX_CONCURRENT,
  role: "admin",
  mcpEditable: false,
  mcpReason: "it sets how many attempts a new project may run at once, so only a person changes it",
  description:
    "How many attempts at once a project gets when it is added (`add_project`, the Add repositories page), so a new project cannot starve the org's others. The caller may pass another value when adding. 0 adds projects paused. Existing projects keep the value they have; changing this never touches them. The instance's per-org cap still clamps it.",
  env: ["TURNTABLE_DEFAULT_PROJECT_MAX_CONCURRENT"],
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : raw),
  toml: "default_project_max_concurrent",
});

/** Default of the new-run reserve (#821). */
export const DEFAULT_RESERVED_SLOTS_NEW_RUNS = 1;
/** A project's effective cap must be at least this for the reserve to hold a slot idle. */
export const RESERVE_MIN_CAP = 4;

export const reservedSlotsNewRunsSetting = defineSetting({
  key: "reserved_slots_new_runs",
  scope: "project",
  type: z.int().min(0).max(1000),
  default: DEFAULT_RESERVED_SLOTS_NEW_RUNS,
  role: "admin",
  mcpEditable: true,
  description:
    "How many of the project's slots are kept for runs not yet being served (a run with no attempt running in the project), so a new run's first job does not wait behind a full run. Only a project whose effective cap (the lowest of its `max_concurrent`, the per-org cap and the org's concurrency quota) is 4 or more holds a reserve; below that, claims are plain first come, first served. Always leaves at least one slot to the others. 0 turns the reserve off.",
  toml: "reserved_slots_new_runs",
});

/** Sandbox limits (#661): the scheduler's two caps and the Daytona provider's two. */
export const DEFAULT_GLOBAL_CAP = 4;
export const DEFAULT_ORG_CAP = 2;

const wholeNumber = (raw: string): unknown => (/^\d+$/.test(raw) ? Number(raw) : raw);

export const schedulerGlobalCapSetting = defineSetting({
  key: "scheduler_global_cap",
  scope: "instance",
  type: z.int().min(1).max(10_000),
  default: DEFAULT_GLOBAL_CAP,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how much of the fleet tenants may use, so only a person changes it",
  description:
    "Most jobs running at once across the instance (1 to 10000). Read at every claim: a change applies to the next claim with no restart. Lowering it never stops a running job; new claims wait until usage is under it. `TURNTABLE_GLOBAL_CAP` and `--global-cap` lock it.",
  env: ["TURNTABLE_GLOBAL_CAP"],
  envParse: wholeNumber,
  toml: "scheduler.global_cap",
});

export const schedulerOrgCapSetting = defineSetting({
  key: "scheduler_org_cap",
  scope: "instance",
  type: z.int().min(1).max(10_000),
  default: DEFAULT_ORG_CAP,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how much of the fleet one tenant may use, so only a person changes it",
  description:
    "Most jobs running at once per org (1 to 10000), the ceiling `set_quotas` and `max_concurrent` clamp to. Read at every claim: a change applies to the next claim with no restart. Lowering it never stops a running job. `TURNTABLE_ORG_CAP` and `--org-cap` lock it.",
  env: ["TURNTABLE_ORG_CAP"],
  envParse: wholeNumber,
  toml: "scheduler.org_cap",
});

/**
 * A number from a provider config document: the text of `TURNTABLE_PROVIDER_CONFIG_JSON`, or the
 * file `TURNTABLE_PROVIDER_CONFIG` names. Undefined when the document does not set it (or is not
 * readable here: the provider's own loader reports that at boot).
 */
function providerConfigNumber(raw: string, pick: (c: Record<string, unknown>) => unknown): unknown {
  let text = raw;
  if (!raw.startsWith("{")) {
    try {
      text = readFileSync(raw, "utf8");
    } catch {
      return undefined;
    }
  }
  try {
    const c = JSON.parse(text) as unknown;
    return typeof c === "object" && c !== null && !Array.isArray(c)
      ? pick(c as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const pickMaxLive = (c: Record<string, unknown>): unknown => c.maxLive;
const pickCreateConcurrency = (c: Record<string, unknown>): unknown => c.createConcurrency;
const pickCpuLimit = (c: Record<string, unknown>): unknown => {
  const o = c.ownerCiPreflight;
  return typeof o === "object" && o !== null ? (o as Record<string, unknown>).cpuLimit : undefined;
};

/** The default of `provider_daytona_max_live`: the provider's own default. */
export const DEFAULT_DAYTONA_MAX_LIVE = 2;

export const providerDaytonaMaxLiveSetting = defineSetting({
  key: "provider_daytona_max_live",
  scope: "instance",
  type: z.int().min(1).max(HARD_MAX_LIVE),
  default: DEFAULT_DAYTONA_MAX_LIVE,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how many sandboxes the instance holds in the provider's account",
  description: `Most live Daytona sandboxes of this instance's fleet at once (1 to ${HARD_MAX_LIVE}, the provider's hard ceiling). Read at every sandbox create: lowering it never stops a running sandbox, it holds new creates. \`maxLive\` in the provider config (\`TURNTABLE_PROVIDER_CONFIG\`, \`TURNTABLE_PROVIDER_CONFIG_JSON\`) or \`TURNTABLE_DAYTONA_MAX_LIVE\` locks it.`,
  env: [
    "TURNTABLE_DAYTONA_MAX_LIVE",
    "TURNTABLE_PROVIDER_CONFIG_JSON",
    "TURNTABLE_PROVIDER_CONFIG",
  ],
  envDocument: true,
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : providerConfigNumber(raw, pickMaxLive)),
  toml: "provider.daytona.max_live",
});

export const providerDaytonaCpuLimitSetting = defineSetting({
  key: "provider_daytona_cpu_limit",
  scope: "instance",
  type: z.int().min(1).max(10_000),
  default: DEFAULT_ORG_CPU_LIMIT,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how much of the provider's account the instance may use",
  description:
    "vCPU in use in the Daytona org above which a new sandbox create waits (1 to 10000). Read at every create. `ownerCiPreflight.cpuLimit` in the provider config (`TURNTABLE_PROVIDER_CONFIG`, `TURNTABLE_PROVIDER_CONFIG_JSON`) or `TURNTABLE_DAYTONA_CPU_LIMIT` locks it.",
  env: [
    "TURNTABLE_DAYTONA_CPU_LIMIT",
    "TURNTABLE_PROVIDER_CONFIG_JSON",
    "TURNTABLE_PROVIDER_CONFIG",
  ],
  envDocument: true,
  envParse: (raw) => (/^\d+$/.test(raw) ? Number(raw) : providerConfigNumber(raw, pickCpuLimit)),
  toml: "provider.daytona.cpu_limit",
});

export const providerDaytonaCreateConcurrencySetting = defineSetting({
  key: "provider_daytona_create_concurrency",
  scope: "instance",
  type: z.int().min(1).max(MAX_CREATE_CONCURRENCY),
  default: DEFAULT_CREATE_CONCURRENCY,
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides how many sandbox create calls the instance sends to the provider at once",
  description: `Most Daytona sandbox creates in flight at once (1 to ${MAX_CREATE_CONCURRENCY}). A create waiting on capacity holds no slot: only the create call and the sandbox setup do. Read at every create: lowering it never stops a running create. \`createConcurrency\` in the provider config (\`TURNTABLE_PROVIDER_CONFIG\`, \`TURNTABLE_PROVIDER_CONFIG_JSON\`) or \`TURNTABLE_DAYTONA_CREATE_CONCURRENCY\` locks it.`,
  env: [
    "TURNTABLE_DAYTONA_CREATE_CONCURRENCY",
    "TURNTABLE_PROVIDER_CONFIG_JSON",
    "TURNTABLE_PROVIDER_CONFIG",
  ],
  envDocument: true,
  envParse: (raw) =>
    /^\d+$/.test(raw) ? Number(raw) : providerConfigNumber(raw, pickCreateConcurrency),
  toml: "provider.daytona.create_concurrency",
});

/**
 * Which provider row new sandboxes are created on (#906). The `default` row (the environment or
 * TOML provider) unless the instance administrator names another active row. A row that is
 * draining, disabled or missing fails jobs closed with a reason.
 */
export const defaultProviderSetting = defineSetting({
  key: "default_provider",
  scope: "instance",
  type: z
    .string()
    .regex(/^(?:[a-z][a-z0-9]*(-[a-z0-9]+)*)?$/)
    .max(20),
  default: "default",
  role: "instance_admin",
  instanceAdminOnly: true,
  mcpEditable: false,
  mcpReason: "it decides which compute provider account every job runs on",
  description:
    "The name of the compute provider row new sandboxes are created on (`default`, the provider the environment or TOML configures, unless named). The row must be active: a draining, disabled or missing row fails jobs closed with a reason. Running sandboxes are never moved. Rows are managed with `instance_provider_put`.",
  toml: "provider.default",
});

/**
 * Which provider an org's new sandboxes are created on by default (#907): one of the org's own
 * rows, or an instance row available to it. Empty uses the instance default (`default_provider`).
 * A project's own `project_provider` wins over it. Owners and admins set it; the name is checked
 * against the org's usable providers when written and again at routing, so a provider the org
 * cannot use fails the org's jobs closed with a reason.
 */
export const orgProviderSetting = defineSetting({
  key: "org_provider",
  scope: "org",
  type: z
    .string()
    .regex(/^(?:[a-z][a-z0-9]*(-[a-z0-9]+)*)?$/)
    .max(20),
  default: "",
  role: "admin",
  mcpEditable: false,
  mcpReason: "it decides which compute provider account this org's jobs run on",
  description:
    "The name of the compute provider this org's new sandboxes are created on by default: one of its own providers, or an instance provider available to it (empty uses the instance default). A project's own choice wins. A provider that is draining, disabled, not available to the org or too weak for a run fails the run closed with a reason. Running sandboxes are never moved.",
  toml: "compute_provider",
});

/**
 * Which provider a project's new sandboxes are created on (#906, #907). Empty uses the org's
 * default (`org_provider`), then the instance default. A project owner or admin picks only among
 * the providers the org can use: its own rows, and instance rows available to it that it has not
 * opted out of. The name is checked when written and again at routing, and the isolation and
 * egress a run needs still filter: a provider that is too weak fails the run closed.
 */
export const projectProviderSetting = defineSetting({
  key: "project_provider",
  scope: "project",
  type: z
    .string()
    .regex(/^(?:[a-z][a-z0-9]*(-[a-z0-9]+)*)?$/)
    .max(20),
  default: "",
  role: "admin",
  mcpEditable: false,
  mcpReason: "it decides which compute provider account this project's jobs run on",
  description:
    "The name of the compute provider this project's new sandboxes are created on: one of the org's own providers, or an instance provider available to the org (empty uses `org_provider`, then `default_provider`). The provider must be active and strong enough for each run, or the run fails closed with a reason. Running sandboxes are never moved.",
  toml: "provider",
});

/** The shipped registry. */
/**
 * Checkout size budgets (#677): what a checkout of a repository may fetch, unpack and pack. The
 * instance value is the default for every project (the environment variables that always set it
 * still lock it), a project may override it up to the instance ceiling, and a full-history
 * delivery multiplies all three by `FULL_HISTORY_FACTOR` (4). Raising a budget raises what a
 * hostile repository may make the checkout child use, so every one is instance-administrator only
 * and never an MCP edit; the guards that are not budgets (per-object, tree, entry, delta chain,
 * deadline, symlink and name checks) do not change.
 */
type BudgetSpec = {
  name: "pack" | "unpacked" | "tarball";
  /** Default, ceiling default and top, in MiB. The top is the environment variable's own bound. */
  def: number;
  ceiling: number;
  max: number;
  what: string;
  env: string;
};

const CHECKOUT_BUDGETS: readonly BudgetSpec[] = [
  {
    name: "pack",
    def: 128,
    ceiling: 1024,
    max: 4096,
    what: "the packfile the server sends",
    env: "TURNTABLE_CHECKOUT_MAX_PACK_MIB",
  },
  {
    name: "unpacked",
    def: 512,
    ceiling: 4096,
    max: 16384,
    what: "all object data once the pack is unpacked, deltas included, and the files written from it",
    env: "TURNTABLE_CHECKOUT_MAX_UNPACKED_MIB",
  },
  {
    name: "tarball",
    def: 256,
    ceiling: 1024,
    max: 4096,
    what: "the gzip tarball handed to the sandbox",
    env: "TURNTABLE_CHECKOUT_MAX_TARBALL_MIB",
  },
];

const mibEnv = (raw: string): unknown => (/^\d+$/.test(raw) ? Number(raw) : raw);

function checkoutBudgetSettings(b: BudgetSpec): SettingDef[] {
  const inst = `checkout_max_${b.name}_mib`;
  const ceil = `checkout_ceiling_${b.name}_mib`;
  const why =
    "raising it raises what one repository may make the checkout use, so a person does it";
  return [
    defineSetting({
      key: inst,
      scope: "instance",
      type: z.int().min(1).max(b.max),
      default: b.def,
      role: "instance_admin",
      instanceAdminOnly: true,
      mcpEditable: false,
      mcpReason: why,
      description: `Most MiB of ${b.what} that a checkout of a shallow tree may take, for every project (1 to ${b.max}). A full-history checkout (\`fetch-depth: 0\`) gets ${FULL_HISTORY_FACTOR} times this. A project overrides it with \`project_${inst}\`, up to \`${ceil}\`. A checkout over it ends \`infra_error\` with kind \`fetch_limit\`. Memory: the checkout child holds unpacked data in memory, so the effective budget is clamped to \`TURNTABLE_CHECKOUT_MAX_MEMORY_MIB\` minus the pack budget and 256 MiB: raise the memory ceiling with it.`,
      warning:
        "Raising this lets a hostile repository make the checkout child use more disk and memory.",
      env: [b.env],
      envParse: mibEnv,
      toml: `checkout.max_${b.name}_mib`,
    }),
    defineSetting({
      key: ceil,
      scope: "instance",
      type: z.int().min(1).max(b.max),
      default: Math.min(b.ceiling, b.max),
      role: "instance_admin",
      instanceAdminOnly: true,
      mcpEditable: false,
      mcpReason: why,
      description: `The most MiB a project's \`project_${inst}\` may be set to (1 to ${b.max}). A higher value is refused, and a stored one above it is clamped to it. It does not limit the full-history multiplier.`,
      env: [b.env.replace("_MAX_", "_CEILING_")],
      envParse: mibEnv,
      toml: `checkout.ceiling_${b.name}_mib`,
    }),
    defineSetting({
      key: `project_${inst}`,
      scope: "project",
      type: z.int().min(0).max(b.max),
      default: 0,
      role: "admin",
      instanceAdminOnly: true,
      ceiling: ceil,
      mcpEditable: false,
      mcpReason: why,
      description: `Most MiB of ${b.what} that a checkout of this project's shallow tree may take (0 uses \`${inst}\`, else up to \`${ceil}\`). A full-history checkout gets ${FULL_HISTORY_FACTOR} times it. Raise it for one large repository without raising the limit for every project.`,
      warning:
        "Raising this lets this project's repository make the checkout child use more disk and memory.",
      toml: `checkout_max_${b.name}_mib`,
    }),
  ];
}

export const checkoutBudgetSettingList = CHECKOUT_BUDGETS.flatMap(checkoutBudgetSettings);

/** The public status page and its availability record (#725). Read once at boot. */
export const statusPageSetting = defineSetting({
  key: "status_page",
  scope: "instance",
  type: z.boolean(),
  default: false,
  role: "instance_admin",
  instanceAdminOnly: true,
  bootOnly: true,
  mcpEditable: false,
  mcpReason:
    "it publishes unauthenticated pages and starts outbound traffic, so only a person decides",
  description:
    "Serves the public status page (`/status`, `/status.json`), keeps its availability record and reads GitHub's public status feed every five minutes. The page is unauthenticated and shows jobs started per day. Set only from the environment or `turntable.toml` and read at boot, so a change needs a restart. Off by default. Run one replica per data directory: the record is a local file.",
  warning: "The page shows aggregate job counts to anyone, with no sign-in.",
  env: ["TURNTABLE_STATUS_PAGE"],
  envParse: (raw) =>
    raw === "1" || raw === "true" ? true : raw === "0" || raw === "false" ? false : raw,
  toml: "status_page",
});

export const settingsRegistry = createSettingsRegistry([
  statusPageSetting,
  backupKeepSetting,
  walCheckpointIntervalSetting,
  walTruncateThresholdSetting,
  walJournalSizeLimitSetting,
  logStoreSetting,
  logDirSetting,
  logRetentionDaysSetting,
  logMaxBytesSetting,
  logS3EndpointSetting,
  logS3BucketSetting,
  logS3RegionSetting,
  deployNamePatternsSetting,
  jobLogGrepScanBytesSetting,
  jobLogGrepDeadlineSetting,
  sandboxCostPerVcpuMinuteSetting,
  approverRebootstrapDelaySetting,
  defaultProjectMaxConcurrentSetting,
  orgTokenRemintDelaySetting,
  publicRepoTtlSetting,
  auditAnchorSinkUrlSetting,
  auditAnchorExportIntervalSetting,
  otelEnabledSetting,
  otelEndpointSetting,
  otelHeadersRefSetting,
  otelSampleRateSetting,
  untrustedRunApprovalSetting,
  checksModeSetting,
  checksSkipPathFilteredSetting,
  prApprovalLabelSetting,
  schedulesSetting,
  resultCacheSetting,
  resultCacheUpliftSetting,
  resultCacheTtlDaysSetting,
  prCodeScanningUploadSetting,
  prSummaryCommentSetting,
  stepRetrySetting,
  concurrencyQueueMaxSetting,
  runDispatchAgentsSetting,
  releaseApprovalLevelSetting,
  cancelProtectedSetting,
  approvalPolicySetting,
  schedulingClassSetting,
  reservedSlotsNewRunsSetting,
  preemptMaxPerJobSetting,
  preemptWindowMinutesSetting,
  drainTimeoutSecondsSetting,
  schedulerGlobalCapSetting,
  schedulerOrgCapSetting,
  providerDaytonaMaxLiveSetting,
  providerDaytonaCpuLimitSetting,
  providerDaytonaCreateConcurrencySetting,
  defaultProviderSetting,
  orgProviderSetting,
  projectProviderSetting,
  sessionIdleHoursSetting,
  sessionAbsoluteDaysSetting,
  selfServeOrgsSetting,
  selfServeOrgLoginsSetting,
  orgRunnerLabelsSetting,
  projectRunnerLabelsSetting,
  placementPolicySetting,
  placementEnabledSetting,
  ...checkoutBudgetSettingList,
]);
