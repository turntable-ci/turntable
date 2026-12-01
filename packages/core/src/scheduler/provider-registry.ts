// The provider registry (#906): the active compute provider rows, built and cached by name, so the
// scheduler can create each job's sandbox on its resolved provider and the reaper can scope to
// each row's own fleet. The `default` row is the provider the environment or TOML built at boot
// (locked); every other row is built here from its stored non-secret config and a vault credential
// that is read only to hand to the provider, never returned or logged.
import type { Provider } from "@turntable/provider-sdk";
import { InfraError, SpecError, TransientInfraError } from "@turntable/provider-sdk";
import type { Db } from "../db";
import { getOrgById } from "../db/repos/api";
import {
  getProject,
  DEFAULT_PROVIDER_NAME,
  getSandboxProvider,
  listSandboxProviders,
  upsertSandboxProvider,
  type SandboxProviderRow,
} from "../db/repos";
import type { SecretVault } from "../secrets/vault";
import { resolveSetting, type SettingsRuntime } from "../settings/resolve";
import { defaultProviderSetting, projectProviderSetting } from "../settings/definitions";
import { createProvider } from "./providers";

/** Kinds a runtime row may have: those with an adapter in this build. No code is loaded at runtime. */
export const ROW_KINDS = ["daytona", "docker"] as const;
export type RowKind = (typeof ROW_KINDS)[number];

/** A row name: short, lower case, and it becomes part of the row's fleet label. */
export const ROW_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const ROW_NAME_MAX = 20;

/** The config keys a runtime row may carry. Files, environment names and fleets are never allowed. */
const ROW_CONFIG_KEYS: Record<RowKind, readonly string[]> = {
  daytona: [
    "baseUrl",
    "target",
    "snapshot",
    "maxLive",
    "ttlSeconds",
    "capacityWaitSeconds",
    "createTimeoutSeconds",
    "quotaMode",
  ],
  docker: ["maxFileBytes", "runtime"],
};

export const isRowKind = (k: string): k is RowKind => (ROW_KINDS as readonly string[]).includes(k);

/** Throws an Error whose message says what is wrong; never echoes a credential (none is here). */
export function validateRowConfig(kind: RowKind, config: Record<string, unknown>): void {
  const allowed = ROW_CONFIG_KEYS[kind];
  const unknown = Object.keys(config).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new Error(
      `config key(s) not allowed for a runtime ${kind} provider: ${unknown.join(", ")} (allowed: ${allowed.join(", ")})`,
    );
  }
  const baseUrl = config.baseUrl;
  if (baseUrl !== undefined) {
    let u: URL | undefined;
    try {
      u = typeof baseUrl === "string" ? new URL(baseUrl) : undefined;
    } catch {
      u = undefined;
    }
    if (!u || u.protocol !== "https:" || u.username || u.password) {
      throw new Error("baseUrl must be an https URL with no credentials");
    }
  }
  if (
    config.runtime !== undefined &&
    !(typeof config.runtime === "string" && /^[a-z0-9-]{1,32}$/.test(config.runtime))
  ) {
    throw new Error("runtime must be a short runtime name such as runsc");
  }
}

/** The fleet label of a runtime row: its own, so a reaper listing never sees another row's sandboxes. */
export const rowFleet = (name: string): string => `turntable-${name}`;

const parseObject = (text: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};
export const rowConfig = (row: SandboxProviderRow): Record<string, unknown> =>
  parseObject(row.config);
export const rowLimits = (row: SandboxProviderRow): { max_live?: number; cpu_limit?: number } =>
  parseObject(row.limits) as { max_live?: number; cpu_limit?: number };

/** Builds a runtime row's provider. Pure: reads no file or variable, only what it is handed. */
export function buildRowProvider(
  name: string,
  kind: RowKind,
  config: Record<string, unknown>,
  credential: (() => Promise<string>) | undefined,
  limits: { max_live?: number; cpu_limit?: number },
  opts: { hosted?: boolean; log?: (m: string) => void } = {},
): Provider {
  validateRowConfig(kind, config);
  const needsKey = kind === "daytona";
  if (needsKey && !credential) throw new SpecError("this provider needs a credential");
  return createProvider(kind, config, {
    ...(opts.hosted ? { hosted: true } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    limits: () => ({ maxLive: limits.max_live, cpuLimit: limits.cpu_limit }),
    ...(needsKey && credential ? { row: { fleet: rowFleet(name), credential } } : {}),
  });
}

/** Test seam: the function that builds a runtime row's provider, for the ops and the registry. */
export const rowProviderFactory: { build: typeof buildRowProvider } = { build: buildRowProvider };

export type ProviderErrorClass = "auth" | "network" | "config" | "error";

/** An error class and nothing else: never the message, which could echo a vendor's reply. */
export function classifyProviderError(err: unknown): ProviderErrorClass {
  // By `name`, which the class sets on purpose: a minified build renames `constructor.name`.
  if (err instanceof Error && err.name === "DaytonaKeyRejectedError") return "auth";
  if (err instanceof SpecError) {
    return /key|credential/i.test(err.message) ? "auth" : "config";
  }
  if (err instanceof TransientInfraError) return "network";
  if (err instanceof InfraError) return "network";
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return "network";
  }
  return "error";
}

/**
 * Records the env or TOML provider as the locked `default` row, available to all. Only called on
 * a worker boot: no provider, no row. A drain an administrator made survives a restart.
 */
export async function upsertBootProvider(
  db: Db,
  kind: string,
  providerConfig: Record<string, unknown>,
): Promise<void> {
  const existing = await getSandboxProvider(db, DEFAULT_PROVIDER_NAME);
  await upsertSandboxProvider(db, {
    name: DEFAULT_PROVIDER_NAME,
    kind,
    authMethod: null,
    // Where a key lives (a file or variable name) is the deployment's own: never copied into a row.
    config: Object.fromEntries(
      Object.entries(providerConfig).filter(([k]) => k !== "apiKeyFile" && k !== "apiKeyEnv"),
    ),
    credentialRef: null,
    classes: {},
    limits: {},
    availableTo: "all",
    state: (existing?.state as "active" | "draining" | "disabled" | undefined) ?? "active",
    locked: true,
    createdBy: "boot",
  });
}

export const TEST_TIMEOUT_MS = 10_000;

/**
 * A read-only credential check: builds the provider from the draft and calls its health check
 * (a read), bounded to 10 s. Returns ok or an error class.
 */
export async function testProvider(
  build: () => Provider,
  timeoutMs: number = TEST_TIMEOUT_MS,
): Promise<{ ok: true } | { ok: false; error_class: ProviderErrorClass }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = build();
    await Promise.race([
      p.healthcheck(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
          timeoutMs,
        );
      }),
    ]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error_class: classifyProviderError(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type RouteResult = { ok: true; name: string } | { ok: false; reason: string };

export interface ProviderRegistryOptions {
  db: Db;
  vault?: SecretVault | undefined;
  /** The system org's id, where credentials live. */
  systemOrgId: () => Promise<string>;
  settings?: SettingsRuntime | undefined;
  hosted?: boolean;
  log?: (message: string) => void;
  /** Test seam: builds a runtime row's provider. Default: `buildRowProvider`. */
  build?: (row: SandboxProviderRow, credential: () => Promise<string>) => Provider;
}

type Entry = { provider: Provider; stamp: string; kind: string };

export class ProviderRegistry {
  readonly #o: ProviderRegistryOptions;
  readonly #entries = new Map<string, Entry>();
  #defaultKind: string | undefined;

  constructor(o: ProviderRegistryOptions) {
    this.#o = o;
  }

  /** The boot provider (env or TOML), served as the locked `default` row. */
  registerDefault(provider: Provider): void {
    this.#entries.set(DEFAULT_PROVIDER_NAME, { provider, stamp: "boot", kind: provider.info.name });
    this.#defaultKind = provider.info.name;
  }

  /**
   * The provider of a row, active or draining (a draining row still serves its running sandboxes).
   * An attempt recorded before rows existed carries the provider KIND (`daytona`); that is the
   * default row's provider. Synchronous: it serves what `sync` last built.
   */
  get(name: string): Provider | undefined {
    const e = this.#entries.get(name);
    if (e) return e.provider;
    if (name === this.#defaultKind) return this.#entries.get(DEFAULT_PROVIDER_NAME)?.provider;
    return undefined;
  }

  /** The kind of the row an attempt runs on (the default row's is the boot provider's kind). */
  kindOf(name: string): string | undefined {
    return this.#entries.get(this.rowName(name))?.kind;
  }

  /** The row an attempt's recorded provider names: a pre-rows kind name (`daytona`) is `default`. */
  rowName(name: string): string {
    if (this.#entries.has(name)) return name;
    return name === this.#defaultKind ? DEFAULT_PROVIDER_NAME : name;
  }

  /** Builds or rebuilds the provider of every non-disabled row; drops disabled and removed ones. */
  async sync(): Promise<string[]> {
    const rows = await listSandboxProviders(this.#o.db);
    const names = new Set<string>();
    for (const row of rows) {
      if (row.name === DEFAULT_PROVIDER_NAME) {
        names.add(row.name);
        continue;
      }
      if (row.state === "disabled") continue;
      await this.#ensure(row);
      if (this.#entries.has(row.name)) names.add(row.name);
    }
    for (const k of [...this.#entries.keys()]) {
      if (k !== DEFAULT_PROVIDER_NAME && !names.has(k)) this.#entries.delete(k);
    }
    return [...names];
  }

  async #ensure(row: SandboxProviderRow): Promise<void> {
    // What the provider is built from, not `updatedAt`: a drain or resume changes the state only,
    // and must not throw away the live provider (its created set, reservations and create gate).
    const stamp = JSON.stringify([
      row.kind,
      row.authMethod,
      row.config,
      row.limits,
      row.credentialRef,
    ]);
    const cur = this.#entries.get(row.name);
    if (cur?.stamp === stamp) return;
    const vault = this.#o.vault;
    const credential = async (): Promise<string> => {
      if (!vault) throw new SpecError("no master key: the credential cannot be read");
      const v = await vault.readProviderCredential(await this.#o.systemOrgId(), row.name);
      if (!v) throw new SpecError("the provider's credential is missing");
      return v;
    };
    try {
      const provider = this.#o.build
        ? this.#o.build(row, credential)
        : rowProviderFactory.build(
            row.name,
            row.kind as RowKind,
            rowConfig(row),
            row.kind === "daytona" ? credential : undefined,
            rowLimits(row),
            {
              ...(this.#o.hosted ? { hosted: true } : {}),
              ...(this.#o.log ? { log: this.#o.log } : {}),
            },
          );
      this.#entries.set(row.name, { provider, stamp, kind: row.kind });
    } catch (err) {
      // A row that cannot be built serves nothing; it never takes the others down.
      this.#entries.delete(row.name);
      this.#o.log?.(`provider ${row.name} is not usable (${classifyProviderError(err)})`);
    }
  }

  /** The names the reaper scopes to: every row that may still hold sandboxes. */
  async names(): Promise<string[]> {
    return this.sync();
  }

  /**
   * Picks the row a NEW sandbox is created on, from the database at this moment, so a drain takes
   * effect at once: the instance default (`default_provider`, else `default`), which must be
   * active. A draining, disabled or missing row fails closed with a reason.
   */
  async route(scope?: { orgId: string; projectId: string }): Promise<RouteResult> {
    let name = DEFAULT_PROVIDER_NAME;
    if (this.#o.settings) {
      const r = await resolveSetting(this.#o.settings, this.#o.db, defaultProviderSetting.key);
      if (typeof r.value === "string" && r.value !== "") name = r.value;
      if (scope) {
        // A project's own choice wins over the instance default; empty means no choice.
        const org = await getOrgById(this.#o.db, scope.orgId);
        const project = await getProject(this.#o.db, scope, scope.projectId);
        const p = await resolveSetting(this.#o.settings, this.#o.db, projectProviderSetting.key, {
          orgId: scope.orgId,
          projectId: scope.projectId,
          ...(org ? { orgSlug: org.slug } : {}),
          ...(project ? { projectSlug: project.slug } : {}),
        });
        if (typeof p.value === "string" && p.value !== "") name = p.value;
      }
    }
    const row = await getSandboxProvider(this.#o.db, name);
    if (!row) return { ok: false, reason: `provider ${name} does not exist` };
    if (row.state !== "active") {
      return {
        ok: false,
        reason: `provider ${name} is ${row.state}: no new sandboxes are created on it`,
      };
    }
    if (name !== DEFAULT_PROVIDER_NAME) {
      await this.#ensure(row);
      if (!this.#entries.has(name)) {
        return { ok: false, reason: `provider ${name} is not usable` };
      }
    } else if (!this.#entries.has(name)) {
      return { ok: false, reason: `provider ${name} is not running on this worker` };
    }
    return { ok: true, name };
  }
}
