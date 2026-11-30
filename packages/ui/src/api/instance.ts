// The instance-administrator client: one method per instance operation, over REST only
// (`/api/v1/instance/*`). It holds the `tti_` token and nothing else; the org client never sees it
// and this one never sees an org token. Every refusal is thrown with the server's own message.
import { getInstanceToken, disconnectInstance } from "@/lib/instance-auth";
import { getSession, sessionEnded } from "@/lib/session";
import { versionAwareFetch } from "@/lib/build-version";
import { signWithPasskey } from "@/lib/webauthn";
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
  state: "healthy" | "degraded" | "unknown";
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
    name: "max_live" | "cpu_limit";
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

export interface InstanceApi {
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
  /**
   * True when the page holds a GitHub web session whose login is on `instance_admin_logins`
   * (#902): with no token, calls then carry the session cookie. Writes need a passkey step-up.
   */
  session?: () => boolean;
  /** Slugs of the orgs the session belongs to: where a passkey for a step-up may be enrolled. */
  passkeyOrgs?: () => string[];
  /** The passkey ceremony; the browser's by default (a test injects one). */
  sign?: typeof signWithPasskey;
  /** Called on a 401: the token or session is not accepted. */
  onUnauthenticated?: () => void;
  fetch?: typeof fetch;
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
    const viaSession = !token && options.session?.() === true;
    if (!token && !viaSession)
      throw new ApiError(401, "unauthenticated", "Not signed in as instance administrator");
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      credentials: viaSession ? "same-origin" : "omit",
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

  /** A passkey confirmation for one instance write, from the first org of the session holding a passkey. */
  async function confirmWrite(
    action: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    for (const passkeyOrg of options.passkeyOrgs?.() ?? []) {
      let c: {
        step_up_id: string;
        challenge: string;
        rp_id: string;
        passkeys: { approver: string; passkey_id: string }[];
      };
      try {
        c = await call("POST", "/step-up", { action, input, passkey_org: passkeyOrg });
      } catch (e) {
        // No passkey in this org: try the next one.
        if (e instanceof ApiError && e.status === 409) continue;
        throw e;
      }
      const key = c.passkeys[0];
      if (!key) continue;
      const sig = await (options.sign ?? signWithPasskey)({
        challenge: c.challenge,
        rpId: c.rp_id,
        passkeyId: key.passkey_id,
      });
      return {
        id: c.step_up_id,
        approver: key.approver,
        signature: {
          credential_id: sig.credential_id,
          client_data_json: sig.client_data_json,
          authenticator_data: sig.authenticator_data,
          signature: sig.signature,
        },
      };
    }
    throw new ApiError(
      409,
      "conflict",
      "No passkey of yours is enrolled in any of your orgs to confirm this change.",
    );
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

  return {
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
        state: "healthy" | "degraded" | "unknown";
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
            name: "max_live" | "cpu_limit";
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
      const body = { key, ...(unset ? { unset: true } : { value }) };
      // A session (no token) confirms each write with a passkey for exactly this request (#902).
      const stepUp = options.token() ? undefined : await confirmWrite("instance_set_setting", body);
      return mapSetting(
        await call<WireSetting>("POST", "/settings", {
          ...body,
          ...(stepUp ? { step_up: stepUp } : {}),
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
    session: () => {
      const s = getSession();
      return s.status === "signed-in" && s.instanceAdmin;
    },
    passkeyOrgs: () => getSession().orgs.map((o) => o.slug),
    onUnauthenticated: () => {
      if (getInstanceToken())
        disconnectInstance("The server did not accept the instance token. Sign in again.");
      else sessionEnded();
    },
  });
  return shared;
}
