import { sql } from "drizzle-orm";
import {
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Portable types only, so a Postgres dialect is a mechanical port: ULID text ids, epoch-ms
// integer timestamps (UTC), 0/1 integer booleans, JSON as text, enums as text + CHECK, no arrays.
// Every tenant-owned table carries `org_id`; see src/db/repos for the scoped access layer.

const nowMs = sql`(unixepoch() * 1000)`;
const createdAt = () => integer("created_at", { mode: "number" }).notNull().default(nowMs);

export const JOB_STATES = [
  "queued",
  "running",
  "success",
  "failure",
  "infra_error",
  "awaiting_approval",
  "cancelled",
  "skipped",
] as const;
export type JobState = (typeof JOB_STATES)[number];

/**
 * Event types in the feed. Append-only; new types are additive. The column is plain text with no
 * CHECK: `appendEvent` refuses a type not listed here, so adding one never rebuilds the table.
 */
export const EVENT_TYPES = [
  "run.queued",
  "run.started",
  "run.finished",
  "job.state_changed",
  "attempt.step",
  "attempt.cut",
  "attempt.infra_retry",
  "attempt.drain_cut_not_retried",
  "approval.required",
  "approval.changed",
  "infra.error",
  "infra.sandbox_reaped",
  "quota.warning",
  "quota.reached",
  "webhook.disabled",
  "approver.bootstrapped",
  "approvers.depleted",
  "release.auto_approved",
  "release.auto_released",
  "environment.auto_released",
  "approval.policy_loosened",
  "org.token_reminted",
  "org.token_minted",
  "org.tokens_exhausted",
  "org.token_revoked",
  "org.installation_claim_started_by_instance",
  "org.installation_bound_by_instance",
  "org.member_invited",
  "org.member_joined",
  "installation_claim.updated",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const STEP_STAGES = ["pre", "main", "post"] as const;
export type StepStage = (typeof STEP_STAGES)[number];

export const STEP_RESULTS = ["success", "failure", "skipped", "cancelled"] as const;
export type StepResult = (typeof STEP_RESULTS)[number];

/** Why a job waits for a human: an untrusted PR author, or a protected environment. */
export const APPROVAL_KINDS = ["untrusted_author", "environment", "gate"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const MEMBER_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** Roles an agent token can hold. Org roles (MEMBER_ROLES) belong to people, never to tokens. */
export const AGENT_ROLES = ["reader", "operator", "release_operator"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/**
 * What holds an API token: `agent` (an MCP client or script an untrusted pull request could
 * prompt) or `person` (a human's own token). Set at mint time and never changed. A token with no
 * kind is an agent: the column defaults to it, so tokens minted before it existed fail closed.
 */
export const TOKEN_KINDS = ["agent", "person"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/** Who may release a run held for an untrusted author (`untrusted_run_approval`, per project). */
export const UNTRUSTED_RUN_APPROVALS = ["human", "no_agents", "any"] as const;
export type UntrustedRunApproval = (typeof UNTRUSTED_RUN_APPROVALS)[number];

export const FORGES = ["github"] as const;
export type Forge = (typeof FORGES)[number];

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`${column} IN (${values.map((v) => `'${v}'`).join(", ")})`);

/** One row per installation. Instance-level config; not tenant-owned. */
export const instance = sqliteTable("instance", {
  id: text("id").primaryKey(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
});

// ---- tenancy ----

export const orgs = sqliteTable("orgs", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  /** JSON array of allowed action owners (`actions`, `docker`, ...). Null means no allowlist. */
  actionOwnerAllowlist: text("action_owner_allowlist"),
  /**
   * Lowest agent role that may call `approve_run` in this org: `release_operator` (default) or
   * `operator`. An operator token may belong to an agent that has just read an untrusted pull
   * request's text, which is why the default is the stricter role.
   */
  approveRunMinRole: text("approve_run_min_role").notNull().default("release_operator"),
  /** Incident freeze (`incident_freeze`): no attempt of this org is claimed while set. */
  frozenAt: integer("frozen_at", { mode: "number" }),
  frozenReason: text("frozen_reason"),
  frozenBy: text("frozen_by"),
  createdAt: createdAt(),
});

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** 1: every `uses:` must already be a full commit sha; tags and branches are refused. */
    requireShaPins: integer("require_sha_pins").notNull().default(0),
    /**
     * Sandbox egress for the project's server runs: `none`, `open` or `allowlist`. A repo's own
     * `egress` in the poll config overrides it. Default `none`.
     */
    egress: text("egress").notNull().default("none"),
    /**
     * Ref patterns (JSON array text) that count as a release for signing, for example
     * `["refs/tags/v*"]`. Null: the default, `refs/tags/v*`.
     */
    releaseRefs: text("release_refs"),
    /**
     * The key releases are signed with: `builtin:<name>`, `aws-kms:<key id or ARN>` or
     * `gcp-kms:<key version name>`. Null: this project cannot sign.
     */
    signingKey: text("signing_key"),
    /**
     * The environment whose approval a release signature needs, set here and never by the caller.
     * Null: `release`.
     */
    signingEnvironment: text("signing_environment"),
    /**
     * Whether the server reports job results to the forge as check runs: `off` (default),
     * `shadow` (always neutral, the real result in the text) or `live` (real conclusions). Set
     * only from the CLI (`turntable policy set --checks-mode`).
     */
    checksMode: text("checks_mode").notNull().default("off"),
    /**
     * Ingest settings (JSON text, validated by the poll layer) for a repo bound to this project
     * through a GitHub installation: workflow path, default branch, pull request mode, trusted
     * authors, merge queue. Null (default): the project is not ingested. Set only from the CLI
     * (`turntable policy set --ingest`), because it decides who is trusted.
     */
    ingestConfig: text("ingest_config"),
    /** Incident freeze for this project alone; the org's freeze applies on top of it. */
    frozenAt: integer("frozen_at", { mode: "number" }),
    frozenReason: text("frozen_reason"),
    frozenBy: text("frozen_by"),
    /**
     * 1: release-class jobs of the project may restore caches written by release-class jobs.
     * Default 0: a release job restores nothing (it consumes nothing a lower class could write).
     */
    cacheReleaseRestore: integer("cache_release_restore").notNull().default(0),
    /**
     * The audiences a job of this project may ask the org's OIDC issuer for (JSON array text).
     * Null (default): any audience, as before. Set, a mint for another audience is refused and
     * audited.
     */
    oidcAudiences: text("oidc_audiences"),
    /**
     * The provider snapshot this project's sandboxes start from (Daytona: an existing snapshot
     * name). Null (default): the size class's snapshot, else the provider config's. Set by the
     * instance operator only.
     */
    sandboxSnapshot: text("sandbox_snapshot"),
    /**
     * Most attempts of this project running at once. Null: no project limit (the org's and the
     * instance's caps still apply). It can only lower, never lift, those caps. Set by the instance
     * operator only.
     */
    maxConcurrent: integer("max_concurrent", { mode: "number" }),
    /**
     * The forge repo id of the binding this project last lost (an installation sync dropped it),
     * and when. A re-grant of the same id in the same org re-attaches to the project with the
     * newest `unboundAt` that has no binding now. Both are cleared when the project is bound
     * again. Null: never unbound, or bound.
     */
    lastForgeRepoId: text("last_forge_repo_id"),
    unboundAt: integer("unbound_at", { mode: "number" }),
    /**
     * When someone ADDED this project on purpose (`add_project`, `onboard_repos`). Null: made by
     * installation sync before an add was a separate step (#577) or by another path. Marks the
     * project as not prunable and as one a re-grant may re-attach.
     */
    addedAt: integer("added_at", { mode: "number" }),
    /**
     * Who may approve a run held for an untrusted author: `human` (only an enrolled approver's
     * signature), `no_agents` (default: not over MCP, not with an agent token) or `any`. Raising
     * it to `any` is an instance-administrator act and is audited.
     */
    untrustedRunApproval: text("untrusted_run_approval").notNull().default("no_agents"),
    /**
     * 1: the project's runs have a public page (`/public/<org>/<project>/runs/<id>`) anyone can
     * read without signing in, but only while every repo bound to the project is public. Default
     * 0. Set only from the CLI (`turntable policy set --public-runs on`).
     */
    publicRuns: integer("public_runs").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    unique("projects_org_slug_unique").on(t.orgId, t.slug),
    // Target for composite FKs, so children cannot point at another org's project.
    unique("projects_id_org_unique").on(t.id, t.orgId),
    check(
      "projects_untrusted_run_approval_check",
      inList("untrusted_run_approval", UNTRUSTED_RUN_APPROVALS),
    ),
  ],
);

export const projectRepos = sqliteTable(
  "project_repos",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    forge: text("forge").notNull(),
    installationId: text("installation_id"),
    /** Forge's stable numeric repo id (survives renames); prefer it for webhook routing. */
    forgeRepoId: text("forge_repo_id"),
    /** Stored lowercase: forge owner and repo names are case-insensitive. */
    owner: text("owner").notNull(),
    repo: text("repo").notNull(),
    /**
     * 1: the forge reported the repo as public at the last installation sync. Default 0 (private):
     * a repo never synced, or one whose visibility is unknown, is never public.
     */
    repoPublic: integer("repo_public").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("project_repos_forge_owner_repo_unique").on(t.forge, t.owner, t.repo),
    // NULLs are distinct in SQLite unique indexes, so repos without an id do not collide.
    unique("project_repos_forge_repo_id_unique").on(t.forge, t.forgeRepoId),
    check("project_repos_forge_check", inList("forge", FORGES)),
  ],
);

/** Global identity (a person can belong to several orgs), so no org_id here. */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").unique(),
  displayName: text("display_name").notNull(),
  createdAt: createdAt(),
});

export const orgMembers = sqliteTable(
  "org_members",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId] }),
    check("org_members_role_check", inList("role", MEMBER_ROLES)),
  ],
);

// ---- runs ----

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    workflowPath: text("workflow_path").notNull(),
    event: text("event").notNull(),
    ref: text("ref").notNull(),
    sha: text("sha"),
    /** Metadata the forge (or `turntable run`) supplies. All forge text: untrusted when shown. */
    workflowName: text("workflow_name"),
    /** The workflow's `run-name`, evaluated at plan time; null when it has none (the default title applies). */
    runName: text("run_name"),
    commitMessage: text("commit_message"),
    /** Forge login of whoever triggered it. */
    actor: text("actor"),
    headBranch: text("head_branch"),
    prNumber: integer("pr_number"),
    /**
     * Run-level planning facts as JSON text: the workflow `env`, the `github` and `vars`
     * contexts that `if:` expressions see, and the `concurrency` setting. The scheduler reads it
     * to decide when a job may run.
     */
    plan: text("plan"),
    /** The workflow's concurrency group (project-wide), for cancel-in-progress. */
    concurrencyGroup: text("concurrency_group"),
    /**
     * Started by `turntable run`: only the process that started it runs its attempts. A server's
     * worker never claims them, so a shared data directory is safe.
     */
    local: integer("local", { mode: "boolean" }).notNull().default(false),
    /**
     * The repo a poll-created run is for (`owner/name`, lower case); null for local runs and
     * runs from before this column. A project may bind several repos, so pull request numbers,
     * concurrency groups and waiting caps are all scoped by it.
     */
    repo: text("repo"),
    /**
     * The trust decision (JSON text: class, reasons, the forge facts it came from, the workflow
     * hash, when). Null for runs with no decision (local runs, runs from before trust classes).
     */
    trust: text("trust"),
    /**
     * Who approved this run and for what (JSON text: by, at, head_sha, workflow_hash); null until
     * approved. An approval is bound to the sha and workflow hash, and never raises the class.
     */
    approval: text("approval"),
    /**
     * The git tree sha of the commit the run's first checkout read (#899); null until a job
     * checked out, and for runs from before this column. Read by checks_for_sha's `green_via`.
     */
    tree: text("tree"),
    /** Aggregate of its jobs; same vocabulary as job state. */
    status: text("status").notNull().default("queued"),
    createdAt: createdAt(),
    startedAt: integer("started_at", { mode: "number" }),
    finishedAt: integer("finished_at", { mode: "number" }),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("runs_id_org_project_unique").on(t.id, t.orgId, t.projectId),
    check("runs_status_check", inList("status", JOB_STATES)),
    index("runs_project_created_idx").on(t.orgId, t.projectId, t.createdAt),
    index("runs_sha_idx").on(t.orgId, t.sha),
    index("runs_tree_idx").on(t.orgId, t.projectId, t.tree),
    index("runs_concurrency_idx").on(t.orgId, t.projectId, t.concurrencyGroup),
    // The live-run probe of a concurrency group (#989): seek the older unfinished runs.
    index("runs_group_live_idx").on(t.orgId, t.projectId, t.concurrencyGroup, t.status, t.id),
  ],
);

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    jobKey: text("job_key").notNull(),
    name: text("name").notNull(),
    /** Job keys this job waits for, as a JSON array text. */
    needs: text("needs").notNull().default("[]"),
    /** This leg's matrix values as a JSON object text; null when the job has no matrix. */
    matrix: text("matrix"),
    /** One of APPROVAL_KINDS or null. Validated in createJob, not by a CHECK: a CHECK would force a table rebuild. */
    approvalKind: text("approval_kind"),
    /** The planned job as JSON text (key, ids, if:, outputs, continue-on-error ...). */
    planned: text("planned"),
    /** The job's outputs as a JSON object text, written when it finishes. */
    outputs: text("outputs"),
    state: text("state").notNull().default("queued"),
    /** Set only for `success` and `failure`. */
    exitCode: integer("exit_code"),
    createdAt: createdAt(),
    startedAt: integer("started_at", { mode: "number" }),
    finishedAt: integer("finished_at", { mode: "number" }),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    foreignKey({
      columns: [t.runId, t.orgId, t.projectId],
      foreignColumns: [runs.id, runs.orgId, runs.projectId],
    }),
    unique("jobs_id_org_project_unique").on(t.id, t.orgId, t.projectId),
    unique("jobs_run_key_unique").on(t.runId, t.jobKey),
    check("jobs_state_check", inList("state", JOB_STATES)),
    index("jobs_run_idx").on(t.orgId, t.runId),
  ],
);

export const jobAttempts = sqliteTable(
  "job_attempts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    jobId: text("job_id").notNull(),
    attempt: integer("attempt").notNull(),
    state: text("state").notNull().default("queued"),
    provider: text("provider").notNull(),
    /** The kind of the provider row when the attempt started, so past usage is priced by what it ran on (#906). Null: an attempt from before rows. */
    providerKind: text("provider_kind"),
    sandboxId: text("sandbox_id"),
    exitCode: integer("exit_code"),
    errorClass: text("error_class"),
    /** For an infra_error attempt: the named kind (`INFRA_KINDS`), null when none was known. */
    infraKind: text("infra_kind"),
    /** Set when a person or agent asked for this attempt (a rerun); the reason they gave. */
    rerunReason: text("rerun_reason"),
    /** The forge check run reporting this attempt, so a retry or a re-attach updates it. */
    checkRunId: text("check_run_id"),
    /**
     * When a sweep took the exclusive claim to post this attempt's skipped check (epoch ms). A
     * claim older than the sweep's TTL is retaken, so a worker that died before posting strands
     * nothing.
     */
    skipCheckClaimedAt: integer("skip_check_claimed_at", { mode: "number" }),
    /**
     * When the check reporter found nothing to post for this skipped attempt (checks off, a local
     * run, a repo not installed through the App) and stopped looking. Null: not dismissed. The
     * sweep skips dismissed attempts, so a restart does not re-sweep them.
     */
    checkDismissedAt: integer("check_dismissed_at", { mode: "number" }),
    /** Why it was dismissed (`DismissReason`), so an event that resolves the reason can clear it. */
    checkDismissedReason: text("check_dismissed_reason"),
    /**
     * When the reporter posted this attempt's check as `queued` (epoch ms), before its sandbox
     * started (#733). Cleared when the check moves to `in_progress` or completes, so a set value
     * on a settled attempt means a check still pending on the forge, which a sweep completes.
     */
    checkQueuedAt: integer("check_queued_at", { mode: "number" }),
    /** The checks mode (`live` or `shadow`) the queued check was named under, so a flip closes it. */
    checkQueuedMode: text("check_queued_mode"),
    /**
     * The resolved job plan (actions pinned to shas, layout, argv, files) as JSON text, stored
     * when the attempt starts, so a restarted controller can re-attach with no repo fetch.
     */
    plan: text("plan"),
    /**
     * The trust class this attempt runs as, after the demotion rule, written once by the
     * scheduler before the sandbox starts. The secrets vault trusts only this: a null means
     * "not decided", and the vault refuses.
     */
    trustClass: text("trust_class"),
    /** The provider exec running the attempt, so a restarted controller can probe it. */
    execId: text("exec_id"),
    /**
     * Why this attempt cannot be re-attached by another controller (#761), written before its exec
     * starts: `secrets proxy`, `artifact credential` or `job token`, credentials only this process holds. Null:
     * re-attachable once its exec is recorded.
     */
    adoptBlock: text("adopt_block"),
    /**
     * What another controller needs to rebuild this attempt's credentials (#787), as JSON: times,
     * the GitHub token's permissions, a hash of the proxy rules, the proxy endpoint and seed check
     * values (scheduler/adopt-credentials.ts). Never a secret: the credentials themselves are
     * derived again from the master key. Null: none recorded (an older attempt).
     */
    adoptSpec: text("adopt_spec"),
    /**
     * The log checkpoint (#761): the stored log holds exactly the rendering of the exec's output up
     * to `exec_log_offset` in its first `log_checkpoint` bytes. A controller that re-attaches
     * truncates the stored log there and renders from that exec offset on, so nothing is lost or
     * written twice. Null: no checkpoint yet (the whole exec log is replayed).
     */
    execLogOffset: integer("exec_log_offset", { mode: "number" }),
    logCheckpoint: integer("log_checkpoint", { mode: "number" }),
    /**
     * Scheduler lease. A worker that claims a queued attempt owns it until `lease_expires_at`
     * and extends it by heartbeat. An expired lease on a running attempt means its worker is
     * gone: the reconciler resolves it.
     */
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: integer("lease_expires_at", { mode: "number" }),
    heartbeatAt: integer("heartbeat_at", { mode: "number" }),
    /**
     * Why this queued attempt is not running (#775): `needs`, `project_cap`, `org_cap`,
     * `instance_cap`, `quota:<metric>`, `yield`, `drain` or `claimable`. Written by the claim pass
     * only when the reason changes. Null until the first pass has looked at it.
     */
    waitingReason: text("waiting_reason"),
    /** When `waiting_reason` last changed (epoch ms); null until the first reason is set. */
    waitingSince: integer("waiting_since", { mode: "number" }),
    /** Queued time per finished reason as JSON (`{"needs": 1200}`, ms), closed when the attempt starts. */
    waitedMs: text("waited_ms"),
    createdAt: createdAt(),
    startedAt: integer("started_at", { mode: "number" }),
    finishedAt: integer("finished_at", { mode: "number" }),
    /**
     * When the provider's create returned: the sandbox exists and is billed from here. An attempt's
     * own duration (started to finished) also covers time spent waiting for provider capacity, so
     * sandbox-minutes are counted from these two columns, not from that.
     */
    sandboxCreatedAt: integer("sandbox_created_at", { mode: "number" }),
    /** When the provider confirmed the destroy. Null: never confirmed (the provider's own TTL ended it). */
    sandboxDestroyedAt: integer("sandbox_destroyed_at", { mode: "number" }),
    /** The provider's effective TTL for this sandbox, in seconds. Null: none reported (a legacy row, Docker). */
    sandboxTtlSeconds: integer("sandbox_ttl_seconds", { mode: "number" }),
    /** The immutable identity of the image the sandbox started from (#873). Null: the provider could not read one. */
    sandboxImageIdentity: text("sandbox_image_identity"),
    /** The size class the sandbox was sized for (#743). Null: none known (a legacy row, a docker-class job). */
    sandboxClass: text("sandbox_class"),
    /** The realised size, for pricing (#743). Null: none known. */
    sandboxCpus: integer("sandbox_cpus", { mode: "number" }),
    sandboxMemoryMb: integer("sandbox_memory_mb", { mode: "number" }),
    sandboxDiskGb: integer("sandbox_disk_gb", { mode: "number" }),
    /** When the job's exec started, so the sandbox was ready (#743). Null: it never got that far. */
    sandboxReadyAt: integer("sandbox_ready_at", { mode: "number" }),
  },
  (t) => [
    foreignKey({
      columns: [t.jobId, t.orgId, t.projectId],
      foreignColumns: [jobs.id, jobs.orgId, jobs.projectId],
    }),
    unique("job_attempts_id_org_project_unique").on(t.id, t.orgId, t.projectId),
    unique("job_attempts_job_attempt_unique").on(t.jobId, t.attempt),
    check("job_attempts_state_check", inList("state", JOB_STATES)),
    index("job_attempts_state_idx").on(t.state, t.id),
    // Covers the sandbox-time sum so the range scan never visits the table (#891).
    index("job_attempts_sandbox_idx").on(
      t.orgId,
      t.sandboxCreatedAt,
      t.sandboxDestroyedAt,
      t.finishedAt,
      t.state,
      t.sandboxTtlSeconds,
      t.projectId,
    ),
  ],
);

/**
 * One row per finished attempt that had a sandbox (#743): what it ran on and what it cost. The
 * usage report sums these rows per org per day, and the berth stats read the same rows (grouped by
 * `provider`, the berth id, and `container_type`), so the two cannot disagree. `est_cost_micro_usd`
 * is an estimate from the embedded berth catalog's price, null for a provider with no price.
 *
 * There is deliberately no foreign key to `job_attempts`: usage feeds billing, so a row outlives its
 * attempt and its project (`remove_project --delete_history` and the unconfigured-project prune do
 * not delete it). `org_id` and `project_id` are plain columns, and every read is tenant-scoped on them.
 */
export const jobUsage = sqliteTable(
  "job_usage",
  {
    attemptId: text("attempt_id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    jobId: text("job_id").notNull(),
    /** The provider kind, which is its berth id. */
    provider: text("provider").notNull(),
    /** The berth container type the price came from; null when the provider has no priced type. */
    containerType: text("container_type"),
    /** The operator size class the sandbox ran as; null when none was recorded. */
    sizeClass: text("size_class"),
    cpus: integer("cpus", { mode: "number" }),
    memoryMb: integer("memory_mb", { mode: "number" }),
    diskGb: integer("disk_gb", { mode: "number" }),
    /** The provider region; null until a provider reports one. */
    region: text("region"),
    /** UTC day of the sandbox's create, `YYYY-MM-DD`. */
    day: text("day").notNull(),
    /** Create to exec start, ms; null when the exec never started. */
    createToReadyMs: integer("create_to_ready_ms", { mode: "number" }),
    /** Create to confirmed destroy (else the attempt's finish), ms. */
    wallMs: integer("wall_ms", { mode: "number" }).notNull(),
    estCostMicroUsd: integer("est_cost_micro_usd", { mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("job_usage_org_day_idx").on(t.orgId, t.day, t.provider),
    index("job_usage_provider_day_idx").on(t.provider, t.day),
  ],
);

/** Offset-addressed log bytes: `offset` is the byte position of the chunk in the attempt's log. */
export const logChunks = sqliteTable(
  "log_chunks",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    offset: integer("offset").notNull(),
    bytes: blob("bytes", { mode: "buffer" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.attemptId, t.offset] }),
    foreignKey({
      columns: [t.attemptId, t.orgId, t.projectId],
      foreignColumns: [jobAttempts.id, jobAttempts.orgId, jobAttempts.projectId],
    }),
  ],
);

// ---- agent access ----

/**
 * Bearer tokens for agents and scripts. Only the sha256 of the secret is stored; the secret is
 * shown once at creation. `project_id` null means the whole org.
 */
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    name: text("name").notNull(),
    role: text("role").notNull(),
    kind: text("kind").notNull().default("agent"),
    tokenHash: text("token_hash").notNull(),
    /** Who minted it (`kind:id`), for audit and the "never exceeds its creator" rule. */
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    lastUsedAt: integer("last_used_at", { mode: "number" }),
    expiresAt: integer("expires_at", { mode: "number" }),
    revokedAt: integer("revoked_at", { mode: "number" }),
    /** Optional agent budget (#739): runs the token may start per hour. Null means no budget. */
    maxRunsPerHour: integer("max_runs_per_hour"),
    /** Optional agent budget (#739): sandbox minutes, over the last 24 hours, of runs the token started. */
    maxSandboxMinutesPerDay: integer("max_sandbox_minutes_per_day"),
    /** Start of the token's current hour window and the runs charged in it; charged atomically. */
    runsWindowStart: integer("runs_window_start", { mode: "number" }),
    runsWindowCount: integer("runs_window_count").notNull().default(0),
  },
  (t) => [
    // NULL project_id is not checked by the composite FK (MATCH SIMPLE), as intended.
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("api_tokens_hash_unique").on(t.tokenHash),
    check("api_tokens_role_check", inList("role", AGENT_ROLES)),
    check("api_tokens_kind_check", inList("kind", TOKEN_KINDS)),
    index("api_tokens_org_idx").on(t.orgId),
  ],
);

/**
 * Instance-administrator tokens (#205). Not tenant-owned: no org_id, no role, no project. They
 * hold no org grant at all; the one thing they can call is an `instance` op. Minted only by the
 * host CLI (`turntable token create --instance`), stored as a hash, prefix `tti_`.
 */
export const instanceTokens = sqliteTable(
  "instance_tokens",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    lastUsedAt: integer("last_used_at", { mode: "number" }),
    expiresAt: integer("expires_at", { mode: "number" }),
    revokedAt: integer("revoked_at", { mode: "number" }),
  },
  (t) => [unique("instance_tokens_hash_unique").on(t.tokenHash)],
);

export const PROVIDER_STATES = ["active", "draining", "disabled"] as const;
export type ProviderState = (typeof PROVIDER_STATES)[number];

/**
 * Compute providers managed at runtime (#906). Instance rows have no org_id; an org's own rows and opt-outs carry it (#907). Like
 * `instance_tokens`. `default` is the row the environment or TOML provider becomes at boot; it is
 * `locked` and the boot rewrites it. `credential_ref` names a vault secret (never a value) in the
 * provider-only scope that job secret resolution cannot read. `config` holds non-secret fields
 * only. `available_to` is `all`, `none` or a JSON array of org slugs.
 */
export const sandboxProviders = sqliteTable(
  "sandbox_providers",
  {
    id: text("id").primaryKey(),
    /** Null for an instance row; an org's own row, or its opt-out of an instance row, names the org. */
    orgId: text("org_id").references(() => orgs.id),
    /** True on an org row that opts the org out of the instance row of the same name (#907). */
    optOut: integer("opt_out", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    authMethod: text("auth_method"),
    config: text("config").notNull().default("{}"),
    credentialRef: text("credential_ref"),
    classes: text("classes").notNull().default("{}"),
    limits: text("limits").notNull().default("{}"),
    availableTo: text("available_to").notNull().default("none"),
    state: text("state").notNull().default("active"),
    locked: integer("locked", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    // Names are unique among instance rows, and among one org's rows: two orgs may use one name.
    uniqueIndex("sandbox_providers_instance_name_unique")
      .on(t.name)
      .where(sql`org_id IS NULL`),
    uniqueIndex("sandbox_providers_org_name_unique")
      .on(t.orgId, t.name)
      .where(sql`org_id IS NOT NULL`),
    check("sandbox_providers_state_check", inList("state", PROVIDER_STATES)),
  ],
);

/** Append-only record of write and destructive operations, including denied attempts. */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    /** `token` or `member`. */
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    op: text("op").notNull(),
    effect: text("effect").notNull(),
    /** `ok` or `error:<code>`. */
    outcome: text("outcome").notNull(),
    /** Input as JSON, truncated; never output. */
    input: text("input").notNull(),
    createdAt: createdAt(),
    /**
     * The hash chain (see src/audit): position in the org's chain, the previous entry's hash and
     * this entry's own. Null on rows written before chaining existed; those are not covered.
     */
    seq: integer("seq"),
    prevHash: text("prev_hash"),
    hash: text("hash"),
  },
  (t) => [
    index("audit_log_org_created_idx").on(t.orgId, t.createdAt),
    // NULLs are distinct in SQLite unique indexes, so unchained legacy rows do not collide.
    unique("audit_log_org_seq_unique").on(t.orgId, t.seq),
  ],
);

/** An ed25519 signature over the head of an org's chain at `seq`. The key is not in this database. */
export const auditCheckpoints = sqliteTable(
  "audit_checkpoints",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    seq: integer("seq").notNull(),
    hash: text("hash").notNull(),
    signedAt: integer("signed_at", { mode: "number" }).notNull(),
    keyId: text("key_id").notNull(),
    signature: text("signature").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.seq] })],
);

/** How far each org's chain has been exported to each sink (at-least-once delivery). */
export const auditExportCursors = sqliteTable(
  "audit_export_cursors",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    sink: text("sink").notNull(),
    lastSeq: integer("last_seq").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.sink] })],
);

// ---- events, steps, cuts ----

/**
 * Append-only event feed. `id` is the monotonic cursor (integer autoincrement: it is the cursor,
 * so no ULID here); `public_id` is a ULID for external reference. Rows are written in the same
 * transaction as the state change they describe.
 */
export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    publicId: text("public_id").notNull(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    type: text("type").notNull(),
    /** Subject ids, plain text (no FK): the feed outlives retries and is never rewritten. */
    runId: text("run_id"),
    jobId: text("job_id"),
    attemptId: text("attempt_id"),
    /** JSON text. */
    payload: text("payload").notNull().default("{}"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("events_public_id_unique").on(t.publicId),
    index("events_org_idx").on(t.orgId, t.id),
    index("events_org_project_idx").on(t.orgId, t.projectId, t.id),
  ],
);

/** Steps of an attempt, as the runner reports them. `log_offset` is where the step's log starts. */
export const attemptSteps = sqliteTable(
  "attempt_steps",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    stepKey: text("step_key").notNull(),
    stage: text("stage").notNull(),
    stepIndex: integer("step_index").notNull(),
    name: text("name").notNull(),
    result: text("result"),
    startedAt: integer("started_at", { mode: "number" }),
    finishedAt: integer("finished_at", { mode: "number" }),
    logOffset: integer("log_offset").notNull().default(0),
    /** Times the runner ran the step again after a transient failure (#741); 0 when it did not. */
    retries: integer("retries").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.attemptId, t.stepKey, t.stage] }),
    foreignKey({
      columns: [t.attemptId, t.orgId, t.projectId],
      foreignColumns: [jobAttempts.id, jobAttempts.orgId, jobAttempts.projectId],
    }),
    check("attempt_steps_stage_check", inList("stage", STEP_STAGES)),
    check(
      "attempt_steps_result_check",
      sql.raw(`result IS NULL OR result IN (${STEP_RESULTS.map((v) => `'${v}'`).join(", ")})`),
    ),
  ],
);

/** Out-of-band marks where log bytes were omitted (head and tail caps), so the UI never guesses. */
export const logCuts = sqliteTable(
  "log_cuts",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    atOffset: integer("at_offset").notNull(),
    omittedBytes: integer("omitted_bytes").notNull(),
    reason: text("reason").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.attemptId, t.atOffset] }),
    foreignKey({
      columns: [t.attemptId, t.orgId, t.projectId],
      foreignColumns: [jobAttempts.id, jobAttempts.orgId, jobAttempts.projectId],
    }),
  ],
);

/**
 * System notices on an attempt's log: lines the control plane wants a reader to see next to the
 * log (the cache dropped entries, a hold reason), recorded apart from the log text like cuts, so
 * the job's output can never forge one. `at_offset` is the stored log length when it was added.
 */
export const logNotices = sqliteTable(
  "log_notices",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    atOffset: integer("at_offset").notNull(),
    /** Short machine-readable source, for example `cache`. */
    source: text("source").notNull(),
    text: text("text").notNull(),
    createdAt: integer("created_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    foreignKey({
      columns: [t.attemptId, t.orgId, t.projectId],
      foreignColumns: [jobAttempts.id, jobAttempts.orgId, jobAttempts.projectId],
    }),
    index("log_notices_attempt_idx").on(t.attemptId, t.atOffset),
  ],
);

// ---- poll ingest ----

/**
 * One row per (repo, workflow, event, sha) the poller turned into a run. The unique key is what
 * makes ingest idempotent, and its `created_at` is what the per-hour run cap counts.
 */
export const pollSeen = sqliteTable(
  "poll_seen",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    /** `owner/name`, lowercase. */
    repo: text("repo").notNull(),
    workflowPath: text("workflow_path").notNull(),
    event: text("event").notNull(),
    sha: text("sha").notNull(),
    runId: text("run_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.repo, t.workflowPath, t.event, t.sha] }),
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    index("poll_seen_repo_created_idx").on(t.projectId, t.repo, t.createdAt),
  ],
);

// ---- GitHub App, secrets, webhooks ----

/**
 * Built-in encrypted secrets (envelope encryption, see src/secrets). `ciphertext` is the whole
 * sealed record; the (org, name) pair is bound into its AAD, so a row cannot be moved to another
 * name or org. Values are never selected into any API response.
 */
export const secrets = sqliteTable(
  "secrets",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.name] })],
);

/**
 * Where a project's job may have a secret injected by the secrets proxy: one row per rule. The
 * host must satisfy the secret's destination patterns, at write time and again at registration.
 * Never derived from a workflow file.
 */
export const proxyRules = sqliteTable(
  "proxy_rules",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    /** The rule's own name, unique in the project. */
    name: text("name").notNull(),
    /** The vault secret's name. */
    secret: text("secret").notNull(),
    host: text("host").notNull(),
    port: integer("port", { mode: "number" }).notNull().default(443),
    /** JSON array of upper-case methods. */
    methods: text("methods").notNull(),
    pathPrefix: text("path_prefix").notNull(),
    /** `header` or `basic`. */
    injectType: text("inject_type").notNull(),
    injectHeader: text("inject_header"),
    injectFormat: text("inject_format"),
    injectUsername: text("inject_username"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("proxy_rules_name_unique").on(t.orgId, t.projectId, t.name),
    check("proxy_rules_inject_check", sql`${t.injectType} in ('header', 'basic')`),
  ],
);

/**
 * Hosts a secret-bearing job may open a plain tunnel to (checkout, package registries): exact
 * hosts or `*.suffix`. Nothing is injected there. No row, no passthrough.
 */
export const proxyPassthroughHosts = sqliteTable(
  "proxy_passthrough_hosts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    host: text("host").notNull(),
    /** JSON array of the ports a tunnel may go to. Default 443. */
    ports: text("ports").notNull().default("[443]"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("proxy_passthrough_hosts_unique").on(t.orgId, t.projectId, t.host),
  ],
);

/** The GitHub App this instance runs as. One per instance; its secrets live in `secrets`. */
export const githubApps = sqliteTable("github_apps", {
  /** The numeric GitHub App id, as text. */
  appId: text("app_id").primaryKey(),
  /** The org that owns the App and, with it, every installation of it. */
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  ownerLogin: text("owner_login").notNull(),
  htmlUrl: text("html_url").notNull(),
  clientId: text("client_id").notNull(),
  /** Set while the previous webhook secret is still accepted after a rotation. */
  previousSecretExpiresAt: integer("previous_secret_expires_at", { mode: "number" }),
  createdAt: createdAt(),
});

export const INSTALLATION_STATUSES = ["active", "suspended", "deleted"] as const;
export type InstallationStatus = (typeof INSTALLATION_STATUSES)[number];

/** Installations of the App, mapped to the org that owns it. Facts come from the API. */
export const githubInstallations = sqliteTable(
  "github_installations",
  {
    installationId: text("installation_id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    appId: text("app_id").notNull(),
    accountLogin: text("account_login").notNull(),
    accountId: text("account_id").notNull(),
    accountType: text("account_type").notNull(),
    /** The bound GitHub account's avatar (validated to GitHub's avatar origin), and when it was last read. */
    avatarUrl: text("avatar_url"),
    avatarSyncedAt: integer("avatar_synced_at", { mode: "number" }),
    repositorySelection: text("repository_selection").notNull(),
    /** JSON object of the permissions the installation has accepted, as GitHub reported them; null until read. */
    permissions: text("permissions"),
    status: text("status").notNull().default("active"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  () => [check("github_installations_status_check", inList("status", INSTALLATION_STATUSES))],
);

/**
 * Who installed the App, per installation, from a signature-verified `installation` webhook (#573).
 * No org column: it is recorded before any org claims the installation, and read only by the
 * ownership check, keyed by installation id. GitHub's numeric user id is what is compared.
 */
export const githubInstallationInstallers = sqliteTable("github_installation_installers", {
  installationId: text("installation_id").primaryKey(),
  installerGithubId: text("installer_github_id").notNull(),
  installerLogin: text("installer_login").notNull(),
  recordedAt: integer("recorded_at", { mode: "number" }).notNull(),
});

export const DELIVERY_STATUSES = ["received", "processed", "ignored", "failed"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/**
 * Every accepted webhook delivery, keyed by GitHub's delivery GUID: the dedupe key and the
 * audit trail. Written BEFORE the 202, tagged with the App's org.
 * `payload` is kept only for events a handler acts on, so an interrupted one can be retried.
 */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    /** The org that owns the App the delivery was addressed to. */
    orgId: text("org_id").references(() => orgs.id),
    forge: text("forge").notNull().default("github"),
    event: text("event").notNull(),
    action: text("action"),
    installationId: text("installation_id"),
    status: text("status").notNull().default("received"),
    error: text("error"),
    payload: text("payload"),
    receivedAt: integer("received_at", { mode: "number" }).notNull().default(nowMs),
    processedAt: integer("processed_at", { mode: "number" }),
  },
  (t) => [
    index("webhook_deliveries_received_idx").on(t.receivedAt),
    check("webhook_deliveries_status_check", inList("status", DELIVERY_STATUSES)),
  ],
);

/**
 * The tag-to-sha map per project: every resolution of an action ref is remembered, so a tag that
 * later points at a different commit (a moved tag) is detected. `pending_sha` is the commit a
 * moved tag now points at, held until an operator accepts it.
 */
export const actionPins = sqliteTable(
  "action_pins",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    /** `owner/repo`, lowercase. */
    repo: text("repo").notNull(),
    ref: text("ref").notNull(),
    sha: text("sha").notNull(),
    pendingSha: text("pending_sha"),
    firstSeen: integer("first_seen", { mode: "number" }).notNull().default(nowMs),
    lastSeen: integer("last_seen", { mode: "number" }).notNull().default(nowMs),
    acceptedAt: integer("accepted_at", { mode: "number" }),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.repo, t.ref] }),
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
  ],
);

/**
 * Verdicts about actions that took network calls to learn, kept so a restart or a parallel job
 * does not ask again. `resolve`: a tag or branch resolved to a sha (`ref` set, `sha` the result,
 * short life, since refs move). `reach`: a sha is, or is not, reachable from a branch or tag of
 * its own repo (`ref` empty, `sha` the key, `verdict` 1 or 0). Rows expire by age at read time.
 */
export const actionVerdicts = sqliteTable(
  "action_verdicts",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    kind: text("kind").notNull(),
    /** `owner/repo`, lowercase. */
    repo: text("repo").notNull(),
    ref: text("ref").notNull().default(""),
    sha: text("sha").notNull(),
    verdict: integer("verdict").notNull(),
    checkedAt: integer("checked_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.kind, t.repo, t.ref, t.sha] }),
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    index("action_verdicts_checked_idx").on(t.checkedAt),
  ],
);

// ---- secrets vault (#14) ----

/**
 * A scoped secret. The row holds policy (where, for whom, to which hosts) and never a value;
 * values live sealed in `vault_secret_versions`. `scope_key` is the normalised tuple
 * (project, environment, ref pattern) with `*` for unset, so uniqueness is enforced even though
 * the columns are nullable. System secrets (the audit key, the GitHub App) are in `secrets`,
 * a different table and key domain, and are unreachable from here.
 */
export const vaultSecrets = sqliteTable(
  "vault_secrets",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    name: text("name").notNull(),
    environment: text("environment"),
    refPattern: text("ref_pattern"),
    scopeKey: text("scope_key").notNull(),
    /** JSON array of trust classes allowed to use it. Never contains untrusted_pr. */
    trustClasses: text("trust_classes").notNull(),
    /** JSON array of host patterns a delivery may go to. Empty: deliverable nowhere. */
    destinations: text("destinations").notNull(),
    currentVersion: integer("current_version", { mode: "number" }).notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
    lastUsedAt: integer("last_used_at", { mode: "number" }),
  },
  (t) => [
    unique("vault_secrets_scope_unique").on(t.orgId, t.name, t.scopeKey),
    unique("vault_secrets_id_org_unique").on(t.id, t.orgId),
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    index("vault_secrets_org_name_idx").on(t.orgId, t.name),
  ],
);

/** One sealed value. The previous version stays usable until `valid_until` (rotation overlap). */
export const vaultSecretVersions = sqliteTable(
  "vault_secret_versions",
  {
    secretId: text("secret_id").notNull(),
    orgId: text("org_id").notNull(),
    version: integer("version", { mode: "number" }).notNull(),
    ciphertext: text("ciphertext").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    /** Null for the current version; for an older one, the end of its overlap window. */
    validUntil: integer("valid_until", { mode: "number" }),
  },
  (t) => [
    primaryKey({ columns: [t.secretId, t.version] }),
    foreignKey({
      columns: [t.secretId, t.orgId],
      foreignColumns: [vaultSecrets.id, vaultSecrets.orgId],
    }),
  ],
);

// ---- human approvals (#46) ----

export const APPROVER_KINDS = ["webauthn", "ed25519"] as const;
export type ApproverKind = (typeof APPROVER_KINDS)[number];

/**
 * An enrolled approval key. A person can hold several (a passkey, a security key, an offline
 * ed25519 key); distinctness for the two-person rule is by `person`. `public_key` is the SPKI DER
 * in base64 for every kind. Revoked keys stay for the audit trail and never verify again.
 */
export const approvers = sqliteTable(
  "approvers",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    /** The human this key belongs to; the unit the two-person rule counts. */
    person: text("person").notNull(),
    /** The person's forge login, so a run's author cannot approve it. Null when not given. */
    forgeLogin: text("forge_login"),
    /**
     * The numeric GitHub account id the key was enrolled for. Step-up for a web session needs it
     * to equal the session person's id; a row without one can never step up (re-enrol it).
     * `forgeLogin` is display text for step-up.
     */
    githubUserId: text("github_user_id"),
    kind: text("kind").notNull(),
    /** WebAuthn credential id, base64url. Null for ed25519. */
    credentialId: text("credential_id"),
    publicKey: text("public_key").notNull(),
    /** `ES256` or `EdDSA`. */
    alg: text("alg").notNull(),
    signCount: integer("sign_count", { mode: "number" }).notNull().default(0),
    /** AAGUID from registration (lower-case UUID); only meaningful when `attested`. */
    aaguid: text("aaguid"),
    /** Whether a pinned vendor attestation chain verified at enrolment (#152). */
    attested: integer("attested", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    revokedAt: integer("revoked_at", { mode: "number" }),
  },
  (t) => [
    unique("approvers_org_key_unique").on(t.orgId, t.publicKey),
    unique("approvers_id_org_unique").on(t.id, t.orgId),
    index("approvers_org_person_idx").on(t.orgId, t.person),
  ],
);

/** Per-environment approval policy. Without a row: production and release need 2, others 1. */
export const approvalPolicies = sqliteTable(
  "approval_policies",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    environment: text("environment").notNull(),
    required: integer("required", { mode: "number" }).notNull(),
    /** 1: the run's author may approve it. Off by default; for solo setups only. */
    allowAuthorApproval: integer("allow_author_approval", { mode: "number" }).notNull().default(0),
    updatedBy: text("updated_by").notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.environment] })],
);

/**
 * A server-issued, single-use challenge: the nonce inside a statement for the WebAuthn flow, and
 * the registration challenge. `id` is the nonce (random, base64url).
 */
export const approvalChallenges = sqliteTable(
  "approval_challenges",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    /** `approve`, `enrol` or `register`. */
    kind: text("kind").notNull(),
    /** The statement hash the challenge was issued for (sha256 hex); empty for `register`. */
    statementHash: text("statement_hash").notNull(),
    /** The principal that asked for it (`kind:id`), so the open-challenge cap is per caller. */
    principal: text("principal"),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    usedAt: integer("used_at", { mode: "number" }),
  },
  (t) => [index("approval_challenges_org_idx").on(t.orgId, t.expiresAt)],
);

/** A request to enrol a key, waiting for the existing approvers' quorum. */
export const approverEnrolments = sqliteTable(
  "approver_enrolments",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    person: text("person").notNull(),
    forgeLogin: text("forge_login"),
    /** The numeric GitHub account id, carried to the approver row at activation. */
    githubUserId: text("github_user_id"),
    kind: text("kind").notNull(),
    credentialId: text("credential_id"),
    publicKey: text("public_key").notNull(),
    alg: text("alg").notNull(),
    signCount: integer("sign_count", { mode: "number" }).notNull().default(0),
    aaguid: text("aaguid"),
    attested: integer("attested", { mode: "boolean" }).notNull().default(false),
    requestedBy: text("requested_by").notNull(),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    /** Set when the quorum signed and the key became an approver. */
    activatedAt: integer("activated_at", { mode: "number" }),
  },
  (t) => [index("approver_enrolments_org_idx").on(t.orgId, t.createdAt)],
);

/** Which keys an org's approvers may use (#152). One row per org; no row means `any`. */
export const approvalKeyPolicies = sqliteTable("approval_key_policies", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => orgs.id),
  /** `any` or `hardware`. */
  policy: text("policy").notNull(),
  /** JSON array of preset names (for example `yubikey`). */
  /** Bumped on every change: a signed statement names the generation it was issued against. */
  generation: integer("generation", { mode: "number" }).notNull().default(0),
  presets: text("presets").notNull().default("[]"),
  /** JSON array of custom AAGUIDs (lower-case UUIDs). */
  aaguids: text("aaguids").notNull().default("[]"),
  updatedBy: text("updated_by").notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

/**
 * A verified, signed statement: an environment approval or an enrolment approval. The statement
 * and the signature are kept so the release lane can verify them again against its own keys.
 */
export const approvalRecords = sqliteTable(
  "approval_records",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    /** `environment`, `enrol`, `policy` or `run` (an untrusted-run approval, #324). */
    kind: text("kind").notNull(),
    runId: text("run_id"),
    environment: text("environment"),
    /** The enrolment id; for a `policy` record, the digest of the proposal its signers share. */
    enrolmentId: text("enrolment_id"),
    /** sha256 hex of the canonical statement. Unique per org: a statement is accepted once. */
    statementHash: text("statement_hash").notNull(),
    /** Canonical JSON. */
    statement: text("statement").notNull(),
    method: text("method").notNull(),
    approverId: text("approver_id").notNull(),
    person: text("person").notNull(),
    /** JSON: what the approver's key produced (kind-specific). */
    signature: text("signature").notNull(),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    /**
     * When the signing service spent this approval (a `turntable.approve_release.v2` record is
     * spent by the one signature it authorises); null while unspent. Set once, never cleared.
     */
    spentAt: integer("spent_at", { mode: "number" }),
  },
  (t) => [
    unique("approval_records_hash_unique").on(t.orgId, t.statementHash),
    index("approval_records_run_idx").on(t.orgId, t.runId, t.environment),
    index("approval_records_enrol_idx").on(t.orgId, t.enrolmentId),
  ],
);

/**
 * Secret names an incident freeze flagged as needing rotation. One open row per (org, name);
 * `cleared_at` is set when someone rotates it. Kept apart from the secret stores so a freeze
 * never touches a value, and so every store (the built-in one, the vault) can be flagged the
 * same way. Names only.
 */
export const incidentRotationFlags = sqliteTable(
  "incident_rotation_flags",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    /** The project whose freeze raised it; null for an org-wide freeze. */
    projectId: text("project_id"),
    name: text("name").notNull(),
    /**
     * Which store the name came from: `builtin` (the GitHub App's key and webhook secret) or
     * `vault`. A flag is cleared only by an update in the store that raised it.
     */
    source: text("source").notNull().default("builtin"),
    reason: text("reason").notNull(),
    flaggedBy: text("flagged_by").notNull(),
    flaggedAt: integer("flagged_at", { mode: "number" }).notNull(),
    clearedAt: integer("cleared_at", { mode: "number" }),
  },
  (t) => [index("incident_rotation_flags_org_idx").on(t.orgId, t.name)],
);

/**
 * Artifacts recorded for a run, by name and sha256. Insert-only: a row is never updated or
 * deleted, and a name is recorded once per run, so what was recorded is what gets signed. The
 * signing service signs digests from here and from nowhere else.
 */
export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    name: text("name").notNull(),
    /** Lower-case hex. */
    sha256: text("sha256").notNull(),
    size: integer("size", { mode: "number" }).notNull(),
    /**
     * Provenance (#39), set by the control plane when the row is recorded and never by the
     * caller: the trust class of the producing run (from its stored trust decision; an unknown
     * run is `untrusted_pr`, the fail-closed reading) and the commit it ran at.
     */
    klass: text("klass").notNull().default("untrusted_pr"),
    runSha: text("run_sha"),
    /** `reported` when the caller supplied the digest, `computed` when the control plane hashed the bytes. */
    digestSource: text("digest_source").notNull().default("reported"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    // The run and the attempt must be in this org and project: no row can point across tenants.
    foreignKey({
      columns: [t.runId, t.orgId, t.projectId],
      foreignColumns: [runs.id, runs.orgId, runs.projectId],
    }),
    foreignKey({
      columns: [t.attemptId, t.orgId, t.projectId],
      foreignColumns: [jobAttempts.id, jobAttempts.orgId, jobAttempts.projectId],
    }),
    unique("artifacts_run_name_unique").on(t.orgId, t.projectId, t.runId, t.name),
    check("artifacts_sha256_check", sql`length(${t.sha256}) = 64`),
    index("artifacts_sha256_idx").on(t.orgId, t.sha256),
  ],
);

// ---- release lane (#45) ----

export const RELEASE_STATUSES = ["pending", "claimed", "signed", "refused", "error"] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

/**
 * Requests for the release lane. The main process writes `pending` rows; only the release lane
 * claims them and writes the outcome. A row is a REQUEST, never evidence: the lane re-fetches the
 * tag and sha from the forge and re-reads the artifact bytes before it acts, and trusts nothing
 * here for what to sign (not the sha, not the ref, not a digest).
 */
export const releaseRequests = sqliteTable(
  "release_requests",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    /** The tag being released, for example `v1.2.3`. */
    tag: text("tag").notNull(),
    /** JSON array of artifact names. */
    artifacts: text("artifacts").notNull(),
    /**
     * JSON array of `{ key, file, signature_b64 }`: co-signatures the requester carries for the lane to
     * verify (#544). Untrusted input; the lane checks each against its own configured public keys.
     */
    cosignatures: text("cosignatures"),
    /**
     * A dry run: the lane verifies everything a real request does and returns the publish plan,
     * and signs and publishes nothing. No approval is read or spent.
     */
    dryRun: integer("dry_run", { mode: "boolean" }).notNull().default(false),
    status: text("status").notNull().default("pending"),
    /** Why it was refused or errored: a short code. */
    reason: text("reason"),
    detail: text("detail"),
    requestedBy: text("requested_by").notNull(),
    claimedBy: text("claimed_by"),
    claimedAt: integer("claimed_at", { mode: "number" }),
    finishedAt: integer("finished_at", { mode: "number" }),
    /** JSON the lane wrote: the key id and the signed envelope, on success. */
    result: text("result"),
    /** JSON of what the lane saw at the forge and in the artifact bytes, for audit. */
    facts: text("facts"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    check("release_requests_status_check", inList("status", RELEASE_STATUSES)),
    index("release_requests_status_idx").on(t.status, t.createdAt),
  ],
);

// ---- hosted installation claims (#86) ----

/**
 * One pending claim of a GitHub App installation by an org. Started by a signed-in principal of
 * the org; the `state` GitHub sends back to the setup URL is an HMAC over (org, principal, nonce,
 * expiry), and the nonce here makes it single use.
 */
export const installationClaims = sqliteTable(
  "installation_claims",
  {
    nonce: text("nonce").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    /** `kind:id` of whoever started it. */
    startedBy: text("started_by").notNull(),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    /** Set when the claim was consumed, and the installation it bound. */
    usedAt: integer("used_at", { mode: "number" }),
    installationId: text("installation_id"),
    /** If the starter named the GitHub login that will claim, only that user may. */
    expectedLogin: text("expected_login"),
    /** The GitHub user who completed the claim (id and login at the time). */
    githubUserId: text("github_user_id"),
    githubLogin: text("github_login"),
  },
  (t) => [index("installation_claims_org_idx").on(t.orgId, t.createdAt)],
);

// ---- onboarding (A3) ----

/**
 * One row per onboarding of an org through the web wizard or an agent: the installation it bound,
 * the first run it started and the agent token it minted, each filled in as the steps happen. Not
 * unique per org: an org may onboard again. Written by `run_default_branch` (`first_run_id`) and
 * by the lanes that bind the installation and mint the token.
 */
export const onboardings = sqliteTable(
  "onboardings",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    installationId: text("installation_id"),
    firstRunId: text("first_run_id"),
    agentTokenId: text("agent_token_id"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [index("onboardings_org_idx").on(t.orgId, t.createdAt)],
);

// ---- cache service (#38) ----

/**
 * One entry of the control-plane cache. The namespace is assigned by the server from the job
 * (org, project, trust class, ref scope); a client names only a key and version inside it. Blobs
 * live in the cache store under the entry id.
 */
export const cacheEntries = sqliteTable(
  "cache_entries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id").notNull(),
    /** The trust class of the job that wrote it: `protected`, `release`, `trusted_pr`, `untrusted_pr`. */
    klass: text("klass").notNull(),
    /** `-` for protected and release; `pr:<number>` (or the ref) for pull request classes. */
    refScope: text("ref_scope").notNull(),
    /** Lower-cased: cache keys are case insensitive. */
    key: text("key").notNull(),
    version: text("version").notNull(),
    size: integer("size", { mode: "number" }).notNull().default(0),
    /** 1 once the upload committed and its archive passed validation. Only these restore. */
    complete: integer("complete").notNull().default(0),
    createdAt: integer("created_at", { mode: "number" }).notNull(),
    usedAt: integer("used_at", { mode: "number" }).notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    index("cache_entries_ns_idx").on(t.orgId, t.projectId, t.klass, t.refScope, t.key),
    index("cache_entries_used_idx").on(t.orgId, t.klass, t.usedAt),
  ],
);

// ---- per-org quotas (#52) ----

/**
 * Limits one org lives under. Null in a column means no limit of that kind. `max_concurrent`,
 * when set, lowers the instance's per-org cap for this org (never raises it).
 */
export const orgQuotas = sqliteTable("org_quotas", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => orgs.id),
  maxConcurrent: integer("max_concurrent", { mode: "number" }),
  maxRunsPerHour: integer("max_runs_per_hour", { mode: "number" }),
  maxSandboxMinutesPerDay: integer("max_sandbox_minutes_per_day", { mode: "number" }),
  maxLogBytes: integer("max_log_bytes", { mode: "number" }),
  /** Artifact bytes recorded plus control-plane cache bytes. */
  maxStoredBytes: integer("max_stored_bytes", { mode: "number" }),
  updatedBy: text("updated_by").notNull(),
  updatedAt: integer("updated_at", { mode: "number" }).notNull(),
});

/**
 * Which 80% and 100% notices an org already got, so each fires once per window (an hour, a day,
 * or `total` for byte gauges, which re-arm when usage drops back under 80%).
 */
export const quotaNotices = sqliteTable(
  "quota_notices",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    metric: text("metric").notNull(),
    /** `warning` (80%) or `reached` (100%). */
    level: text("level").notNull(),
    window: text("window").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.metric, t.level, t.window] })],
);

// ---- notifications (#611) ----

export const NOTIFICATION_KINDS = [
  "run_failed",
  "infra_errors",
  "work_held",
  "approval_waiting",
  "checkout_auth_failed",
  "dogfood_red",
  "deploy_failed",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/**
 * One row per person per notification. Ids and an escaped, truncated title only: no free text
 * from the forge reaches a template. `dedupe_key` makes a rule fire once (a run id, or a
 * project and a 30 minute window for coalesced infra errors); `count` is the coalesced total.
 */
export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    runId: text("run_id"),
    count: integer("count", { mode: "number" }).notNull().default(1),
    /** Escaped and truncated forge text (or empty). Never rendered as markup. */
    title: text("title").notNull().default(""),
    createdAt: createdAt(),
    readAt: integer("read_at", { mode: "number" }),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    check("notifications_kind_check", inList("kind", NOTIFICATION_KINDS)),
    unique("notifications_dedupe_unique").on(t.userId, t.kind, t.dedupeKey),
    index("notifications_user_idx").on(t.userId, t.id),
  ],
);

/**
 * A person's choice per kind. `org_id` and `project_id` are empty strings for "every org" and
 * "every project"; the most specific row wins. Absent rows fall back to the defaults.
 */
export const notificationPrefs = sqliteTable(
  "notification_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    orgId: text("org_id").notNull().default(""),
    projectId: text("project_id").notNull().default(""),
    kind: text("kind").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.orgId, t.projectId, t.kind] }),
    check("notification_prefs_kind_check", inList("kind", NOTIFICATION_KINDS)),
  ],
);

/** How far the rule engine has read the event feed. One row per engine. */
export const notificationCursors = sqliteTable("notification_cursors", {
  name: text("name").primaryKey(),
  lastEventId: integer("last_event_id", { mode: "number" }).notNull().default(0),
});

// ---- outbound webhooks (#25) ----

export const WEBHOOK_STATES = ["active", "disabled"] as const;
export type WebhookState = (typeof WEBHOOK_STATES)[number];

export const WEBHOOK_FORMATS = ["json", "slack"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

export const WEBHOOK_DELIVERY_STATES = ["pending", "delivered", "abandoned"] as const;
export type OutboundDeliveryState = (typeof WEBHOOK_DELIVERY_STATES)[number];

/**
 * Where an org's events are sent. `cursor` is the last event id fanned out into `webhook_deliveries`
 * for this endpoint: it moves in the same transaction that inserts the rows, so a restart neither
 * loses nor repeats an event. A new endpoint starts at the tip of the feed.
 */
export const outboundEndpoints = sqliteTable(
  "outbound_webhook_endpoints",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    /** Narrows the endpoint to one project's events (and no org-level ones). */
    projectId: text("project_id"),
    url: text("url").notNull(),
    description: text("description").notNull().default(""),
    /** JSON array of event types, or null for all. */
    eventTypes: text("event_types"),
    /**
     * The body shape: the signed event JSON, or a Slack message of fixed text (#611). No CHECK on
     * sqlite (adding the column is a plain ALTER, not a table rebuild); the op schema and the repo
     * validate it, and the pg mirror adds the CHECK (see gen-pg-schema.ts).
     */
    format: text("format").notNull().default("json"),
    state: text("state").notNull().default("active"),
    /** Why it was disabled (`manual` or `auto: <n> consecutive failures`). */
    disabledReason: text("disabled_reason"),
    consecutiveFailures: integer("consecutive_failures", { mode: "number" }).notNull().default(0),
    cursor: integer("cursor", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    check("outbound_webhook_endpoints_state_check", inList("state", WEBHOOK_STATES)),
    index("outbound_webhook_endpoints_org_idx").on(t.orgId, t.state),
  ],
);

/**
 * The org's signing secret, one row per version, sealed in the `webhook` key domain under the
 * org's own key. The newest signs; a retired one keeps signing until `expires_at` (the rotation
 * overlap), so a receiver can switch without a missed delivery.
 */
export const outboundSecrets = sqliteTable(
  "outbound_webhook_secrets",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    version: integer("version", { mode: "number" }).notNull(),
    sealed: text("sealed").notNull(),
    createdAt: createdAt(),
    /** Set when a newer version replaced this one: it stops signing at this time. */
    expiresAt: integer("expires_at", { mode: "number" }),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.version] })],
);

/** One row per (endpoint, event): the outbox and the delivery log. */
export const outboundDeliveries = sqliteTable(
  "outbound_webhook_deliveries",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    endpointId: text("endpoint_id")
      .notNull()
      .references(() => outboundEndpoints.id),
    /** `events.id`, plain integer (the feed is never rewritten). */
    eventId: integer("event_id", { mode: "number" }).notNull(),
    state: text("state").notNull().default("pending"),
    attempts: integer("attempts", { mode: "number" }).notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "number" }).notNull(),
    /** A worker holds the row until then; another may take it after. */
    leaseUntil: integer("lease_until", { mode: "number" }),
    lastStatus: integer("last_status", { mode: "number" }),
    lastError: text("last_error"),
    /** The start of the receiver's answer, capped, for debugging. Untrusted text. */
    lastResponse: text("last_response"),
    createdAt: createdAt(),
    deliveredAt: integer("delivered_at", { mode: "number" }),
  },
  (t) => [
    unique("outbound_webhook_deliveries_endpoint_event_unique").on(t.endpointId, t.eventId),
    check("outbound_webhook_deliveries_state_check", inList("state", WEBHOOK_DELIVERY_STATES)),
    index("outbound_webhook_deliveries_due_idx").on(t.state, t.nextAttemptAt),
    index("outbound_webhook_deliveries_endpoint_idx").on(t.orgId, t.endpointId, t.createdAt),
  ],
);

// ---- settings registry (#321) ----

export const SETTING_SCOPES = ["instance", "org", "project"] as const;
export type SettingScope = (typeof SETTING_SCOPES)[number];

/**
 * The database layer of the settings registry: a value set through the ops or the UI. The layers
 * above it (environment, `turntable.toml`) are never stored here. `scope_id` is the org or project
 * id, and empty for the instance. `value` is JSON, validated against the registry on every read.
 * Secrets are never settings, so nothing here is sealed.
 */
export const settings = sqliteTable(
  "settings",
  {
    scopeKind: text("scope_kind").notNull(),
    scopeId: text("scope_id").notNull().default(""),
    /** The owning org. Null only for instance scope; an org row's `scope_id` is this org. */
    orgId: text("org_id").references(() => orgs.id),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeKind, t.scopeId, t.key] }),
    check("settings_scope_kind_check", inList("scope_kind", SETTING_SCOPES)),
    // Instance scope iff no org; an org row is about its own org. That a project row's org is the
    // project's org needs the projects table: putStoredSetting checks it at write time.
    check(
      "settings_org_id_check",
      sql`(${t.scopeKind} = 'instance' AND ${t.orgId} IS NULL) OR (${t.scopeKind} = 'org' AND ${t.orgId} IS NOT NULL AND ${t.scopeId} = ${t.orgId}) OR (${t.scopeKind} = 'project' AND ${t.orgId} IS NOT NULL)`,
    ),
  ],
);

// ---- web sign-in (#430) ----

/**
 * A GitHub account linked to a Turntable user. The identity is the numeric GitHub user id, never
 * the login (logins are renamed and recycled); the login is kept only to show and to match invites.
 * Global, like `users`: a person can belong to several orgs.
 */
export const githubIdentities = sqliteTable(
  "github_identities",
  {
    githubUserId: text("github_user_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    login: text("login").notNull(),
    /** The user's GitHub avatar (validated to GitHub's avatar origin), and when it was last read. */
    avatarUrl: text("avatar_url"),
    avatarSyncedAt: integer("avatar_synced_at", { mode: "number" }),
    createdAt: createdAt(),
    lastSignInAt: integer("last_sign_in_at", { mode: "number" }),
  },
  (t) => [unique("github_identities_user_unique").on(t.userId)],
);

/** A sign-in attempt in flight: the single-use nonce behind the OAuth `state`. */
export const loginStates = sqliteTable("login_states", {
  nonce: text("nonce").primaryKey(),
  createdAt: createdAt(),
  expiresAt: integer("expires_at", { mode: "number" }).notNull(),
  usedAt: integer("used_at", { mode: "number" }),
});

/**
 * A web session. `id` is the SHA-256 of the opaque session id held in the browser's cookie, so a
 * database read never yields a usable cookie. Idle expiry is `last_seen_at` plus a setting;
 * `expires_at` is the absolute limit. Sign-out sets `revoked_at`.
 */
export const webSessions = sqliteTable(
  "web_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    lastSeenAt: integer("last_seen_at", { mode: "number" }).notNull(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "number" }),
  },
  (t) => [index("web_sessions_user_idx").on(t.userId)],
);

/**
 * A pending grant of org membership to a GitHub login. The invitee's first sign-in binds their
 * numeric id and consumes it. Membership never comes from GitHub org membership or repo access.
 */
export const memberInvites = sqliteTable(
  "member_invites",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    /** Lowercase, for display: GitHub logins are case-insensitive and get renamed and recycled. */
    githubLogin: text("github_login").notNull(),
    /** The numeric id the login resolved to WHEN the invite was made. Sign-in matches on this. */
    githubUserId: text("github_user_id").notNull(),
    role: text("role").notNull(),
    /** `kind:id` of whoever created it (a member, a person token, or the instance administrator). */
    createdBy: text("created_by").notNull(),
    reason: text("reason"),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    usedAt: integer("used_at", { mode: "number" }),
    usedByUserId: text("used_by_user_id"),
    revokedAt: integer("revoked_at", { mode: "number" }),
  },
  (t) => [
    index("member_invites_user_idx").on(t.githubUserId),
    index("member_invites_org_idx").on(t.orgId, t.githubLogin),
    check("member_invites_role_check", inList("role", MEMBER_ROLES)),
  ],
);

// ---- MCP OAuth (#795) ----

/**
 * A client registered through Dynamic Client Registration (RFC 7591). Public clients only (no
 * secret): PKCE is what binds a code to its client. Not tenant-owned: it exists before anyone
 * consents, and a grant names the org.
 */
export const oauthClients = sqliteTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** JSON array of the exact redirect URIs the client registered. */
  redirectUris: text("redirect_uris").notNull(),
  createdAt: createdAt(),
});

/** A single-use authorization code. Only its SHA-256 is stored. Short-lived. */
export const oauthCodes = sqliteTable(
  "oauth_codes",
  {
    /** sha256 hex of the code. */
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    usedAt: integer("used_at", { mode: "number" }),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    check("oauth_codes_role_check", inList("role", AGENT_ROLES)),
  ],
);

/**
 * A consent: one client, one user, one org (and maybe one project), at one role. It owns the
 * current access token (an `api_tokens` row) and the current refresh token's hash. A refresh
 * rotates both; a used refresh token shown again revokes the grant (replay).
 */
export const oauthGrants = sqliteTable(
  "oauth_grants",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").notNull(),
    /** The authorization code this grant came from: replaying the code revokes the grant. */
    codeId: text("code_id").notNull(),
    /** The live access token's `api_tokens.id`. Every token it ever issued is in `oauth_grant_tokens`. */
    tokenId: text("token_id").notNull(),
    /** sha256 hex of the current refresh token. Spent ones live in `oauth_spent_refresh`. */
    refreshHash: text("refresh_hash").notNull(),
    createdAt: createdAt(),
    /** The absolute end of the grant: a refresh never extends it. */
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "number" }),
  },
  (t) => [
    unique("oauth_grants_refresh_unique").on(t.refreshHash),
    unique("oauth_grants_code_unique").on(t.codeId),
    index("oauth_grants_org_idx").on(t.orgId),
    check("oauth_grants_role_check", inList("role", AGENT_ROLES)),
  ],
);

/** Every access token a grant has issued, so revoking any of them (even a stale one) ends the grant. */
export const oauthGrantTokens = sqliteTable(
  "oauth_grant_tokens",
  {
    tokenId: text("token_id").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrants.id),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
  },
  (t) => [index("oauth_grant_tokens_grant_idx").on(t.grantId)],
);

/** Every refresh token a grant has spent. Presenting one again is a replay: the grant is revoked. */
export const oauthSpentRefresh = sqliteTable(
  "oauth_spent_refresh",
  {
    hash: text("hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrants.id),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
  },
  (t) => [index("oauth_spent_refresh_grant_idx").on(t.grantId)],
);

// ---- job result cache (#870) ----

/**
 * A job result another job with the same inputs could reuse. Only successes are stored, one row
 * per (project, key, trust class): a newer result of the same class replaces the older. It holds
 * references, no blobs: an artifact that expired makes the entry a miss. `inputs` is the key's
 * input document for debugging, with `vars.*` and needs-output values stored as hashes.
 */
export const jobResults = sqliteTable(
  "job_results",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id").notNull(),
    /** sha256 hex of the canonical key inputs. */
    key: text("key").notNull(),
    keyVersion: integer("key_version").notNull(),
    /** The trust class of the producing job: `untrusted_pr`, `trusted_pr`, `protected` or `release`. */
    klass: text("klass").notNull(),
    /** The producing run's event (`merge_group`, `push` ...): the uplift rule reads it. */
    event: text("event").notNull(),
    /** The commit tree sha the job ran on. */
    tree: text("tree").notNull(),
    conclusion: text("conclusion").notNull().default("success"),
    /** The job's outputs as a JSON object text. */
    outputs: text("outputs").notNull().default("{}"),
    /** Ids of the artifacts it uploaded, as a JSON array text. */
    artifactIds: text("artifact_ids").notNull().default("[]"),
    sourceRunId: text("source_run_id").notNull(),
    sourceJobId: text("source_job_id").notNull(),
    sourceAttempt: integer("source_attempt").notNull(),
    /** How long the job ran, in ms: what a reuse saves. */
    durationMs: integer("duration_ms", { mode: "number" }).notNull().default(0),
    inputs: text("inputs").notNull().default("{}"),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "number" }).notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("job_results_key_class_unique").on(t.projectId, t.key, t.klass),
    index("job_results_expires_idx").on(t.expiresAt),
    check("job_results_conclusion_check", inList("conclusion", ["success"] as const)),
  ],
);

/**
 * What the result cache would have done for one job, recorded in shadow mode (nothing is reused):
 * one row per job, replaced by a later attempt. `conclusion` is the job's real result, written
 * when it finishes, so a would-hit whose real conclusion was not success is a false hit.
 */
export const jobResultShadow = sqliteTable(
  "job_result_shadow",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    jobId: text("job_id").notNull(),
    /** Null when no key could be computed (see `reason`). */
    key: text("key"),
    /** The consumer's trust class. */
    klass: text("klass").notNull(),
    eligible: integer("eligible").notNull(),
    /** Why it was not eligible, or why an eligible lookup missed; null for a would-hit. */
    reason: text("reason"),
    wouldHit: integer("would_hit").notNull().default(0),
    /** The entry a would-hit matched. */
    sourceResultId: text("source_result_id"),
    sourceRunId: text("source_run_id"),
    sourceJobId: text("source_job_id"),
    /** True when the match came through the merge_group_to_push uplift. */
    uplift: integer("uplift").notNull().default(0),
    /** How strongly the key pins the sandbox image: `digest` (registered) or `name` (snapshot name only); null when none. */
    imageIdentity: text("image_identity"),
    /** The job's real conclusion (`success`, `failure`, `infra_error`, `cancelled`), once known. */
    conclusion: text("conclusion"),
    durationMs: integer("duration_ms", { mode: "number" }),
    createdAt: createdAt(),
    finishedAt: integer("finished_at", { mode: "number" }),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("job_result_shadow_job_unique").on(t.jobId),
    index("job_result_shadow_window_idx").on(t.projectId, t.createdAt),
  ],
);

// ---- approval gates (#816) ----

/** What a job bound to a gate does while its sha is not approved. */
export const GATE_ON_UNAPPROVED = ["wait", "fail"] as const;
export type GateOnUnapproved = (typeof GATE_ON_UNAPPROVED)[number];

/**
 * A named approval gate of a project. A job whose `environment:` names the gate is held until a
 * person has approved the run's exact sha (`gate_approvals`), or fails when `on_unapproved` is
 * `fail`. `min_role` is the lowest org role that may approve or revoke.
 */
export const approvalGates = sqliteTable(
  "approval_gates",
  {
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull(),
    onUnapproved: text("on_unapproved").notNull().default("wait"),
    minRole: text("min_role").notNull().default("admin"),
    updatedBy: text("updated_by").notNull(),
    updatedAt: integer("updated_at", { mode: "number" }).notNull().default(nowMs),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.projectId, t.name] }),
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    check("approval_gates_on_unapproved_check", inList("on_unapproved", GATE_ON_UNAPPROVED)),
  ],
);

/** One person's approval of a (gate, sha). Revoked rows are kept for the record. */
export const gateApprovals = sqliteTable(
  "gate_approvals",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    gate: text("gate").notNull(),
    /** The full lowercase commit sha the approval binds. */
    sha: text("sha").notNull(),
    approvedBy: text("approved_by").notNull(),
    createdAt: createdAt(),
    revokedAt: integer("revoked_at", { mode: "number" }),
    revokedBy: text("revoked_by"),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    index("gate_approvals_lookup_idx").on(t.orgId, t.projectId, t.gate, t.sha),
  ],
);

// ---- feedback (#732) ----

export const FEEDBACK_KINDS = ["bug", "friction", "idea", "praise", "other"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_STATUSES = ["new", "triaged", "dismissed"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/**
 * A note from an agent or person about Turntable itself. `text` is untrusted caller input, stored
 * and shown as data. `run_id` and `job_id` are plain references the op checked against the org at
 * write time; they carry no foreign key so a later prune of the run keeps the note.
 */
export const feedback = sqliteTable(
  "feedback",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id),
    projectId: text("project_id"),
    /** Who sent it: the token's principal kind and id. */
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    runId: text("run_id"),
    jobId: text("job_id"),
    status: text("status").notNull().default("new"),
    /** The administrator's note on triage. */
    triageNote: text("triage_note"),
    triagedBy: text("triaged_by"),
    triagedAt: integer("triaged_at", { mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [
    check("feedback_kind_check", inList("kind", FEEDBACK_KINDS)),
    check("feedback_status_check", inList("status", FEEDBACK_STATUSES)),
    index("feedback_status_idx").on(t.status, t.createdAt),
    index("feedback_org_idx").on(t.orgId, t.createdAt),
  ],
);

// ---- test timings and shard plans (#1039) ----

/**
 * One file's duration from one upload (`batch_id`), parsed from a job's JUnit XML. Keyed by
 * project, workflow, job and test file. The file path is the test's own (untrusted text, bounded
 * and stored as data); no test or case names are kept. Retention is a count of the newest batches
 * per (project, workflow, job), enforced on every upload.
 */
export const testTimings = sqliteTable(
  "test_timings",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    workflow: text("workflow").notNull(),
    job: text("job").notNull(),
    file: text("file").notNull(),
    batchId: text("batch_id").notNull(),
    durationMs: integer("duration_ms", { mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("test_timings_batch_file_unique").on(t.orgId, t.projectId, t.batchId, t.file),
    index("test_timings_lookup_idx").on(t.orgId, t.projectId, t.workflow, t.job, t.createdAt),
  ],
);

/**
 * The split handed out for (sha, total) of a job, kept so a rerun of the same commit gets the same
 * split even after newer timings arrive. `files_hash` is the digest of the sorted file list the
 * plan was made for; a different list replaces the plan. `assignment` is JSON: one array of files
 * per shard.
 */
export const testShardPlans = sqliteTable(
  "test_shard_plans",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    workflow: text("workflow").notNull(),
    job: text("job").notNull(),
    sha: text("sha").notNull(),
    total: integer("total", { mode: "number" }).notNull(),
    filesHash: text("files_hash").notNull(),
    assignment: text("assignment").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.orgId], foreignColumns: [projects.id, projects.orgId] }),
    unique("test_shard_plans_key_unique").on(
      t.orgId,
      t.projectId,
      t.workflow,
      t.job,
      t.sha,
      t.total,
    ),
    index("test_shard_plans_age_idx").on(t.orgId, t.projectId, t.createdAt),
  ],
);
