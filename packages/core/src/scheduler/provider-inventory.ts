// What the instance admin sees of the configured compute providers (#866): plain data built from
// the provider's declaration and its config, with no secret in it. The credential is reduced to
// "set" or "missing" here, so nothing downstream can leak what it never holds.
import { statSync } from "node:fs";
import type { IsolationClass, Provider } from "@turntable/provider-sdk";
import type { SandboxSizes } from "./sandbox-size";

type Env = Record<string, string | undefined>;

export type ProviderConfigSource = "env" | "toml" | "file";
export type ProviderHealth =
  | { state: "ok"; at: number }
  | { state: "error"; at: number; error_class: string }
  | { state: "unknown" };

export interface ProviderClassView {
  /** The size class name, or `default` when the operator defined none. */
  class: string;
  /** What sandboxes of the class start from: a snapshot (Daytona) or an image (Docker), if named. */
  snapshot: string | null;
  image: string | null;
}

/** One provider as the instance ops report it. The limits are added by the op, from the settings. */
export interface ProviderFacts {
  kind: string;
  name: string;
  isolation: IsolationClass;
  classes: ProviderClassView[];
  config_source: ProviderConfigSource;
  locked: boolean;
  credentials_required: boolean;
  credentials: "set" | "missing";
  live_sandboxes: number | null;
  health: ProviderHealth;
}

/** A readable, non-empty key file, or a non-empty variable. Never reads or returns the value. */
export function daytonaCredentials(config: Record<string, unknown>, env: Env): "set" | "missing" {
  if (typeof config.apiKeyFile === "string") {
    try {
      return statSync(config.apiKeyFile).size > 0 ? "set" : "missing";
    } catch {
      return "missing";
    }
  }
  const name = typeof config.apiKeyEnv === "string" ? config.apiKeyEnv : "DAYTONA_API_KEY";
  return env[name]?.trim() ? "set" : "missing";
}

/**
 * Where the provider's config comes from: the JSON variable (env), a file, or, with no config
 * document, the environment and the TOML file (the provider's own env variables and
 * `provider.*` keys). A file is a deployment's own, so only env and toml are `locked`.
 */
export function configSourceOf(
  providerConfig: string | undefined,
  envSource: string,
): ProviderConfigSource {
  if (providerConfig === undefined) return "env";
  return providerConfig === envSource ? "env" : "file";
}

/** Fixed words for a failure: the class name of the error, never its message. */
export function errorClassOf(err: unknown): string {
  const n = err instanceof Error ? err.constructor.name : "";
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(n) && n !== "Error" ? n : "error";
}

/** Remembers the last create or preflight outcome of a provider. */
export class ProviderHealthLog {
  #h: ProviderHealth = { state: "unknown" };
  readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  ok(): void {
    this.#h = { state: "ok", at: this.now() };
  }
  fail(err: unknown): void {
    this.#h = { state: "error", at: this.now(), error_class: errorClassOf(err) };
  }
  get(): ProviderHealth {
    return this.#h;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The size classes the provider serves, each with the snapshot or image it starts from. */
export function classViews(
  provider: Provider,
  config: Record<string, unknown>,
  sizes: SandboxSizes | undefined,
): ProviderClassView[] {
  const name = provider.info.name;
  const defaults: ProviderClassView = {
    class: "default",
    snapshot: name === "daytona" ? str(config.snapshot) : null,
    image: null,
  };
  if (!sizes || Object.keys(sizes.classes).length === 0) return [defaults];
  return Object.entries(sizes.classes)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([cls, def]) => {
      const specific = def.providers?.[name];
      const r = provider.realiseClass?.(
        {
          ...(def.cpus !== undefined ? { cpus: def.cpus } : {}),
          ...(def.memoryMb !== undefined ? { memoryMb: def.memoryMb } : {}),
          ...(def.diskGb !== undefined ? { diskGb: def.diskGb } : {}),
        },
        specific,
      );
      if (r?.ok)
        return { class: cls, snapshot: str(r.snapshot) ?? defaults.snapshot, image: str(r.image) };
      // Not realisable here (or no realiser): the class is not served by this provider.
      return null;
    })
    .filter((c): c is ProviderClassView => c !== null);
}

export interface ProviderFactsInput {
  provider: Provider;
  config: Record<string, unknown>;
  configSource: ProviderConfigSource;
  sizes: SandboxSizes | undefined;
  env: Env;
  health: ProviderHealth;
  live: number | null;
}

export function providerFacts(i: ProviderFactsInput): ProviderFacts {
  const kind = i.provider.info.name;
  const needsKey = kind === "daytona";
  return {
    kind,
    name: kind,
    isolation: i.provider.info.isolation,
    classes: classViews(i.provider, i.config, i.sizes),
    config_source: i.configSource,
    locked: i.configSource === "env" || i.configSource === "toml",
    credentials_required: needsKey,
    credentials: needsKey ? daytonaCredentials(i.config, i.env) : "set",
    live_sandboxes: i.live,
    health: i.health,
  };
}
