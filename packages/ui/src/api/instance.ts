// The instance-administrator client: one method per instance operation, over REST only
// (`/api/v1/instance/*`). It holds the `tti_` token and nothing else; the org client never sees it
// and this one never sees an org token. Every refusal is thrown with the server's own message.
import { getInstanceToken, disconnectInstance } from "@/lib/instance-auth";
import { versionAwareFetch } from "@/lib/build-version";
import { ApiError, mapSetting } from "./http-adapter";
import type { OrgQuotas, Setting } from "./types";
import type { WireError, WireQuotas, WireSetting } from "./wire";

export type InstanceWhoami = { id: string; name: string; expiresAt: number | null };
/** What the sandbox limits allow together (#661). */
export type EffectiveConcurrency = {
  value: number;
  boundedBy: string;
  orgCap: number;
  cpuLimit: number;
  note: string;
};
export type InstanceOrg = { slug: string; name: string };
export type QuotaPatch = {
  maxConcurrent?: number | null;
  maxRunsPerHour?: number | null;
  maxSandboxMinutesPerDay?: number | null;
  maxLogBytes?: number | null;
  maxStoredBytes?: number | null;
};
export type ProjectSettings = {
  project: string;
  sandboxSnapshot: string | null;
  maxConcurrent: number | null;
  untrustedRunApproval: string;
};
export type ProjectPatch = {
  sandboxSnapshot?: string | null;
  maxConcurrent?: number | null;
};
/** The instance's outbound network state (#698). Times are epoch ms. */
export type NetworkStatus = {
  state: "healthy" | "degraded" | "gave_up" | "unknown";
  since: number | null;
  windows: { start: number; end: number | null }[];
  consecutiveFailures: number;
  targets: {
    target: string;
    ok: boolean;
    dnsMs: number | null;
    httpMs: number | null;
    error: string | null;
  }[];
};
export type AuthFieldInfo = {
  name: string;
  env: string | null;
  sensitive: boolean;
  required: boolean;
  description: string;
  state: "set" | "missing";
};
export type AuthMethodInfo = {
  id: string;
  kind: string;
  label: string;
  default: boolean;
  docsUrl: string;
  fields: AuthFieldInfo[];
};
/** One compute provider (#866). Never carries a secret: each auth input is only set or missing. */
export type ProviderInfo = {
  /** The provider kind, which is its berth id. */
  kind: string;
  name: string;
  website: string | null;
  docsUrl: string | null;
  pricingUrl: string | null;
  description: string | null;
  authMethods: AuthMethodInfo[];
  isolation: string;
  classes: { class: string; snapshot: string | null; image: string | null }[];
  configSource: "env" | "toml" | "file";
  locked: boolean;
  limits: {
    name: "max_live" | "cpu_limit" | "create_concurrency";
    settingKey: string;
    value: number;
    source: string;
    locked: boolean;
  }[];
  authRequired: boolean;
  authState: "set" | "missing";
  liveSandboxes: number | null;
  health:
    | { state: "ok"; at: number | null }
    | { state: "error"; at: number | null; errorClass: string }
    | { state: "unknown" };
};
export type CreatedProject = { org: string; project: string; id: string; name: string };
export type BackupResult = { path: string; sizeBytes: number; sha256: string };
export type RotatedToken = { id: string; secret: string; expiresAt: number; revokedId: string };

/**
 * A provider row managed at runtime (#906). The credential is only `set`, `missing` or
 * `not_needed`: the API never returns it, and this type has no field that could hold it.
 */
export type ProviderRow = {
  name: string;
  kind: string;
  state: "active" | "draining" | "disabled";
  /** True for the row the environment or TOML defines: read only here. */
  locked: boolean;
  authState: "set" | "missing" | "not_needed";
  config: Record<string, unknown>;
  limits: { maxLive?: number; cpuLimit?: number };
  availableTo: string;
  liveSandboxes: number;
};
export type ProviderPut = {
  name: string;
  kind: string;
  config: Record<string, unknown>;
  /** Write-only. Blank on an edit keeps the stored one. */
  credential?: string;
  limits?: { maxLive?: number; cpuLimit?: number };
};
export type ProviderTestResult = {
  ok: boolean;
  errorClass?: "auth" | "network" | "config" | "error";
};

/** One feedback note (#732). `text` is untrusted: render it through `sanitize`. */
export type FeedbackStatus = "new" | "triaged" | "dismissed";
export type FeedbackEntry = {
  id: string;
  org: string;
  kind: string;
  text: string;
  status: FeedbackStatus;
  runId: string | null;
  jobId: string | null;
  principal: string;
  triageNote: string | null;
  createdAt: number | null;
};

export interface InstanceApi {
  listFeedback(args?: { status?: FeedbackStatus }): Promise<FeedbackEntry[]>;
  triageFeedback(args: { id: string; status: FeedbackStatus }): Promise<FeedbackEntry>;
  listProviderRows(): Promise<ProviderRow[]>;
  putProvider(args: ProviderPut): Promise<ProviderRow>;
  testProvider(name: string): Promise<ProviderTestResult>;
  drainProvider(args: { name: string; resume?: boolean }): Promise<ProviderRow>;
  removeProvider(name: string): Promise<void>;
  whoami(): Promise<InstanceWhoami>;
  listOrgs(): Promise<InstanceOrg[]>;
  networkStatus(): Promise<NetworkStatus>;
  listProviders(): Promise<ProviderInfo[]>;
  listSettings(): Promise<Setting[]>;
  sandboxLimits(): Promise<EffectiveConcurrency>;
  setSetting(args: { key: string; value?: unknown; unset?: boolean }): Promise<Setting>;
  setQuotas(args: { org: string; patch: QuotaPatch }): Promise<OrgQuotas>;
  createProject(args: { org: string; slug: string; name: string }): Promise<CreatedProject>;
  setProjectSettings(args: {
    org: string;
    project: string;
    patch: ProjectPatch;
  }): Promise<ProjectSettings>;
  dbBackup(): Promise<BackupResult>;
  rotateToken(): Promise<RotatedToken>;
}

export type InstanceApiOptions = {
  baseUrl?: string;
  /** The `tti_` token, read per request so it is never captured. */
  token: () => string | null;
  /** Called on a 401: the token is not accepted. */
  onUnauthenticated?: () => void;
  fetch?: typeof fetch;
};

type WireFeedback = {
  id: string;
  org: string;
  kind: string;
  text: string;
  status: FeedbackStatus;
  run_id: string | null;
  job_id: string | null;
  principal_kind: string;
  principal_id: string;
  triage_note: string | null;
  created_at: string;
};

const ms = (iso: string | null): number | null => {
  if (iso === null) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

export function createInstanceApi(options: InstanceApiOptions): InstanceApi {
  const doFetch = options.fetch ?? versionAwareFetch;
  const base = `${options.baseUrl ?? ""}/api/v1/instance`;

  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const token = options.token();
    if (!token)
      throw new ApiError(401, "unauthenticated", "Not signed in as instance administrator");
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!res.ok) {
      let code = "internal";
      let message = `Request failed (${res.status})`;
      try {
        const e = (await res.json()) as WireError;
        code = e.error.code;
        message = e.error.message;
      } catch {
        // not JSON; keep the generic message
      }
      if (res.status === 401) options.onUnauthenticated?.();
      throw new ApiError(res.status, code, message);
    }
    return (await res.json()) as T;
  }

  const quotasOf = (w: WireQuotas): OrgQuotas => ({
    limits: {
      maxConcurrent: w.limits.max_concurrent,
      maxRunsPerHour: w.limits.max_runs_per_hour,
      maxSandboxMinutesPerDay: w.limits.max_sandbox_minutes_per_day,
      maxLogBytes: w.limits.max_log_bytes,
      maxStoredBytes: w.limits.max_stored_bytes,
    },
    usage: w.usage,
  });

  type WireRow = {
    name: string;
    kind: string;
    state: ProviderRow["state"];
    locked: boolean;
    auth_state: ProviderRow["authState"];
    config: Record<string, unknown>;
    limits: { max_live?: number; cpu_limit?: number };
    available_to: string;
    live_sandboxes: number;
  };
  const rowOf = (r: WireRow): ProviderRow => ({
    name: r.name,
    kind: r.kind,
    state: r.state,
    locked: r.locked,
    authState: r.auth_state,
    config: r.config,
    limits: {
      ...(r.limits.max_live !== undefined ? { maxLive: r.limits.max_live } : {}),
      ...(r.limits.cpu_limit !== undefined ? { cpuLimit: r.limits.cpu_limit } : {}),
    },
    availableTo: r.available_to,
    liveSandboxes: r.live_sandboxes,
  });

  const mapFeedback = (w: WireFeedback): FeedbackEntry => ({
    id: w.id,
    org: w.org,
    kind: w.kind,
    text: w.text,
    status: w.status,
    runId: w.run_id,
    jobId: w.job_id,
    principal: `${w.principal_kind}:${w.principal_id}`,
    triageNote: w.triage_note,
    createdAt: ms(w.created_at),
  });
  return {
    async listFeedback(args) {
      const q = args?.status ? `?status=${args.status}&limit=100` : "?limit=100";
      const r = await call<{ entries: WireFeedback[] }>("GET", `/feedback${q}`);
      return r.entries.map(mapFeedback);
    },
    async triageFeedback({ id, status }) {
      return mapFeedback(await call<WireFeedback>("POST", "/feedback/triage", { id, status }));
    },
    async listProviderRows() {
      const w = await call<{ rows?: WireRow[] }>("GET", "/providers");
      return (w.rows ?? []).map(rowOf);
    },
    async putProvider(a) {
      const w = await call<{ provider: WireRow }>("POST", "/providers/put", {
        name: a.name,
        kind: a.kind,
        config: a.config,
        ...(a.credential ? { credential: a.credential } : {}),
        ...(a.limits && Object.keys(a.limits).length > 0
          ? {
              limits: {
                ...(a.limits.maxLive !== undefined ? { max_live: a.limits.maxLive } : {}),
                ...(a.limits.cpuLimit !== undefined ? { cpu_limit: a.limits.cpuLimit } : {}),
              },
            }
          : {}),
      });
      return rowOf(w.provider);
    },
    async testProvider(name) {
      const w = await call<{ ok: boolean; error_class?: ProviderTestResult["errorClass"] }>(
        "POST",
        "/providers/test",
        { name },
      );
      return { ok: w.ok, ...(w.error_class ? { errorClass: w.error_class } : {}) };
    },
    async drainProvider({ name, resume }) {
      const w = await call<{ provider: WireRow }>("POST", "/providers/drain", {
        name,
        ...(resume ? { resume: true } : {}),
      });
      return rowOf(w.provider);
    },
    async removeProvider(name) {
      await call("POST", "/providers/remove", { name });
    },
    async whoami() {
      const w = await call<{ id: string; name: string; expires_at: string | null }>(
        "GET",
        "/whoami",
      );
      return { id: w.id, name: w.name, expiresAt: ms(w.expires_at) };
    },
    async listOrgs() {
      return (await call<{ orgs: InstanceOrg[] }>("GET", "/orgs")).orgs;
    },
    async networkStatus() {
      const w = await call<{
        state: "healthy" | "degraded" | "gave_up" | "unknown";
        since: string | null;
        windows: { start: string; end: string | null }[];
        consecutive_failures: number;
        targets: {
          target: string;
          ok: boolean;
          dns_ms: number | null;
          http_ms: number | null;
          error: string | null;
        }[];
      }>("GET", "/network");
      return {
        state: w.state,
        since: ms(w.since),
        windows: w.windows.map((x) => ({ start: ms(x.start) ?? 0, end: ms(x.end) })),
        consecutiveFailures: w.consecutive_failures,
        targets: w.targets.map((x) => ({
          target: x.target,
          ok: x.ok,
          dnsMs: x.dns_ms,
          httpMs: x.http_ms,
          error: x.error,
        })),
      };
    },
    async listProviders() {
      const w = await call<{
        providers: {
          kind: string;
          name: string;
          website: string | null;
          docs_url: string | null;
          pricing_url: string | null;
          description: string | null;
          auth_methods: {
            id: string;
            kind: string;
            label: string;
            default: boolean;
            docs_url: string;
            fields: AuthFieldInfo[];
          }[];
          isolation: string;
          classes: ProviderInfo["classes"];
          config_source: ProviderInfo["configSource"];
          locked: boolean;
          limits: {
            name: "max_live" | "cpu_limit" | "create_concurrency";
            setting_key: string;
            value: number;
            source: string;
            locked: boolean;
          }[];
          auth_required: boolean;
          auth_state: "set" | "missing";
          live_sandboxes: number | null;
          health:
            | { state: "ok"; at: string }
            | { state: "error"; at: string; error_class: string }
            | { state: "unknown" };
        }[];
      }>("GET", "/providers");
      return w.providers.map((p) => ({
        kind: p.kind,
        name: p.name,
        website: p.website,
        docsUrl: p.docs_url,
        pricingUrl: p.pricing_url,
        description: p.description,
        authMethods: p.auth_methods.map((m) => ({
          id: m.id,
          kind: m.kind,
          label: m.label,
          default: m.default,
          docsUrl: m.docs_url,
          fields: m.fields,
        })),
        isolation: p.isolation,
        classes: p.classes,
        configSource: p.config_source,
        locked: p.locked,
        limits: p.limits.map((l) => ({
          name: l.name,
          settingKey: l.setting_key,
          value: l.value,
          source: l.source,
          locked: l.locked,
        })),
        authRequired: p.auth_required,
        authState: p.auth_state,
        liveSandboxes: p.live_sandboxes,
        health:
          p.health.state === "unknown"
            ? p.health
            : p.health.state === "ok"
              ? { state: "ok" as const, at: ms(p.health.at) }
              : {
                  state: "error" as const,
                  at: ms(p.health.at),
                  errorClass: p.health.error_class,
                },
      }));
    },
    async listSettings() {
      const w = await call<{ settings: WireSetting[] }>("GET", "/settings");
      return w.settings.map(mapSetting);
    },
    async sandboxLimits() {
      const w = await call<{
        effective_concurrency: {
          value: number;
          bounded_by: string;
          org_cap: number;
          cpu_limit: number;
          note: string;
        };
      }>("GET", "/sandbox-limits");
      const e = w.effective_concurrency;
      return {
        value: e.value,
        boundedBy: e.bounded_by,
        orgCap: e.org_cap,
        cpuLimit: e.cpu_limit,
        note: e.note,
      };
    },
    async setSetting({ key, value, unset }) {
      return mapSetting(
        await call<WireSetting>("POST", "/settings", {
          key,
          ...(unset ? { unset: true } : { value }),
        }),
      );
    },
    async setQuotas({ org, patch }) {
      return quotasOf(
        await call<WireQuotas>("POST", "/quotas", {
          target_org: org,
          ...(patch.maxConcurrent !== undefined ? { max_concurrent: patch.maxConcurrent } : {}),
          ...(patch.maxRunsPerHour !== undefined
            ? { max_runs_per_hour: patch.maxRunsPerHour }
            : {}),
          ...(patch.maxSandboxMinutesPerDay !== undefined
            ? { max_sandbox_minutes_per_day: patch.maxSandboxMinutesPerDay }
            : {}),
          ...(patch.maxLogBytes !== undefined ? { max_log_bytes: patch.maxLogBytes } : {}),
          ...(patch.maxStoredBytes !== undefined ? { max_stored_bytes: patch.maxStoredBytes } : {}),
        }),
      );
    },
    async createProject({ org, slug, name }) {
      return call<CreatedProject>("POST", "/projects", { target_org: org, slug, name });
    },
    async setProjectSettings({ org, project, patch }) {
      const w = await call<{
        project: string;
        sandbox_snapshot: string | null;
        max_concurrent: number | null;
        untrusted_run_approval: string;
      }>("POST", "/project-settings", {
        target_org: org,
        target_project: project,
        ...(patch.sandboxSnapshot !== undefined ? { sandbox_snapshot: patch.sandboxSnapshot } : {}),
        ...(patch.maxConcurrent !== undefined ? { max_concurrent: patch.maxConcurrent } : {}),
      });
      return {
        project: w.project,
        sandboxSnapshot: w.sandbox_snapshot,
        maxConcurrent: w.max_concurrent,
        untrustedRunApproval: w.untrusted_run_approval,
      };
    },
    async dbBackup() {
      const w = await call<{ path: string; size_bytes: number; sha256: string }>(
        "POST",
        "/db-backup",
        {},
      );
      // Path, size and sha256 only: the file is never offered for download.
      return { path: w.path, sizeBytes: w.size_bytes, sha256: w.sha256 };
    },
    async rotateToken() {
      const w = await call<{
        id: string;
        secret: string;
        expires_at: string;
        revoked_id: string;
      }>("POST", "/tokens/rotate", {});
      return {
        id: w.id,
        secret: w.secret,
        expiresAt: ms(w.expires_at) ?? 0,
        revokedId: w.revoked_id,
      };
    },
  };
}

let shared: InstanceApi | null = null;

/** The client the instance pages use, wired to the instance token store. */
export function getInstanceApi(): InstanceApi {
  shared ??= createInstanceApi({
    token: getInstanceToken,
    onUnauthenticated: () =>
      disconnectInstance("The server did not accept the instance token. Sign in again."),
  });
  return shared;
}
