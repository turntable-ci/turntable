// The one typed list of the environment variables `turntable` reads, and the `serve` flag each
// stands for. docs/configuration.mdx's reference table is generated from it
// (scripts/config-reference.ts), and a test fails when the source reads a TURNTABLE_* variable
// that is not listed here, so the reference cannot drift from the code.

export type ConfigArea =
  | "Server"
  | "Worker and provider"
  | "Secrets and keys"
  | "GitHub"
  | "Secrets proxy"
  | "Job cache"
  | "Release lane"
  | "Audit"
  | "OIDC"
  | "Approvals"
  | "Channel and MCP clients"
  | "Process and privileges"
  | "Build";

export type ConfigVar = {
  name: string;
  area: ConfigArea;
  /** The `serve` flag this variable sets the default of; a flag, when given, wins. */
  flag?: string;
  /** What it is when unset. */
  default?: string;
  description: string;
  /** A credential: its value is never logged, shown or returned, and is redacted if it appears. */
  secret?: true;
};

export const AREA_ORDER: readonly ConfigArea[] = [
  "Server",
  "Worker and provider",
  "Secrets and keys",
  "GitHub",
  "Secrets proxy",
  "Job cache",
  "Release lane",
  "Audit",
  "OIDC",
  "Approvals",
  "Channel and MCP clients",
  "Process and privileges",
  "Build",
];

export const CONFIG_VARS: readonly ConfigVar[] = [
  // ---- Server ----
  {
    name: "PORT",
    area: "Server",
    flag: "--port",
    default: "8080",
    description: "TCP port. Platforms such as Railway set it.",
  },
  {
    name: "TURNTABLE_HOST",
    area: "Server",
    flag: "--host",
    default: "127.0.0.1",
    description: "Interface to bind. The container image sets `0.0.0.0`.",
  },
  {
    name: "TURNTABLE_DATA_DIR",
    area: "Server",
    flag: "--data-dir",
    default: "./data",
    description: "Directory that holds `turntable.db` and the files the server keeps.",
  },
  {
    name: "TURNTABLE_ROLES",
    area: "Server",
    flag: "--roles",
    description:
      "Which parts this process runs: `web`, `worker`, `poller`, `all` (those three), or `release`, which runs alone. Without it, `--worker` and `--poll` decide.",
  },
  {
    name: "TURNTABLE_PUBLIC_URL",
    area: "Server",
    flag: "--public-url",
    description:
      "The server's public base URL, linked from check runs and used for WebAuthn and OIDC defaults.",
  },
  {
    name: "TURNTABLE_ALLOWED_ORIGINS",
    area: "Server",
    flag: "--allowed-origin",
    description:
      "Comma-separated extra origins allowed to open the realtime WebSocket. The page's own origin is always allowed.",
  },
  {
    name: "TURNTABLE_TRUSTED_PROXIES",
    area: "Server",
    description:
      "Comma-separated addresses and CIDR ranges of the proxies in front of the server. The webhook failure limiter and the OAuth client registration limiter key on the client address the forwarded chain reports through them. Required for correct client addresses behind a proxy.",
  },
  {
    name: "TURNTABLE_TRUST_FORWARDED_PROTO",
    area: "Server",
    default: "off",
    description:
      "Set to `1` behind a TLS-terminating proxy you control: plain-http requests it forwards get a 301 to https (GET and HEAD; 400 otherwise), and secret values sent over `x-forwarded-proto: https` are accepted.",
  },
  {
    name: "TURNTABLE_TRUST_FORWARDED_FOR",
    area: "Server",
    description:
      "No longer read (a warning is printed). Name your proxies in `TURNTABLE_TRUSTED_PROXIES`.",
  },
  {
    name: "TURNTABLE_HSTS_MAX_AGE",
    area: "Server",
    default: "31536000",
    description:
      "`Strict-Transport-Security` max-age in seconds on https responses. `0` or `off` disables it.",
  },
  {
    name: "TURNTABLE_HSTS_INCLUDE_SUBDOMAINS",
    area: "Server",
    default: "on",
    description: "Set to `0` to drop `includeSubDomains` from the HSTS header.",
  },
  {
    name: "TURNTABLE_BOOTSTRAP_TOKEN_SHA256",
    area: "Server",
    description:
      "sha256 of a token from `turntable token generate`. On boot, an org with no tokens gets one operator token with this hash.",
  },
  {
    name: "TURNTABLE_INSTANCE_BOOTSTRAP_TOKEN_SHA256",
    area: "Server",
    description:
      "sha256 of a token from `turntable token generate --instance`. On boot, an instance with no active (unexpired, unrevoked) instance token gets one instance-administrator token with this hash, expiring in 30 days at most. Otherwise it is ignored, and a hash that was registered before is never registered again. Rotate the token once, then remove the variable.",
  },
  {
    name: "TURNTABLE_INSTANCE_BOOTSTRAP_EXPIRY_DAYS",
    area: "Server",
    default: "30",
    description:
      "Lifetime in days of the bootstrap instance token, from 1 to 30. It can lower the limit, never raise it.",
  },
  {
    name: "TURNTABLE_BOOTSTRAP_ORG",
    area: "Server",
    default: "local",
    description: "The org that receives the bootstrap token.",
  },
  {
    name: "TURNTABLE_NET_ALLOW_HOSTS",
    area: "Server",
    description:
      "Comma-separated hostnames or IP literals the outbound HTTP client may reach even when they resolve to a private address (an audit webhook on a private network, a mock in tests). Everything else private is refused. Names resolve through c-ares with the hosts file and the resolv.conf search list, answers are cached by TTL (5 s to 5 min), and every address is checked and pinned.",
  },
  {
    name: "TURNTABLE_HOSTED",
    area: "Server",
    flag: "--hosted",
    default: "off",
    description:
      "A hosted, multi-tenant instance: every job needs a `microvm` or `vm` provider and third-party provider plugins are disabled.",
  },
  {
    name: "TURNTABLE_CLAIM_INSTALLATIONS",
    area: "Server",
    default: "off",
    description:
      "Set to `1` on a hosted instance: an org claims its own GitHub App installation (`start_installation_claim`, then GitHub redirects to `/api/v1/github/setup`).",
  },
  {
    name: "TURNTABLE_STATUS_PAGE",
    area: "Server",
    default: "off",
    description:
      "Set to `1` to serve the public status page (`/status`, `/status.json`) and keep its availability record. It also reads GitHub's public status feed every five minutes. The page is unauthenticated and shows jobs started per day, so leave it off on an instance whose CI volume is private. Run one replica per data directory: the record is a local file. The environment name of the `status_page` setting, which `turntable.toml` also sets.",
  },
  // ---- Worker and provider ----
  {
    name: "TURNTABLE_WORKER",
    area: "Worker and provider",
    flag: "--worker",
    default: "off",
    description: "Run the scheduler and worker in this process.",
  },
  {
    name: "TURNTABLE_PROVIDER",
    area: "Worker and provider",
    flag: "--provider",
    default: "docker",
    description: "`docker` or `daytona`.",
  },
  {
    name: "TURNTABLE_PROVIDER_CONFIG",
    area: "Worker and provider",
    flag: "--provider-config",
    description: "Path of a JSON file of provider options. Secrets never go in it.",
  },
  {
    name: "TURNTABLE_PROVIDER_CONFIG_JSON",
    area: "Worker and provider",
    description:
      "The provider options as JSON, for hosts with no files. Used when no config file is named.",
  },
  {
    name: "TURNTABLE_POLL",
    area: "Worker and provider",
    flag: "--poll",
    description: "Path of the poller's JSON config.",
  },
  {
    name: "TURNTABLE_POLL_JSON",
    area: "Worker and provider",
    description: "The poller config as JSON, for hosts with no files. Used when no file is named.",
  },
  {
    name: "TURNTABLE_IMAGE",
    area: "Worker and provider",
    flag: "--image",
    default: "built in",
    description: "The image jobs run in (Docker).",
  },
  {
    name: "TURNTABLE_GLOBAL_CAP",
    area: "Worker and provider",
    flag: "--global-cap",
    default: "4",
    description:
      "Most jobs running at once across the instance. Also the `scheduler_global_cap` setting (#661): set here it locks the setting; unset, the instance administrator changes it live with `instance_set_setting` or the web UI, with no restart.",
  },
  {
    name: "TURNTABLE_ORG_CAP",
    area: "Worker and provider",
    flag: "--org-cap",
    default: "2",
    description:
      "Most jobs running at once per org. A stored per-org quota (`set_quotas`) replaces it for that org, and cannot exceed it. Also the `scheduler_org_cap` setting (#661): set here it locks the setting; unset, it changes live with `instance_set_setting` or the web UI.",
  },
  {
    name: "TURNTABLE_SANDBOX_REAPER",
    area: "Worker and provider",
    default: "on",
    description:
      "The sandbox reaper (#863): about every five minutes it lists the provider's own fleet-labelled sandboxes and deletes the ones in an error state, stuck in a transitional state over 30 minutes, archived, older than the job's cap plus grace, or owned by an attempt that is finished, unknown or on no controller. Each delete is a get, a label check and a re-check first; foreign sandboxes are never touched. Each sandbox is labelled `turntable.instance` with this instance's persisted id: the owner and age reasons apply only to sandboxes with our id, one made before that label gets only the error, archived and stuck reasons (or age over twice its cap), and another instance's sandbox is never reaped. `dry-run` logs what it would delete; `off` turns it off. One alert line per hour counts deletions by reason, and each org whose sandboxes were deleted gets an `infra.sandbox_reaped` event in its feed.",
  },
  {
    name: "TURNTABLE_DAYTONA_MAX_LIVE",
    area: "Worker and provider",
    default: "2",
    description:
      "Most live Daytona sandboxes of this instance's fleet (1 to 500). The `provider_daytona_max_live` setting (#661): set here it locks the setting; unset, it changes live from the instance settings page.",
  },
  {
    name: "TURNTABLE_DAYTONA_CREATE_CONCURRENCY",
    area: "Worker and provider",
    default: "8",
    description:
      "Most Daytona sandbox creates in flight at once (1 to 64). A create waiting on capacity holds no slot. The `provider_daytona_create_concurrency` setting (#834): set here it locks the setting; unset, it changes live from the instance settings page.",
  },
  {
    name: "TURNTABLE_DAYTONA_CPU_LIMIT",
    area: "Worker and provider",
    default: "200",
    description:
      "vCPU in use in the Daytona org above which a create waits. The `provider_daytona_cpu_limit` setting (#661): set here it locks the setting; unset, it changes live from the instance settings page.",
  },
  {
    name: "TURNTABLE_LEASE_SECONDS",
    area: "Worker and provider",
    flag: "--lease-seconds",
    default: "30",
    description: "How long a worker holds a claimed attempt without a heartbeat.",
  },
  {
    name: "TURNTABLE_ISOLATION_OVERRIDE",
    area: "Worker and provider",
    flag: "--isolation-override",
    description:
      "A reason. Lets jobs run on a provider weaker than their trust class requires. Audited and shown at the top of each affected job's log.",
  },
  {
    name: "TURNTABLE_JOB_TOKENS",
    area: "Worker and provider",
    default: "on",
    description: "Set to `off` to stop issuing a per-job GitHub token.",
  },
  // ---- Secrets and keys ----
  {
    name: "TURNTABLE_MASTER_KEY_FILE",
    area: "Secrets and keys",
    description:
      "32-byte master key file for the encrypted secret store (`turntable keys init`). Required for the GitHub App, its webhook endpoint, the vault and OIDC.",
  },
  {
    name: "TURNTABLE_MASTER_KEY",
    area: "Secrets and keys",
    description:
      "The master key itself: 32 bytes as base64 (`openssl rand -base64 32`) or 64 hex characters. It keeps the key off the data volume, so a volume backup does not hold the key next to what it unseals. Read once at boot and deleted from the environment before any child process starts. Setting it together with `TURNTABLE_MASTER_KEY_FILE` is an error.",
  },
  {
    name: "TURNTABLE_MASTER_KEY_PREVIOUS",
    area: "Secrets and keys",
    description:
      "The master key the sealed rows are under now, set together with the new key to rotate it. At boot every sealed row (secrets, vault versions, webhook secrets, audit anchor files) is re-encrypted under the new key in one transaction, verified and audited; on any failure nothing changes and the boot stops. Rows already under the new key are skipped, so it is safe to leave set for one more boot, but remove it once a new backup is taken. Same encoding as `TURNTABLE_MASTER_KEY`.",
  },
  {
    name: "TURNTABLE_MASTER_KEY_PREVIOUS_FILE",
    area: "Secrets and keys",
    description:
      "The previous master key as a 32-byte file, instead of `TURNTABLE_MASTER_KEY_PREVIOUS`.",
  },
  {
    name: "TURNTABLE_MASTER_KEY_RETIRE_FILE",
    area: "Secrets and keys",
    description:
      "One-shot: the path of the old master key file on the data volume, deleted at boot after any re-wrap, only if the process runs on `TURNTABLE_MASTER_KEY`, every sealed row opens under it, the file equals the previous key given this boot, and the path is a regular file (not a symlink) inside the data directory. Otherwise one log line names the condition that failed and the file stays. Audited as `master_key_file_retired`. Remove it, and the previous key, afterwards.",
  },
  {
    name: "TURNTABLE_SECRETS_PROXY",
    area: "Secrets proxy",
    default: "off",
    description:
      "Set to `1` on a worker that has the vault to run the secrets proxy: a job whose project has proxy rules runs with no route but the proxy.",
  },
  // ---- GitHub ----
  {
    name: "TURNTABLE_GITHUB_TOKEN",
    area: "GitHub",
    description:
      "A GitHub token used to resolve and verify actions and to poll, when the run's own credential (the poll token, or an App token) is not available.",
  },
  {
    name: "TURNTABLE_ACTION_PUBLIC_TTL_HOURS",
    area: "GitHub",
    default: "24",
    description:
      "Hours an action repo that GitHub reported public is remembered before GitHub is asked again (1 to 168). An answer up to 7 days old is used when GitHub cannot be reached.",
  },
  // ---- Secrets proxy ----
  {
    name: "TURNTABLE_PROXY_PORT",
    area: "Secrets proxy",
    default: "a free port",
    description: "Port of the secrets proxy listener.",
  },
  {
    name: "TURNTABLE_PROXY_BIND",
    area: "Secrets proxy",
    default: "the Docker bridge gateway on Linux, else `127.0.0.1`",
    description:
      "Address the proxy binds. `0.0.0.0` is an explicit opt-in (public listener) and logs a warning.",
  },
  {
    name: "TURNTABLE_PROXY_ADVERTISE_HOST",
    area: "Secrets proxy",
    default: "host.docker.internal",
    description: "How the provider's sandboxes name this machine.",
  },
  {
    name: "TURNTABLE_PROXY_ADVERTISE_PORT",
    area: "Secrets proxy",
    description: "The port to advertise when the platform forwards a different one.",
  },
  {
    name: "TURNTABLE_PROXY_ADVERTISE_ADDRESSES",
    area: "Secrets proxy",
    description:
      "Comma-separated stable IPv4 addresses of the listener. Required for the strict Daytona confinement, which allows exactly those.",
  },
  {
    name: "TURNTABLE_PROXY_TLS_CERT_FILE",
    area: "Secrets proxy",
    description:
      "Certificate (from a public CA) for a public TLS listener, for sandboxes in another provider's network. Set together with the key file.",
  },
  {
    name: "TURNTABLE_PROXY_TLS_KEY_FILE",
    area: "Secrets proxy",
    description: "Private key for the proxy's TLS listener.",
  },
  // ---- Release lane ----
  {
    name: "TURNTABLE_LANE_SUPERVISED",
    area: "Release lane",
    default: "off",
    description:
      "Set to `1` to run the release lane as this server's supervised child process (`serve --roles release`, started once and never respawned: if it is lost the server exits non-zero and the platform restarts the container): one container, two processes. Every `TURNTABLE_RELEASE_*` variable is removed from the server's own environment and goes to the child alone; the channel between them is a unix socket in a 0700 directory under keys made at boot. Not with `TURNTABLE_PUBLISH_CHANNEL_*` or the lane's `TURNTABLE_RELEASE_CHANNEL_*` (the supervisor makes the channel). On Postgres the child also needs `TURNTABLE_RELEASE_DATABASE_URL`. See the release lane page.",
  },
  {
    name: "TURNTABLE_LANE_UID",
    area: "Release lane",
    description:
      "With `TURNTABLE_LANE_SUPERVISED`, root at start and `TURNTABLE_DROP_PRIVILEGES=<uid>:<gid>`: the uid the lane child runs as, different from the server's. Boot creates the volume layout (root-owned volume root, sibling `main/`, `lane/` and `run/` directories), starts the child as this uid, then drops itself. The data directory argument is then the volume root. Without root or without this variable the lane shares the server's uid (a documented downgrade) and `turntable doctor` warns. See the release lane page.",
  },
  {
    name: "TURNTABLE_LANE_STARTUP_TIMEOUT_SECONDS",
    area: "Release lane",
    default: "60",
    description:
      "With `TURNTABLE_LANE_SUPERVISED`: how many seconds the lane child has to answer its first health check. A child that is alive but never healthy in that time counts as lost, like one that exited: the server exits non-zero.",
  },
  {
    name: "TURNTABLE_RELEASE_DATABASE_URL",
    area: "Release lane",
    description:
      "The supervised lane's own Postgres URL (a role limited to what the lane reads and writes); the main URL is never passed to the child. Required with `TURNTABLE_LANE_SUPERVISED` on Postgres.",
  },
  {
    name: "TURNTABLE_RELEASE_MASTER_KEY_FILE",
    area: "Release lane",
    description:
      "The release lane's own master key file (or `TURNTABLE_RELEASE_MASTER_KEY`, not both). Read only by `serve --roles release`.",
  },
  {
    name: "TURNTABLE_RELEASE_MASTER_KEY",
    area: "Release lane",
    description:
      "The release lane's master key itself, 32 bytes as base64 or hex, so its wrapper stays off every volume backup. Read once at boot and removed from the environment. Not with `TURNTABLE_RELEASE_MASTER_KEY_FILE`.",
  },
  {
    name: "TURNTABLE_RELEASE_MASTER_KEY_PREVIOUS",
    area: "Release lane",
    description:
      "The release key the lane's sealed state is under before a rotation. The lane re-wraps its publish credentials and signing key files under the new key at boot, in one transaction. Remove it after a clean boot.",
  },
  {
    name: "TURNTABLE_RELEASE_DATA_DIR",
    area: "Release lane",
    description: "The release lane's own data directory.",
  },
  {
    name: "TURNTABLE_RELEASE_GITHUB_TOKEN",
    area: "Release lane",
    description: "The forge credential the lane uses to re-check a release (read access).",
  },
  {
    name: "TURNTABLE_RELEASE_GITHUB_PUBLISH_TOKEN",
    area: "Release lane",
    description: "Optional credential the lane uses to publish. Absent means it does not publish.",
  },
  {
    name: "TURNTABLE_RELEASE_ARTIFACT_DIR",
    area: "Release lane",
    description:
      "Directory laid out `<run id>/<name>` that the lane reads artifact bytes from (read-only). Needs a volume shared with the main service; a split deploy sets `TURNTABLE_RELEASE_ARTIFACT_URL` instead (exactly one of the two).",
  },
  {
    name: "TURNTABLE_RELEASE_ARTIFACT_URL",
    area: "Release lane",
    description:
      "Split deploy: the main service's base URL, from which the lane fetches artifact bytes (`GET /_release/artifacts/<run id>/<name>`, bearer token) instead of reading a shared directory. `https`, or plain `http` only for a loopback or private-network host (`.internal`, `.local`, `.svc`). Redirects are never followed. The lane recomputes every digest from the bytes it gets. Needs `TURNTABLE_RELEASE_ARTIFACT_TOKEN`. See [Hosted](/hosted).",
  },
  {
    name: "TURNTABLE_RELEASE_ARTIFACT_TOKEN",
    area: "Release lane",
    description:
      "The bearer token (32 characters or more) the lane presents to fetch artifact bytes, or `TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE`, not both. Read once and removed from the environment. The main service holds only its SHA-256 (`TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256`).",
  },
  {
    name: "TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE",
    area: "Release lane",
    description:
      "A file holding the artifact fetch token, as an alternative to `TURNTABLE_RELEASE_ARTIFACT_TOKEN`.",
  },
  {
    name: "TURNTABLE_RELEASE_BUILDER_ID",
    area: "Release lane",
    description: "The builder id recorded in provenance.",
  },
  {
    name: "TURNTABLE_RELEASE_POLL_MS",
    area: "Release lane",
    default: "5000",
    description: "How often the lane looks for release requests (at least 100).",
  },
  // ---- Audit ----
  {
    name: "TURNTABLE_AUDIT_EXPORT_DIR",
    area: "Audit",
    description: "Rotate audit entries and checkpoints to JSONL files here.",
  },
  {
    name: "TURNTABLE_AUDIT_STATE_DIR",
    area: "Audit",
    default: "`<master key file>.audit-state`, else `<data dir>/audit-state`",
    description:
      "Directory of the sealed audit anchor state. Point it at a separate mount or secrets volume: state beside the database it anchors is restored with it. `turntable doctor` warns while it is inside the data directory.",
  },
  {
    name: "TURNTABLE_OTEL_ENABLED",
    area: "Server",
    default: "off",
    description:
      "Set to `1` to export one OpenTelemetry trace per run and set `TRACEPARENT` in each job. The environment name of the `otel_enabled` setting. See Operations, trace export.",
  },
  {
    name: "TURNTABLE_OTEL_ENDPOINT",
    area: "Server",
    description:
      "The OTLP/HTTP collector base URL; spans go to `<endpoint>/v1/traces`. The environment name of the `otel_endpoint` setting.",
  },
  {
    name: "TURNTABLE_OTEL_HEADERS_REF",
    area: "Server",
    description:
      "The name of a secret in the system org's store holding the export headers as `name=value` pairs. The environment name of the `otel_headers_ref` setting.",
  },
  {
    name: "TURNTABLE_OTEL_SAMPLE_RATE",
    area: "Server",
    default: "1",
    description:
      "The share of runs whose trace is exported, 0 to 1, decided per run. The environment name of the `otel_sample_rate` setting.",
  },
  {
    name: "TURNTABLE_AUDIT_ANCHOR_SINK_URL",
    area: "Audit",
    description:
      "Where each org's latest signed audit anchor is POSTed, on every checkpoint and on an interval. The environment name of the `audit_anchor_sink_url` setting, which `turntable.toml` and `instance_set_setting` also set. Signed with `TURNTABLE_AUDIT_WEBHOOK_SECRET` or `TURNTABLE_AUDIT_WEBHOOK_SECRET_FILE`.",
  },
  {
    name: "TURNTABLE_AUDIT_ANCHOR_EXPORT_MINUTES",
    area: "Audit",
    default: "60",
    description:
      "Minutes between anchor exports besides the one on each checkpoint. The environment name of the `audit_anchor_export_minutes` setting.",
  },
  {
    name: "TURNTABLE_AUDIT_WEBHOOK_URL",
    area: "Audit",
    description:
      "POST audit batches here, signed with the secret file. A webhook on a private address needs `TURNTABLE_NET_ALLOW_HOSTS`.",
  },
  {
    name: "TURNTABLE_AUDIT_WEBHOOK_SECRET",
    area: "Audit",
    description:
      "HMAC secret for audit webhook batches and anchor exports (`x-longshore-signature: sha256=...`). Read once at boot and deleted from the environment. Setting it with the file variable is an error.",
  },
  {
    name: "TURNTABLE_AUDIT_WEBHOOK_SECRET_FILE",
    area: "Audit",
    description:
      "File holding the same secret, for a secrets mount. Prefer the variable or a secrets mount over a file on the data volume.",
  },
  // ---- OIDC ----
  {
    name: "TURNTABLE_OIDC_BASE_URL",
    area: "OIDC",
    default: "`<public url>/oidc`",
    description:
      "Base of the per-org OIDC issuers. An org's issuer is `<base>/<org slug>`. Needs the master key.",
  },
  {
    name: "TURNTABLE_OIDC_ALLOW_CLASSES",
    area: "OIDC",
    default: "protected,release",
    description:
      "Trust classes that may get an OIDC token. `untrusted_pr` is refused unless you list it, which you should not.",
  },
  // ---- Approvals ----
  {
    name: "TURNTABLE_WEBAUTHN_RP_ID",
    area: "Approvals",
    default: "the public URL's host",
    description: "WebAuthn relying party id for human approvals.",
  },
  {
    name: "TURNTABLE_WEBAUTHN_ORIGINS",
    area: "Approvals",
    default: "the public URL",
    description: "Comma-separated origins allowed for WebAuthn ceremonies.",
  },
  {
    name: "TURNTABLE_RELEASE_WEBAUTHN_RP_ID",
    area: "Release lane",
    default: "`TURNTABLE_WEBAUTHN_RP_ID`, else the public URL's host",
    description:
      "WebAuthn relying party id the release lane checks passkey approvals against. The supervised lane also gets `TURNTABLE_PUBLIC_URL`, `TURNTABLE_WEBAUTHN_RP_ID` and `TURNTABLE_WEBAUTHN_ORIGINS`. It never takes them from the database or the config channel. Without a relying party, passkey release approvals are refused.",
  },
  {
    name: "TURNTABLE_RELEASE_WEBAUTHN_ORIGINS",
    area: "Release lane",
    default: "`TURNTABLE_WEBAUTHN_ORIGINS`, else the public URL",
    description: "Comma-separated origins the release lane accepts for passkey approvals.",
  },
  // ---- Channel and MCP clients ----
  {
    name: "TURNTABLE_TOKEN_FILE",
    area: "Channel and MCP clients",
    description:
      "Token file (mode 0600) for `turntable mcp` and `turntable channel`. A token is never taken from the command line.",
  },
  {
    name: "TURNTABLE_URL",
    area: "Channel and MCP clients",
    description: "Server URL for `turntable channel`.",
  },
  {
    name: "TURNTABLE_ORG",
    area: "Channel and MCP clients",
    description: "Org slug for `turntable channel`.",
  },
  {
    name: "TURNTABLE_CHANNEL_PROJECTS",
    area: "Channel and MCP clients",
    description: "Comma-separated project filter for `turntable channel`.",
  },
  {
    name: "TURNTABLE_CHANNEL_BRANCHES",
    area: "Channel and MCP clients",
    description: "Comma-separated branch filter for `turntable channel`.",
  },
  {
    name: "TURNTABLE_CHANNEL_TYPES",
    area: "Channel and MCP clients",
    description: "Comma-separated event types for `turntable channel`.",
  },
  {
    name: "TURNTABLE_CHANNEL_CONCLUSIONS",
    area: "Channel and MCP clients",
    description: "Comma-separated run conclusions for `turntable channel`.",
  },
  {
    name: "TURNTABLE_CHANNEL_STATE_FILE",
    area: "Channel and MCP clients",
    description: "Where `turntable channel` remembers the last event it sent.",
  },
  // ---- Process and privileges ----
  {
    name: "TURNTABLE_DROP_PRIVILEGES",
    area: "Process and privileges",
    description:
      "`<uid>:<gid>`. When started as root, take ownership of the files Turntable expects in the data directory and drop to that user before opening anything. The image sets `65532:65532`.",
  },
  {
    name: "TURNTABLE_ALLOW_ROOT",
    area: "Process and privileges",
    default: "off",
    description:
      "Set to `1` to keep running as root. Otherwise a server still root after startup is refused.",
  },
  {
    name: "TURNTABLE_STEP_GRACE",
    area: "Process and privileges",
    default: "5",
    description:
      "Seconds a step gets between TERM and KILL when it is stopped (set inside the job's step shim).",
  },
  // ---- Build ----
  {
    name: "TURNTABLE_VERSION",
    area: "Build",
    description:
      "Version for `scripts/build.ts` (a leading `v` is stripped; semver 2.0.0, verbatim, so include your own `+sha8`). Empty falls through to a `BUILD_VERSION` file at the repo root, then to the default `<root package.json version>-dev0+<sha8>` (`+unknown` without a `BUILD_SHA` file). A malformed value fails the build. Reported as `/healthz` `version`, the `Turntable-Version` header, MCP `serverInfo.version`, `turntable version` and the web UI.",
  },
  {
    name: "TURNTABLE_SIGN_DARWIN",
    area: "Build",
    description:
      "Set to `1` for `scripts/build.ts` to re-sign the darwin binary with rcodesign and verify it.",
  },
  {
    name: "TURNTABLE_DIST",
    area: "Build",
    description:
      "Output directory of `scripts/build.ts` (the reproducibility check builds twice into two directories).",
  },
  {
    name: "TURNTABLE_UI_BACKEND",
    area: "Build",
    description: "UI build default backend (`fixture` or `http`); set by `bun run dev`.",
  },
  {
    name: "TURNTABLE_BUILD_SHA",
    area: "Build",
    description:
      "The commit the binary was built from. Stamped into the binary by `scripts/build.ts` from the `BUILD_SHA` file that CD writes, and reported by `/healthz` as `build_sha`. Never set by hand; `unknown` when the build had no stamp.",
  },
  {
    name: "TURNTABLE_BUILD_TIME",
    area: "Build",
    description:
      "Build time, a compile-time define set by `scripts/build.ts` and reported by `/healthz` as `built_at`. It is `SOURCE_DATE_EPOCH` when set, else a `BUILD_TIME` file at the repo root (the commit's committer date, ISO 8601 or epoch seconds; a malformed file is ignored), else the committer date of HEAD, else `unknown`; never the wall clock, so builds stay reproducible. Never set by hand.",
  },
  {
    name: "TURNTABLE_UI_VERSION",
    area: "Build",
    description:
      "Build input for the web UI bundle: the version baked into the UI by `packages/ui/scripts/build-bundle.ts`, which the update banner compares with the server's `/healthz` version. Set by `scripts/build.ts`; never set by hand.",
  },
  {
    name: "TURNTABLE_UI_SHA",
    area: "Build",
    description:
      "Build input for the web UI bundle: the commit baked into the UI by `packages/ui/scripts/build-bundle.ts`, compared with the server's `build_sha`. Set by `scripts/build.ts`; never set by hand.",
  },
  {
    name: "TURNTABLE_SLOW_SQL_MS",
    area: "Server",
    default: "off",
    description:
      "Interim diagnostics (10 to 600000 ms): log every SQLite statement that takes at least this long, with its parameterized SQL text (never the bound values). SQLite calls are synchronous, so a slow one stalls the whole server. Unset turns it off.",
  },
  {
    name: "TURNTABLE_NOTIFICATIONS",
    area: "Server",
    default: "on",
    description:
      "`0` (or `off`) stops the notification rule engine (an operator kill switch). Notifications already written stay readable; when it is turned back on, the engine resumes from its cursor in the event feed.",
  },
  {
    name: "TURNTABLE_EGRESS_PROBE_SECONDS",
    area: "Server",
    default: "off",
    description:
      "Interim egress diagnostics (10 to 3600 seconds): every period the server resolves each probe host and sends it one unauthenticated HEAD, logging failures and slow calls with DNS and HTTP timings and the error code, and an OK line every ten minutes. The same switch starts an event-loop stall monitor that logs any stall over 1 s with the open file-descriptor count. Unset turns both off.",
  },
  {
    name: "TURNTABLE_EGRESS_PROBE_HOSTS",
    area: "Server",
    default: "github.com,app.daytona.io",
    description:
      "Comma-separated host names (1 to 5) the egress probe resolves and sends one HEAD. Host names only; the probe never sends a credential. `api.github.com` is refused here (its anonymous requests share the poller's REST budget); it is always probed by DNS lookup only.",
  },
  {
    name: "TURNTABLE_NETWORK_PROBE",
    area: "Worker and provider",
    default: "auto",
    description:
      "The degraded-network probe (`auto`, `on` or `off`). Every 15 s a worker resolves and GETs `<poll.apiBaseUrl>/rate_limit` (and calls the provider's API for a remote provider); two failures in a row hold back new claims. `auto` turns it on for the daytona provider only: a docker or local host may have restricted egress by design and would hold itself for nothing. See [Degraded network](/instance-admin#degraded-network).",
  },
  {
    name: "TURNTABLE_NETWORK_MAX_DEGRADED_SECONDS",
    area: "Worker and provider",
    default: "900",
    description:
      "The longest one degraded window may hold claims (60 to 86400 seconds). Past it claims resume with a logged warning and a failing doctor `egress` check, so the probe itself can never hold the queue for good.",
  },
  // ---- the checkout child (control plane fetches a run's commit without git) ----
  {
    name: "TURNTABLE_CHECKOUT_TIMEOUT_SECONDS",
    area: "Worker and provider",
    default: "300",
    description:
      "Wall-clock deadline for one run's checkout (10 to 3600 seconds). The checkout child is killed when it passes.",
  },
  {
    name: "TURNTABLE_CHECKOUT_MAX_MEMORY_MIB",
    area: "Worker and provider",
    default: "1536",
    description:
      "Resident-memory ceiling of the checkout child, read from `/proc` on Linux (0 turns it off; other systems log once that it is not enforced; `turntable doctor` says whether it is enforced on this host).",
  },
  {
    name: "TURNTABLE_CHECKOUT_CONCURRENCY",
    area: "Worker and provider",
    default: "4",
    description:
      "Checkouts that may run at once (1 to 16). Each child may use up to `TURNTABLE_CHECKOUT_MAX_MEMORY_MIB`, so size the two together. Jobs of one run on the same commit and fetch options share one checkout.",
  },
  {
    name: "TURNTABLE_CHECKOUT_KEEP_MAX",
    area: "Worker and provider",
    default: "4",
    description:
      "Shared checkouts kept in memory past a run's first job, so jobs that start later reuse the download, 0 to 64 (0 keeps none). Least recently used goes first; a kept checkout is dropped when its run reaches a terminal state (at once in the process that made the change, within about 30 seconds in another), and after an hour at most. Each can hold a tarball up to the checkout's tarball budget. A new run's first fetch starts when the run is created (not for an untrusted pull request or a run held for approval, and not with 0 here or in `TURNTABLE_CHECKOUT_KEEP_MAX_MIB`), so it overlaps the queue wait; it uses at most half of `TURNTABLE_CHECKOUT_CONCURRENCY` slots (none with 1) and is cancelled with the run (in another process, by the 30 second timer), and a fetch larger than `TURNTABLE_CHECKOUT_KEEP_MAX_MIB` is shared only with a job that joins while it runs. It starts only in a controller that also runs jobs, and pays off when that controller claims the job: with several worker controllers a job claimed by another one fetches again, and the prefetch stays in memory until the run ends or the age cap.",
  },
  {
    name: "TURNTABLE_CHECKOUT_KEEP_MAX_MIB",
    area: "Worker and provider",
    default: "1024",
    description:
      "Most MiB of tarball the kept shared checkouts may hold in memory in total (0 to 65536; 0 keeps none). Oldest release goes first, and a checkout larger than this is never kept. With `TURNTABLE_CHECKOUT_KEEP_MAX`, memory held by kept checkouts is at most the smaller of this and that count times the tarball budget, per controller.",
  },
  {
    name: "TURNTABLE_CHECKOUT_MAX_PACK_MIB",
    area: "Worker and provider",
    default: "128",
    description: "Largest pack a checkout accepts from the forge (1 to 4096 MiB).",
  },
  {
    name: "TURNTABLE_CHECKOUT_MAX_UNPACKED_MIB",
    area: "Worker and provider",
    default: "512",
    description: "Most a checkout may unpack in total (1 to 16384 MiB).",
  },
  {
    name: "TURNTABLE_CHECKOUT_MAX_TARBALL_MIB",
    area: "Worker and provider",
    default: "256",
    description: "Largest tarball the checkout child may hand back (1 to 4096 MiB).",
  },
  // ---- added with the hosted and Postgres work ----
  {
    name: "TURNTABLE_DATABASE_URL",
    area: "Server",
    flag: "--database-url",
    default: "SQLite in the data dir",
    description:
      "Postgres connection URL. Every subcommand that opens the database uses it. See [Postgres](/postgres).",
  },
  {
    name: "TURNTABLE_PG_POOL_MAX",
    area: "Server",
    default: "10",
    description:
      "Most connections the Postgres pool opens (1 to 200). Size it under the managed instance's connection limit, shared with every other client. Ignored on SQLite. See [Postgres](/postgres#pool-and-timeouts).",
  },
  {
    name: "TURNTABLE_PG_STATEMENT_TIMEOUT_MS",
    area: "Server",
    default: "off",
    description:
      "Postgres `statement_timeout` in milliseconds (1 to 3600000) for every pooled connection, so one slow statement cannot hold a connection forever. Unset or 0 leaves it off. Ignored on SQLite.",
  },
  {
    name: "TURNTABLE_PG_MIGRATE",
    area: "Server",
    default: "on",
    description:
      "Set to `0` (or `off`) so this process never applies migrations on Postgres: it only checks that every migration this binary carries is applied and refuses to start on a database that is behind. For a split deploy, where the services connect as roles that own no table; the owner migrates with `turntable db migrate`. The release service never migrates, whatever this says. Ignored on SQLite. See [Hosted](/hosted).",
  },
  {
    name: "TURNTABLE_PG_REQUIRE_TLS",
    area: "Server",
    default: "off",
    description:
      "Set to `1` to refuse a `TURNTABLE_DATABASE_URL` that lacks `sslmode=require` (or `verify-ca`, `verify-full`). Ignored on SQLite.",
  },
  {
    name: "TURNTABLE_COPY_TARGET_URL",
    area: "Server",
    default: "",
    description:
      "Postgres URL that `instance_db_copy` copies the SQLite database into (any `TURNTABLE_*_URL` name except `TURNTABLE_DATABASE_URL` works; the op names the variable). Set it only for the move, on a server still running SQLite. See [SQLite to Postgres](/deploy/sqlite-to-postgres).",
  },
  {
    name: "TURNTABLE_UI_DIR",
    area: "Server",
    default: "`packages/ui/dist`",
    description:
      "Serve the web UI from this directory (it needs an `index.html`). Only for a run from source: the compiled binary serves its embedded UI and ignores it with a warning.",
  },
  {
    name: "TURNTABLE_MASTER_KEY_AUTOINIT",
    area: "Secrets and keys",
    flag: "--init-master-key",
    default: "off",
    description:
      "Set to `1` to create `TURNTABLE_MASTER_KEY_FILE` on first boot when it is absent, for a platform with no shell. It is written once, complete and private, and an existing file is never overwritten; of two replicas starting together exactly one creates it. Needs `TURNTABLE_MASTER_KEY_FILE`, and is refused with `TURNTABLE_MASTER_KEY`. Back the key up: without it stored secrets cannot be opened.",
  },
  {
    name: "TURNTABLE_REQUIRE_ORG_KEYS",
    area: "Secrets and keys",
    default: "off",
    description:
      "Set to `1` after `turntable keys reseal` has run for every org: a sealed record that is not under its org's own key is then refused wherever the org is known, and `keys reseal` itself refuses to run while it is set. See [Secrets vault](/secrets-vault#per-org-keys).",
  },
  {
    name: "TURNTABLE_PROVIDER_PLUGINS",
    area: "Worker and provider",
    description:
      'A JSON array of `{ "name", "path", "sha256" }`: external provider plugins, each loaded only if the file at `path` has that digest. Never in hosted mode. See [Providers](/providers).',
  },
  {
    name: "TURNTABLE_CONFIG",
    area: "Server",
    flag: "--config",
    description:
      "Path of a `turntable.toml` of settings. An unknown key or a bad value stops the boot, naming the key and the file; no file is fine. The environment beats the file. See [Settings registry](#settings-registry).",
  },
  {
    name: "TURNTABLE_BACKUP_BEFORE_MIGRATE",
    area: "Server",
    description:
      "Set to `1` to back up the SQLite database at boot when migrations are pending, before they run. A failed backup stops the boot. See [Backups](/instance-admin#backups).",
  },
  {
    name: "TURNTABLE_BACKUP_KEEP",
    area: "Server",
    default: "10",
    description:
      "How many backups to keep under `<data-dir>/backups`. The environment name of the `backup_keep` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_WAL_CHECKPOINT_SECONDS",
    area: "Server",
    default: "60",
    description:
      "Seconds between SQLite WAL checkpoints, or 0 for off. The environment name of the `wal_checkpoint_interval_seconds` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_WAL_TRUNCATE_MB",
    area: "Server",
    default: "1024",
    description:
      "WAL size in MiB above which a checkpoint round truncates the file. The environment name of the `wal_truncate_threshold_mb` setting.",
  },
  {
    name: "TURNTABLE_WAL_JOURNAL_LIMIT_MB",
    area: "Server",
    default: "256",
    description:
      "SQLite `journal_size_limit` in MiB. The environment name of the `wal_journal_size_limit_mb` setting.",
  },
  {
    name: "TURNTABLE_SCHEDULES",
    area: "Server",
    default: "on",
    description:
      "`on` or `off`: whether workflows with `on: schedule` run. The environment name of the `schedules` setting, which `turntable.toml` and the project settings also set.",
  },
  {
    name: "TURNTABLE_JOB_LOG_GREP_SCAN_BYTES",
    area: "Server",
    default: "33554432",
    description:
      "Most log bytes one `job_log` grep call walks. The environment name of the `job_log_grep_scan_bytes` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_JOB_LOG_GREP_DEADLINE_MS",
    area: "Server",
    default: "2000",
    description:
      "Wall-clock milliseconds one `job_log` grep call may run. The environment name of the `job_log_grep_deadline_ms` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_SANDBOX_COST_PER_VCPU_MINUTE",
    area: "Server",
    default: "0",
    description:
      "Price of one vCPU-minute of sandbox time, for the cost estimate in `run_insights`; 0 means no price. The environment name of the `sandbox_cost_per_vcpu_minute` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_APPROVER_REBOOTSTRAP_DELAY_HOURS",
    area: "Server",
    default: "24",
    description:
      "Hours (at least 1) after an org's last approver was revoked before `bootstrap_approver` may enrol a new first approver. The environment name of the `approver_rebootstrap_delay_hours` setting; set here, it applies to every org and locks the setting. See [Instance administration](/instance-admin).",
  },
  {
    name: "TURNTABLE_DEFAULT_PROJECT_MAX_CONCURRENT",
    area: "Server",
    default: "2",
    description:
      "How many attempts at once a project gets when it is added (0 to 1000; 0 adds projects paused). The instance's per-org cap still clamps it. Existing projects keep their value. The environment name of the `default_project_max_concurrent` setting, which `turntable.toml` and the settings page also set.",
  },
  {
    name: "TURNTABLE_ORG_REMINT_DELAY_HOURS",
    area: "Server",
    default: "24",
    description:
      "Hours `create_org_token` is refused for an org that has had a token, counted from when its last token was revoked or expired (minimum 1). The environment name of the `org_remint_delay_hours` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_PREEMPT_MAX_PER_JOB",
    area: "Server",
    default: "0",
    description:
      "How many times one `yield` job may be preempted inside the window before it is no longer preempted until it finishes (0 to 1000; 0 means no limit). Enabling it bounds wasted yield minutes but can make normal work wait for a capped yield job; on a shared hosted instance, enable it only with the affected tenants' agreement. The environment name of the `preempt_max_per_job` setting, which `turntable.toml` and `instance_set_setting` also set. See [Providers](/providers#scheduling-class-yield-to-other-projects).",
  },
  {
    name: "TURNTABLE_PREEMPT_WINDOW_MINUTES",
    area: "Server",
    default: "60",
    description:
      "The window, in minutes, over which the preemptions of one job are counted (1 to 10080). The environment name of the `preempt_window_minutes` setting, which `turntable.toml` and `instance_set_setting` also set.",
  },
  {
    name: "TURNTABLE_DRAIN_TIMEOUT_SECONDS",
    area: "Server",
    default: "600",
    description:
      "Seconds a SIGTERM waits for running attempts after it stops starting new ones (0 to 3600). Attempts still running at the timeout are left for the next boot, which re-attaches to them or retries each job once as an infra error. The environment name of the `drain_timeout_seconds` setting, which `turntable.toml` and `instance_set_setting` also set. See [Hosted](/hosted#deploying-without-killing-runs).",
  },
  {
    name: "TURNTABLE_SESSION_IDLE_HOURS",
    area: "Server",
    default: "12",
    description:
      "Hours a web session may sit unused before it is signed out (1 to 168). The environment name of the `session_idle_hours` setting, which `turntable.toml` and `instance_set_setting` also set. See [Signing in to the web UI](/web-sign-in).",
  },
  {
    name: "TURNTABLE_SESSION_ABSOLUTE_DAYS",
    area: "Server",
    default: "7",
    description:
      "Days a web session lives at most, however active it is (1 to 90). The environment name of the `session_absolute_days` setting, which `turntable.toml` and `instance_set_setting` also set. See [Signing in to the web UI](/web-sign-in).",
  },
  {
    name: "TURNTABLE_SELF_SERVE_ORGS",
    area: "Server",
    default: "allowlist",
    description:
      "Who may create an org for themselves after signing in with GitHub: `off`, `allowlist` or `any`. The environment name of the `self_serve_orgs` setting, which `turntable.toml` also sets. See [the account principal](/security#the-account-principal-and-self-serve-orgs).",
  },
  {
    name: "TURNTABLE_SELF_SERVE_ORG_LOGINS",
    area: "Server",
    default: "",
    description:
      "Comma-separated GitHub logins (at most 200, compared without regard to case) that may create an org when `self_serve_orgs` is `allowlist`. The environment name of the `self_serve_org_logins` setting, which `turntable.toml` also sets. See [the account principal](/security#the-account-principal-and-self-serve-orgs).",
  },
  {
    name: "TURNTABLE_DEPLOY_NAME_PATTERNS",
    area: "Server",
    description:
      "Comma-separated name patterns (`*` matches any run of characters) for secrets that look like deploy or publish credentials, such as `NPM_TOKEN` or `*_DEPLOY_*`. A matching secret is stored for the protected class only and needs an environment, unless the caller opts out. The environment name of the `deploy_name_patterns` setting, which `turntable.toml` also sets. See [Deploy-shaped names](/secrets-vault#deploy-shaped-names).",
  },
  {
    name: "TURNTABLE_APPROVAL_POLICY",
    area: "Server",
    description:
      'The approval policy for every org on the instance (JSON): a map from environment name to `required`, `allow_author_approval` and `key_policy`, for example `{"release":{"required":1,"allow_author_approval":true}}`. The environment name of the `approval_policy` setting, which `turntable.toml` sets per org and `instance_set_setting` sets for one org. A value here locks it: the CLI and the instance op refuse to change it. See [Human approvals](/security#human-approvals).',
  },
  {
    name: "TURNTABLE_PR_APPROVAL_LABEL",
    area: "Server",
    description:
      "A GitHub label (for example `ci:approved`) that releases a pull request run waiting for approval, for a repo in `prMode: approval`. The environment name of the `pr_approval_label` setting. Empty is off. See [Human approvals](/security#human-approvals).",
  },
  {
    name: "TURNTABLE_SANDBOX_SIZES_JSON",
    area: "Worker and provider",
    description:
      "The sandbox size map (JSON): which `runs-on` labels get how many CPUs and how much memory. Set only one of this and `TURNTABLE_SANDBOX_SIZES_FILE`. A run classified `untrusted_pr` gets `untrustedClass`, then `default`, then the provider's own size: set `untrustedClass` to a small class on a hosted or multi-tenant instance (see [Hosted](/hosted#sandbox-sizes-set-untrustedclass-explicitly)). See [Sandbox size per job](/providers#sandbox-size-per-job).",
  },
  {
    name: "TURNTABLE_SANDBOX_SIZES_FILE",
    area: "Worker and provider",
    description:
      "A file holding the sandbox size map. The same as `TURNTABLE_SANDBOX_SIZES_JSON`, including the `untrustedClass` advice: set it to a small class on a hosted or multi-tenant instance.",
  },
  {
    name: "TURNTABLE_GITHUB_APP_SETUP_TOKEN_SHA256",
    area: "GitHub",
    description:
      "sha256 (64 hex characters) of a setup token (`turntable token generate`). Turns on creating the GitHub App from the instance, for a host with no shell. Needs `TURNTABLE_PUBLIC_URL` and a master key. The route closes after the first success and 6 hours after start; remove the variable when you are done. See [Hosted deployment](/hosted).",
  },
  {
    name: "TURNTABLE_GITHUB_TOKEN_FILE",
    area: "GitHub",
    description:
      "A file holding a GitHub token for `turntable parity`, to avoid the unauthenticated rate limit. Never taken from the command line.",
  },
  {
    name: "TURNTABLE_CACHE_URL",
    area: "Job cache",
    description:
      "The base URL jobs reach the control-plane cache at, no trailing slash. Setting it turns the cache on. See [Job cache](/cache).",
  },
  {
    name: "TURNTABLE_CACHE_V2",
    area: "Job cache",
    default: "off",
    description:
      "Set to `1` to serve the actions/cache v2 (twirp) protocol next to v1 and give jobs `ACTIONS_CACHE_SERVICE_V2`, `ACTIONS_RESULTS_URL` and `ACTIONS_RUNTIME_TOKEN`. Needs `TURNTABLE_CACHE_URL`. See [Job cache](/cache#the-protocol).",
  },
  {
    name: "TURNTABLE_CACHE_DIR",
    area: "Job cache",
    default: "`<data-dir>/cache`",
    description:
      "Absolute directory for cache blobs, created 0700. Put it on a separate volume or ephemeral disk that is not backed up: the cache is disposable and a lost blob is a miss. A path inside the server's working directory, a workspace or the sandbox mount is refused at boot. See [Job cache](/cache#where-blobs-live).",
  },
  {
    name: "TURNTABLE_CACHE_QUOTA_GIB",
    area: "Job cache",
    default: "10",
    description:
      "GiB an org may hold in the cache in total, split between trust classes. Applied at boot and every 5 minutes, so lowering it evicts down to the new limit without waiting for an upload. Size it times the number of orgs against the disk and backup limits.",
  },
  {
    name: "TURNTABLE_CACHE_MAX_ENTRY_GIB",
    area: "Job cache",
    default: "2",
    description: "GiB of the largest single cache entry.",
  },
  {
    name: "TURNTABLE_BLOB_STORE",
    area: "Job cache",
    default: "local",
    description:
      "Where large blobs live: `local` (this server's disk, the default, nothing changes) or `s3` (an S3-compatible bucket such as Cloudflare R2, with free egress). With `s3`, cache archives and each run's checkout tarball are stored in the bucket and a job with open egress downloads them from it through a presigned URL for that one object that lives 10 minutes at most, so the bytes do not pass through this server. See [Job cache](/cache#object-storage).",
  },
  {
    name: "TURNTABLE_BLOB_S3_ENDPOINT",
    area: "Job cache",
    description:
      "The bucket's S3 endpoint when `TURNTABLE_BLOB_STORE=s3`, `https://<account>.r2.cloudflarestorage.com` for R2, without the bucket. Path-style URLs are used.",
  },
  {
    name: "TURNTABLE_BLOB_S3_BUCKET",
    area: "Job cache",
    description:
      "The bucket name when `TURNTABLE_BLOB_STORE=s3`. Keys are `checkout/<run id>/<tree sha>-<digest>.tar.gz` and `cache/<org id>/<entry id>`. Give the bucket a lifecycle rule that expires `checkout/` after 1 day and `cache/` after 30 days: the server deletes objects on a best-effort basis only.",
  },
  {
    name: "TURNTABLE_BLOB_S3_REGION",
    area: "Job cache",
    default: "auto",
    description: "The signing region. `auto` is what R2 expects.",
  },
  {
    name: "TURNTABLE_BLOB_S3_ACCESS_KEY_ID",
    area: "Job cache",
    description:
      "Access key id of a bucket token limited to this bucket (object read and write). Required when `TURNTABLE_BLOB_STORE=s3`. It is a public identifier, not a secret: every presigned URL a sandbox receives carries it (`X-Amz-Credential`). The secret access key is the credential.",
  },
  {
    name: "TURNTABLE_BLOB_S3_SECRET_ACCESS_KEY",
    area: "Job cache",
    secret: true,
    description:
      "Secret access key for the bucket token. Required when `TURNTABLE_BLOB_STORE=s3`. Never in a flag, a setting, a sandbox's environment, argument list or files.",
  },
  {
    name: "TURNTABLE_ARTIFACTS_URL",
    area: "Job cache",
    description:
      "The base URL jobs reach the control plane at for `actions/upload-artifact` and `download-artifact` (v4 and up), no trailing slash. Setting it turns the artifact store on. A job with open egress reaches it directly; one with egress `none` can upload through the secrets proxy (an `https` URL on a public address). Point `TURNTABLE_RELEASE_ARTIFACT_DIR` at `<data dir>/artifacts` for the release lane to sign from it. See [Compatibility](/compatibility#artifacts).",
  },
  {
    name: "TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256",
    area: "Job cache",
    description:
      "Split deploy: the hex SHA-256 of the token the release service presents to fetch artifact bytes from this one (`GET /_release/artifacts/<run id>/<name>`). Only the hash is held here, so a leaked environment or log cannot fetch anything. Needs the artifact store (`TURNTABLE_ARTIFACTS_URL`). Unset: the endpoint does not exist. See [Hosted](/hosted).",
  },
  {
    name: "TURNTABLE_ARTIFACT_MAX_GIB",
    area: "Job cache",
    default: "2",
    description:
      "GiB of the largest single artifact. The org's stored-bytes quota applies as well.",
  },
  {
    name: "TURNTABLE_ARTIFACT_RETENTION_DAYS",
    area: "Job cache",
    default: "90",
    description:
      "Days a stored artifact is kept. Past it the bytes are removed and downloads fail; the recorded digest stays.",
  },
  {
    name: "TURNTABLE_RESULT_CACHE",
    area: "Job cache",
    default: "off",
    description:
      "Job result cache mode for the instance default: `off`, `shadow` (record what reuse would have done; every job still runs) or `on` (not available yet). Also read as a workflow or job `env:` entry: `TURNTABLE_RESULT_CACHE: off` opts that job out. See [Cache](/cache).",
  },
  {
    name: "TURNTABLE_RESULT_CACHE_UPLIFT",
    area: "Job cache",
    default: "off",
    description:
      "Whether a passed merge_group result may satisfy the following push to a protected ref: `off` or `merge_group_to_push`. See [Cache](/cache).",
  },
  {
    name: "TURNTABLE_RESULT_CACHE_TTL_DAYS",
    area: "Job cache",
    default: "14",
    description: "Days a recorded job result stays usable by the result cache (1 to 30).",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_KEY_FILE",
    area: "Release lane",
    description:
      "On the worker: the request key it shares with the release lane (`TURNTABLE_RELEASE_CHANNEL_KEY_FILE`), enabling compat publishing. Set it with the socket or the URL below. See [Release lane](/release-lane#how-a-job-gets-its-credential-the-release-channel).",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_SOCKET",
    area: "Release lane",
    description: "On the worker: the unix socket of the release channel (same host as the lane).",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_URL",
    area: "Release lane",
    description:
      "On the worker: the release channel as `host:port` over mutual TLS (split hosts), instead of the socket. Needs `_TLS_CERT_FILE`, `_TLS_KEY_FILE` and `_TLS_CA_FILE` (same prefix).",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_TLS_CERT_FILE",
    area: "Release lane",
    description: "On the worker: its client certificate for the release channel.",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_TLS_KEY_FILE",
    area: "Release lane",
    description: "On the worker: the private key of that certificate.",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_TLS_CA_FILE",
    area: "Release lane",
    description: "On the worker: the CA that signed the lane's certificate.",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_KEY",
    area: "Release lane",
    description:
      "On the main service or a worker: the request key itself, instead of `TURNTABLE_PUBLISH_CHANNEL_KEY_FILE` (for a host with no shell). Written at boot to a private 0600 file in a 0700 temporary directory and removed from the environment; never logged. Not with the `_FILE` form.",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_TLS_CERT_PEM",
    area: "Release lane",
    description:
      "On the main service: the client certificate as PEM text, instead of `_TLS_CERT_FILE`. Handled like `TURNTABLE_PUBLISH_CHANNEL_KEY`.",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_TLS_KEY_PEM",
    area: "Release lane",
    description:
      "On the main service: the private key of that certificate as PEM text, instead of `_TLS_KEY_FILE`.",
  },
  {
    name: "TURNTABLE_PUBLISH_CHANNEL_TLS_CA_PEM",
    area: "Release lane",
    description:
      "On the main service: the CA certificate that signed the lane's certificate, as PEM text, instead of `_TLS_CA_FILE`.",
  },
  {
    name: "TURNTABLE_PUBLISH_CONFIG_KEY",
    area: "Release lane",
    description:
      "On the main service: the lane's config key itself, instead of `TURNTABLE_PUBLISH_CONFIG_KEY_FILE`. Handled like `TURNTABLE_PUBLISH_CHANNEL_KEY`. See [Hosted](/hosted).",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_KEY_FILE",
    area: "Release lane",
    description:
      "On the lane: the request key shared with the worker. Needs the release proxy (`TURNTABLE_RELEASE_PROXY_PORT`).",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE",
    area: "Release lane",
    description:
      "On the lane: the key under which the main process may change the lane's configuration over the channel (pin, publish targets, lane secrets: the instance's `release_*` ops). A different file from the worker's key, which never opens it. Unset: the config endpoint is off and those ops are refused. See [Hosted setup (no shell)](/release-lane#hosted-setup-no-shell).",
  },
  {
    name: "TURNTABLE_PUBLISH_CONFIG_KEY_FILE",
    area: "Release lane",
    description:
      "On the main (API) process: the lane's config key (`TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE` on the lane), enabling the instance's `release_*` configuration ops. The channel is reached through `TURNTABLE_PUBLISH_CHANNEL_SOCKET` or `_URL` (same prefix). Never set it on a worker.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_SOCKET",
    area: "Release lane",
    default: "`<data dir>/channel.sock`",
    description: "On the lane: the unix socket the release channel listens on (mode 0600).",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TCP",
    area: "Release lane",
    description:
      "On the lane: listen on `host:port` with mutual TLS instead of the socket, for split hosts. Needs `_TLS_CERT_FILE`, `_TLS_KEY_FILE` and `_TLS_CA_FILE` (same prefix).",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TLS_CERT_FILE",
    area: "Release lane",
    description: "On the lane: its server certificate for the TCP channel.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TLS_KEY_FILE",
    area: "Release lane",
    description: "On the lane: the private key of that certificate.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TLS_CA_FILE",
    area: "Release lane",
    description: "On the lane: the CA that signs the worker's client certificate.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_KEY",
    area: "Release lane",
    description:
      "On the lane: the worker's request key itself, instead of `TURNTABLE_RELEASE_CHANNEL_KEY_FILE`. Removed from the environment at boot. Needs the release proxy.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY",
    area: "Release lane",
    description:
      "On the lane: the config key itself, instead of `TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE`. Removed from the environment at boot. With it set, the channel needs no release proxy: a lane that only takes configuration and approval questions runs without one.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_CLIENT_SHA256",
    area: "Release lane",
    description:
      "On the lane: the sha256 of the one client certificate the channel serves (hex, colons and case ignored). Without it, any client certificate the CA signed is served. Needs `TURNTABLE_RELEASE_CHANNEL_TCP`. See [Hosted](/hosted#4b-connect-the-two-services-the-config-channel).",
  },
  {
    name: "TURNTABLE_RELEASE_APPROVERS",
    area: "Release lane",
    description:
      'On the release service: a JSON list of approver keys the lane trusts, `{name, kind, public_key, public_key_sha256, credential_id?}` (optional `id`, `forge_login`, `alg`, `aaguid`, `attested`), as `turntable release approver export` prints them. Scope it per org with `{"<org slug>": [...]}`: a key pinned for one org cannot approve another org\'s release. Read at boot, authoritative, and not writable over the config channel. A key whose `public_key_sha256` is not the sha256 of its `public_key` stops the boot. A change bumps the config version. See [Hosted](/hosted#5b-pin-the-approvers-and-the-policy-in-the-release-service).',
  },
  {
    name: "TURNTABLE_RELEASE_APPROVAL_POLICY",
    area: "Release lane",
    description:
      'On the release service: the lane\'s approval policy as JSON `{required, author_may_approve, key_policy}` (`key_policy` is `any` or `hardware`, which also needs `presets` or `aaguids`). A one-person project uses `{"required":1,"author_may_approve":true}`. Scope it per org with `{"<org slug>": {...}}`. Replaces the policy in the lane\'s file. Only the per-org form accepts `{"required":0}` or `{"level":"auto"}`: that org\'s releases then need no human approval, each signing is audited as `auto` and notified, and `doctor` warns (`release_auto_approve`). Nothing else can set 0: the database policy and the lane\'s file keep a minimum of 1.',
  },
  {
    name: "TURNTABLE_RELEASE_REPO_PINS",
    area: "Release lane",
    description:
      'On the release service: JSON `{"<org slug>/<project slug>": "owner/name"}`, the repository the lane asks the forge about for each project. Written at boot. When set, it is the only source of repository pins: the config channel refuses the first pin.',
  },
  {
    name: "TURNTABLE_RELEASE_COSIGN_KEYS",
    area: "Release lane",
    description:
      'On the release service: JSON `{"<org slug>": {"<project slug>": [{name, public_key_pem, signs, output_name, format, manifest?, key_id?}]}}`, the co-signing keys pinned for a project (public PEM only; `key_id` is checked against the key). They win over a key of the same name in the lane\'s file, and neither the config channel nor the lane CLI can change or remove them. The channel also refuses to change or remove any existing co-signing key.',
  },
  {
    name: "TURNTABLE_RELEASE_SECRETS",
    area: "Release lane",
    description:
      'On the release service: lane publish secrets as JSON `{"<org slug>": {"<project slug>": {"<name>": {"value": "<value>", "hosts": ["registry.npmjs.org"]}}}}` (an npm or registry token), so they never pass through the main service. `hosts` is required: the hosts are fixed here at boot, and a publish target (which the main service sets) never widens them. A use of any other host is refused and audited by name. They win over a vault secret of the same name and the config channel cannot overwrite them. Removed from the environment at boot (the boot environment block `/proc/<pid>/environ` of the starting process still holds them, as with every release variable). `turntable doctor --roles release` lists the names, never the values.',
  },
  {
    name: "TURNTABLE_RELEASE_SECRET_<NAME>",
    area: "Release lane",
    description:
      "On the release service: one lane publish secret, for the secret NAME (case-insensitive, other characters as `_`; for the secret `NPM_TOKEN`, NAME is `NPM_TOKEN`). It needs `TURNTABLE_RELEASE_SECRET_<NAME>_HOSTS` (comma-separated hosts it may be sent to) and `TURNTABLE_RELEASE_SECRET_<NAME>_SCOPE` (`org` or `org/project`, the only projects that may use it); without either, the boot fails. Same rules as `TURNTABLE_RELEASE_SECRETS`.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TLS_CERT_PEM",
    area: "Release lane",
    description:
      "On the lane: its server certificate as PEM text, instead of `_TLS_CERT_FILE`. Written at boot to a private 0600 file in a 0700 temporary directory and removed from the environment; never logged.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TLS_KEY_PEM",
    area: "Release lane",
    description:
      "On the lane: the private key of that certificate as PEM text, instead of `_TLS_KEY_FILE`.",
  },
  {
    name: "TURNTABLE_RELEASE_CHANNEL_TLS_CA_PEM",
    area: "Release lane",
    description:
      "On the lane: the CA certificate that signs the main service's client certificate, as PEM text, instead of `_TLS_CA_FILE`.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_PORT",
    area: "Release lane",
    description:
      "On the lane: the port of its release proxy (`0` for any free port). Setting it turns the proxy on.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_BIND",
    area: "Release lane",
    default: "`127.0.0.1`",
    description: "On the lane: the interface the release proxy binds.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_ADVERTISE_HOST",
    area: "Release lane",
    description: "On the lane: how the worker's sandboxes name the release proxy.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_ADVERTISE_PORT",
    area: "Release lane",
    description: "On the lane: the port sandboxes are told, when it differs from the one bound.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_ADVERTISE_ADDRESSES",
    area: "Release lane",
    description:
      "On the lane: comma-separated stable addresses of the proxy, for a provider that filters by address.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_TLS_CERT_FILE",
    area: "Release lane",
    description:
      "On the lane: a certificate, to serve the release proxy over TLS on a public name.",
  },
  {
    name: "TURNTABLE_RELEASE_PROXY_TLS_KEY_FILE",
    area: "Release lane",
    description: "On the lane: the private key of that certificate.",
  },
  {
    name: "TURNTABLE_LOG_STORE",
    area: "Server",
    default: "disk",
    description:
      "Where job logs are stored, chosen once at setup: `disk` (append-only files under `TURNTABLE_LOG_DIR`, the default), `s3` (any S3-compatible bucket; the running attempt is spooled to disk and uploaded as one object when it ends), `clickhouse` (a ClickHouse service, over HTTP) or `sqlite` (the main database's `log_chunks`). `db` is still accepted for `sqlite`. Also the `log_store` setting (`log.store` in `turntable.toml`); the environment locks it. Read at boot. Logs still in `log_chunks` stay readable; copy them with `log_store_migrate`. See [Storage adapters](/storage-adapters).",
  },
  {
    name: "TURNTABLE_LOG_DIR",
    area: "Server",
    default: "logs under the data dir",
    description:
      "Directory of the `disk` log adapter (`<dir>/<org>/<project>/<attempt>.log` and a `.idx` index). In the Docker image this is `/data/logs` on the `/data` volume. Also the `log_dir` setting (`log.dir`). The server refuses to start when it is not writable.",
  },
  {
    name: "TURNTABLE_LOG_MAX_BYTES",
    area: "Server",
    default: "0",
    description:
      "Most bytes the `disk` log adapter keeps in total; when over, a sweeper removes the oldest finished attempts first and never a running one. `0` means no cap. Also the `log_max_bytes` setting (`log.max_bytes`).",
  },
  {
    name: "TURNTABLE_CLICKHOUSE_URL",
    area: "Server",
    default: "unset",
    description:
      "Base URL of the ClickHouse HTTP interface, for example `http://clickhouse.railway.internal:8123`. No credentials in the URL. Used when `TURNTABLE_LOG_STORE=clickhouse`.",
  },
  {
    name: "TURNTABLE_CLICKHOUSE_USER",
    area: "Server",
    default: "ClickHouse default user",
    description: "ClickHouse user, sent as a header.",
  },
  {
    name: "TURNTABLE_CLICKHOUSE_PASSWORD",
    area: "Server",
    default: "none",
    description: "ClickHouse password, sent as a header. Never logged.",
  },
  {
    name: "TURNTABLE_CLICKHOUSE_DATABASE",
    area: "Server",
    default: "ClickHouse default database",
    description:
      "Database that holds the `log_chunks` table. The server creates the table at boot when it is missing.",
  },
  {
    name: "TURNTABLE_LOG_RETENTION_DAYS",
    area: "Server",
    default: "30",
    description:
      "Days the `disk` and `s3` log adapters keep a finished attempt's log (1 to 36500); a sweeper deletes older ones and never a running attempt. Also the `log_retention_days` setting (`log.retention_days`, `instance_set_setting`). For `clickhouse` it is the chunk TTL, applied at boot, and defaults to 90 there.",
  },
  {
    name: "TURNTABLE_LOG_S3_ENDPOINT",
    area: "Server",
    default: "unset",
    description:
      "Base URL of the S3-compatible API for `TURNTABLE_LOG_STORE=s3`, for example `https://<account>.r2.cloudflarestorage.com` or `http://minio:9000`. Path-style requests. No credentials in the URL. Required for `s3`; the server writes and deletes a probe object at boot and refuses to start when that fails. Also the `log_s3_endpoint` setting (`log.s3.endpoint`).",
  },
  {
    name: "TURNTABLE_LOG_S3_BUCKET",
    area: "Server",
    default: "unset",
    description:
      "Name of the private bucket that holds the log objects. Required for `s3`. The server proxies every read; it never hands out presigned URLs. Also the `log_s3_bucket` setting (`log.s3.bucket`).",
  },
  {
    name: "TURNTABLE_LOG_S3_REGION",
    area: "Server",
    default: "auto",
    description:
      "Region used to sign requests to the log bucket. `auto` fits Cloudflare R2; use the real region (for example `eu-west-1`) for AWS S3. Also the `log_s3_region` setting (`log.s3.region`).",
  },
  {
    name: "TURNTABLE_LOG_S3_ACCESS_KEY_ID",
    area: "Server",
    default: "unset",
    description:
      "Access key id for the log bucket. Required for `s3`. Set it in the environment, never in a config file. Never logged.",
  },
  {
    name: "TURNTABLE_LOG_S3_SECRET_ACCESS_KEY",
    area: "Server",
    default: "unset",
    description:
      "Secret access key for the log bucket. Required for `s3`. Set it in the environment, never in a config file. Never logged.",
  },
  {
    name: "TURNTABLE_LOG_CACHE_MIB",
    area: "Server",
    default: "64",
    description:
      "Memory the `s3` log adapter keeps for decoded log members it just read (1 to 4096 MiB, least recently used out first).",
  },
  {
    name: "TURNTABLE_LOG_QUEUE_MIB",
    area: "Server",
    default: "64",
    description:
      "Memory the ClickHouse write queue may hold while the store is slow or down (1 to 4096 MiB). A chunk that does not fit is dropped and the attempt's log is marked incomplete.",
  },
  {
    name: "TURNTABLE_LOG_MIGRATE_DAYS",
    area: "Server",
    default: "14",
    description:
      "How many days back the `log_store_migrate` operation copies from the database into the log store (1 to 3650).",
  },
];

/**
 * Names that appear in the source but are not configuration an operator sets: constants, internal
 * markers between Turntable's own processes, and name prefixes.
 */
export const NOT_CONFIGURATION: readonly string[] = [
  "TURNTABLE_ACT_TARBALL", // a CI and test override for the act download: a local file checked against the pinned sha256
  "TURNTABLE_BUILD_VERSION", // replaced at compile time by scripts/build.ts
  "TURNTABLE_BUILD_TYPE", // a provenance constant
  "TURNTABLE_STEP_IO", // set by the step shim for the processes it starts
  "TURNTABLE_CHANGED_FILES", // set in each job: the changed-file list path (see compatibility docs)
  "TURNTABLE_CHANGED_FILES_STATUS", // set in each job: ok, truncated or unknown
  "TURNTABLE_RELEASE", // the prefix of the release lane variables
  "TURNTABLE_RELEASE_SECRET", // the prefix of the per-secret lane variables (TURNTABLE_RELEASE_SECRET_<NAME>)
  "TURNTABLE_CHECKOUT", // the prefix of the checkout variables
  "TURNTABLE_LANE_CHILD", // set by the supervisor on the release lane child it starts, never by an operator
  "TURNTABLE_LANE_WAIT_FOR_PARENT", // set by the supervisor on an isolated lane child: wait for the parent's `go`
  "TURNTABLE_LANE_SOCKET_GROUP", // set by the supervisor on an isolated lane child: group-writable channel socket
  "TURNTABLE_LANE_LAUNCHED", // set by the root launcher on the server it starts: the channel to the lane (socket and keys)
  "TURNTABLE_RELEASE_CHANNEL", // the prefix of the release channel variables
  "TURNTABLE_PUBLISH_CHANNEL", // the prefix of the publish channel variables
  "TURNTABLE_CI", // an example project var name in the `policy set --var` help text
  "TURNTABLE_TEST_BOOT_DELAY_MS", // the test harness: sleep after the lane starts, so a test can land its exit in the boot window
  "TURNTABLE_TEST_DB", // the test harness: run the suites against Postgres
  "TURNTABLE_TEST_PGLITE_ISOLATED", // the test harness
];
