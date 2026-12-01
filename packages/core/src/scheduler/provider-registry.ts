// The provider registry (#906): the active compute provider rows, built and cached by name, so the
// scheduler can create each job's sandbox on its resolved provider and the reaper can scope to
// each row's own fleet. The `default` row is the provider the environment or TOML built at boot
// (locked); every other row is built here from its stored non-secret config and a vault credential
// that is read only to hand to the provider, never returned or logged.
import type { Provider } from "@turntable/provider-sdk";
import {
  InfraError,
  isolationAtLeast,
  SpecError,
  TransientInfraError,
} from "@turntable/provider-sdk";
import { HARD_MAX_LIVE } from "@turntable/provider-daytona";
import { createHash } from "node:crypto";
import type { Db } from "../db";
import { getOrgById } from "../db/repos/api";
import {
  getProject,
  DEFAULT_PROVIDER_NAME,
  type Job,
  type Run,
  getSandboxProvider,
  listSandboxProviders,
  providerKey,
  upsertSandboxProvider,
  type SandboxProviderRow,
} from "../db/repos";
import { egressDecision, egressForRun } from "./egress";
import { requiredIsolation, trustOf } from "./isolation";
import type { SecretVault } from "../secrets/vault";
import { resolveSetting, type SettingsRuntime } from "../settings/resolve";
import {
  defaultProviderSetting,
  orgProviderSetting,
  placementEnabledSetting,
  placementPolicySetting,
  projectProviderSetting,
} from "../settings/definitions";
import { PLACEMENT_POLICIES, placeJob, type PlacementCandidate } from "./placement";
import { recordPlacement } from "./placement-record";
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

/**
 * The kinds an org may connect. A kind that runs on the instance's own host (Docker) is never an
 * org's to add: only a hosted provider reached with the org's own credential.
 */
export const ORG_ROW_KINDS = ["daytona"] as const;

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
    config.maxLive !== undefined &&
    !(
      Number.isInteger(config.maxLive) &&
      (config.maxLive as number) >= 1 &&
      (config.maxLive as number) <= HARD_MAX_LIVE
    )
  ) {
    throw new Error(`maxLive must be a whole number from 1 to ${HARD_MAX_LIVE}`);
  }
  if (
    config.runtime !== undefined &&
    !(typeof config.runtime === "string" && /^[a-z0-9-]{1,32}$/.test(config.runtime))
  ) {
    throw new Error("runtime must be a short runtime name such as runsc");
  }
}

/**
 * An org row's config: the instance rules, and no `baseUrl`. The org's key goes to the provider's
 * own host only, never to an address an org names, so the controller makes no request to one.
 */
export function validateOrgRowConfig(kind: RowKind, config: Record<string, unknown>): void {
  if (config.baseUrl !== undefined) {
    throw new Error("baseUrl is not allowed for an org's own provider");
  }
  validateRowConfig(kind, config);
}

/** The fleet label of a runtime row: its own, so a reaper listing never sees another row's sandboxes. */
export const rowFleet = (key: string): string =>
  // An org's own row (`org.<id>.<name>`) gets a short fleet of its own: a fleet name is at most 30.
  key.startsWith("org.")
    ? `turntable-o${createHash("sha256").update(key).digest("hex").slice(0, 12)}`
    : `turntable-${key}`;

/** Whether an instance row's `available_to` (`all`, `none` or a JSON array of org slugs) includes an org. */
export function availableToOrg(availableTo: string, orgSlug: string): boolean {
  if (availableTo === "all") return true;
  if (availableTo === "none" || availableTo === "") return false;
  try {
    const v = JSON.parse(availableTo) as unknown;
    return Array.isArray(v) && v.includes(orgSlug);
  } catch {
    return false;
  }
}

export type ProviderUse =
  { ok: true; row: SandboxProviderRow; own: boolean } | { ok: false; reason: string };

/**
 * Which row `name` means for an org: its own row first, else an instance row that is available to
 * the org and that the org has not opted out of. Never another org's row. This is the one rule the
 * routing, the project and org choice and `providers_list` all share.
 */
export async function providerForOrg(
  db: Db,
  org: { id: string; slug: string },
  name: string,
): Promise<ProviderUse> {
  const mine = await getSandboxProvider(db, name, org.id);
  if (mine && !mine.optOut) return { ok: true, row: mine, own: true };
  const inst = await getSandboxProvider(db, name);
  if (!inst || mine?.optOut || !availableToOrg(inst.availableTo, org.slug)) {
    return { ok: false, reason: `provider ${name} is not available to this org` };
  }
  return { ok: true, row: inst, own: false };
}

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
  #isolationOverride = false;

  constructor(o: ProviderRegistryOptions) {
    this.#o = o;
  }

  /** An audited `--isolation-override` is on: the route does not refuse a weaker provider. */
  allowWeakerIsolation(): void {
    this.#isolationOverride = true;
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
      if (row.optOut) continue;
      const key = providerKey(row);
      if (key === DEFAULT_PROVIDER_NAME) {
        names.add(key);
        continue;
      }
      if (row.state === "disabled") continue;
      await this.#ensure(row);
      if (this.#entries.has(key)) names.add(key);
    }
    for (const k of [...this.#entries.keys()]) {
      if (k !== DEFAULT_PROVIDER_NAME && !names.has(k)) this.#entries.delete(k);
    }
    return [...names];
  }

  async #ensure(row: SandboxProviderRow): Promise<void> {
    const key = providerKey(row);
    // What the provider is built from, not `updatedAt`: a drain or resume changes the state only,
    // and must not throw away the live provider (its created set, reservations and create gate).
    const stamp = JSON.stringify([
      row.kind,
      row.authMethod,
      row.config,
      row.limits,
      row.credentialRef,
    ]);
    const cur = this.#entries.get(key);
    if (cur?.stamp === stamp) return;
    const vault = this.#o.vault;
    const credential = async (): Promise<string> => {
      if (!vault) throw new SpecError("no master key: the credential cannot be read");
      // An org's own row keeps its credential in that org's provider-only scope; an instance
      // row's is in the system org's.
      const v = await vault.readProviderCredential(
        row.orgId ?? (await this.#o.systemOrgId()),
        row.name,
      );
      if (!v) throw new SpecError("the provider's credential is missing");
      return v;
    };
    try {
      const provider = this.#o.build
        ? this.#o.build(row, credential)
        : rowProviderFactory.build(
            key,
            row.kind as RowKind,
            rowConfig(row),
            row.kind === "daytona" ? credential : undefined,
            rowLimits(row),
            {
              ...(this.#o.hosted ? { hosted: true } : {}),
              ...(this.#o.log ? { log: this.#o.log } : {}),
            },
          );
      this.#entries.set(key, { provider, stamp, kind: row.kind });
    } catch (err) {
      // A row that cannot be built serves nothing; it never takes the others down.
      this.#entries.delete(key);
      this.#o.log?.(`provider ${key} is not usable (${classifyProviderError(err)})`);
    }
  }

  /** The names the reaper scopes to: every row that may still hold sandboxes. */
  async names(): Promise<string[]> {
    return this.sync();
  }

  /**
   * Placement (#744), when the org turned it on: every active row the org can use is a candidate,
   * the hard filters (OS, isolation floor, egress enforcement) drop the unfit, and the org's
   * policy ranks the rest. Returns undefined when placement is off. The choice and every
   * candidate's score or rejection go to the audit chain. No fit means a refusal, never a fallback.
   */
  async #place(
    org: { id: string; slug: string },
    scope: { orgId: string; projectId: string },
    job: { job: Job; run: Run },
    preferred: string,
  ): Promise<{ ok: true; row: SandboxProviderRow } | { ok: false; reason: string } | undefined> {
    const settings = this.#o.settings!;
    const subject = { orgId: org.id, orgSlug: org.slug };
    const on = await resolveSetting(settings, this.#o.db, placementEnabledSetting.key, subject);
    if (on.value !== true) return undefined;
    const pol = await resolveSetting(settings, this.#o.db, placementPolicySetting.key, subject);
    const policy = PLACEMENT_POLICIES.find((p) => p === pol.value) ?? "balanced";
    const rows = new Map<string, SandboxProviderRow>();
    const candidates: PlacementCandidate[] = [];
    for (const r of await listSandboxProviders(this.#o.db)) {
      if (r.optOut || r.state !== "active") continue;
      if (r.orgId !== null && r.orgId !== org.id) continue;
      if (r.orgId === null && !availableToOrg(r.availableTo, org.slug)) continue;
      // An org's opt-out of an instance row holds here too.
      if (r.orgId === null && (await getSandboxProvider(this.#o.db, r.name, org.id))?.optOut) {
        continue;
      }
      const key = providerKey(r);
      if (key !== DEFAULT_PROVIDER_NAME) await this.#ensure(r);
      const info = this.#entries.get(key)?.provider.info;
      if (!info) continue;
      rows.set(key, r);
      // The key is the name in the record: unique across the org's own and the instance's rows.
      candidates.push({ info: { ...info, name: key } });
    }
    // The strict floor: an isolation override lowers only the old per-route check, never placement.
    const decision = placeJob(
      candidates,
      {
        os: "linux",
        minIsolation: requiredIsolation(trustOf(job.job, job.run), this.#o.hosted === true),
        egress: egressForRun(job.run.plan, undefined),
        secretBearing: false,
      },
      policy,
      // The instance default (`default_provider`, else `default`) keeps a tie.
      preferred,
    );
    try {
      await recordPlacement(
        this.#o.db,
        { orgId: scope.orgId, projectId: scope.projectId },
        { runId: job.run.id, jobId: job.job.id },
        decision,
      );
    } catch {
      return { ok: false, reason: "placement: the choice could not be recorded" };
    }
    const row = decision.chosen === null ? undefined : rows.get(decision.chosen);
    if (!row) return { ok: false, reason: `placement: ${decision.reason}` };
    return { ok: true, row };
  }

  /**
   * Picks the row a NEW sandbox is created on, from the database at this moment, so a drain takes
   * effect at once: the project's choice, else the org's default, else the instance default
   * (`default_provider`, else `default`). A project or org choice is one of the org's own rows or an
   * instance row available to it. The row must be active, and (given the job) its isolation and
   * egress must meet what the job needs: a hard filter, never a fallback to another row. Every
   * refusal fails closed with a reason. The result names the row's key, which an attempt records.
   */
  async route(
    scope?: { orgId: string; projectId: string },
    job?: { job: Job; run: Run },
  ): Promise<RouteResult> {
    let name = DEFAULT_PROVIDER_NAME;
    let chosenByOrg = false;
    const org = scope ? await getOrgById(this.#o.db, scope.orgId) : undefined;
    if (this.#o.settings) {
      const r = await resolveSetting(this.#o.settings, this.#o.db, defaultProviderSetting.key);
      if (typeof r.value === "string" && r.value !== "") name = r.value;
      if (scope) {
        const project = await getProject(this.#o.db, scope, scope.projectId);
        const subject = {
          orgId: scope.orgId,
          projectId: scope.projectId,
          ...(org ? { orgSlug: org.slug } : {}),
          ...(project ? { projectSlug: project.slug } : {}),
        };
        // The org's default, then the project's own choice over it; empty means no choice.
        const o = await resolveSetting(
          this.#o.settings,
          this.#o.db,
          orgProviderSetting.key,
          subject,
        );
        if (typeof o.value === "string" && o.value !== "") {
          name = o.value;
          chosenByOrg = true;
        }
        const p = await resolveSetting(
          this.#o.settings,
          this.#o.db,
          projectProviderSetting.key,
          subject,
        );
        if (typeof p.value === "string" && p.value !== "") {
          name = p.value;
          chosenByOrg = true;
        }
      }
    }
    let row: SandboxProviderRow | undefined;
    if (!chosenByOrg && job && org && scope && this.#o.settings) {
      const placed = await this.#place(org, scope, job, name);
      if (placed) {
        if (!placed.ok) return placed;
        row = placed.row;
        name = row.name;
      }
    }
    if (row) {
      // Placed: the floor checks below still run on the chosen row.
    } else if (chosenByOrg) {
      if (!org) return { ok: false, reason: `provider ${name} does not exist` };
      const use = await providerForOrg(this.#o.db, org, name);
      if (!use.ok) return use;
      row = use.row;
    } else {
      row = await getSandboxProvider(this.#o.db, name);
      // An org's opt-out of an instance row holds for the instance default too (fail closed).
      if (row && org) {
        const mine = await getSandboxProvider(this.#o.db, name, org.id);
        if (mine?.optOut)
          return { ok: false, reason: `provider ${name} is not available to this org` };
      }
    }
    if (!row) return { ok: false, reason: `provider ${name} does not exist` };
    const key = providerKey(row);
    if (row.state !== "active") {
      return {
        ok: false,
        reason: `provider ${name} is ${row.state}: no new sandboxes are created on it`,
      };
    }
    if (key !== DEFAULT_PROVIDER_NAME) {
      await this.#ensure(row);
      if (!this.#entries.has(key)) {
        return { ok: false, reason: `provider ${name} is not usable` };
      }
    } else if (!this.#entries.has(key)) {
      return { ok: false, reason: `provider ${name} is not running on this worker` };
    }
    // The floors: a provider that is too weak, or cannot enforce the run's egress, is refused here,
    // before any sandbox exists. (The runner checks again; an isolation override lowers only that.)
    const info = job ? this.#entries.get(key)?.provider.info : undefined;
    if (job) {
      if (!info)
        return {
          ok: false,
          reason: `isolation: provider ${name} reports no isolation or network facts`,
        };
      const need = requiredIsolation(trustOf(job.job, job.run), this.#o.hosted === true);
      if (!this.#isolationOverride && !isolationAtLeast(info.isolation, need)) {
        return {
          ok: false,
          reason: `isolation: provider ${name} is ${info.isolation}; this run needs ${need} or stronger`,
        };
      }
      const d = egressDecision({
        egress: egressForRun(job.run.plan, undefined),
        secretBearing: false,
        provider: { name, network: info.network },
      });
      if (!d.ok) return { ok: false, reason: d.reason };
    }
    return { ok: true, name: key };
  }
}
