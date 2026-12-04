// Lane publish secrets from the release service's own environment (#1020). The npm token and the
// registry credentials of the lane normally go through the config channel from the main service,
// which then sees them once. Set here instead, they never pass through the main service:
//
//   TURNTABLE_RELEASE_SECRETS        JSON {org slug: {project slug: {name: value}}}, where a value is
//                                    a string or {"value": "...", "hosts": ["registry.example"]}
//   TURNTABLE_RELEASE_SECRET_<NAME>  one value for the secret NAME (upper case, other characters
//                                    as _) of EVERY project of EVERY org on this lane: use it on a
//                                    single-org lane only
//
// They win over a vault secret of the same name and the channel cannot overwrite them. They are
// used like the vault's publish credentials, only on the release lane, and each use is audited
// (never the value). The values are removed from the process environment at boot so a child
// never inherits them. The hosts a value may go to are fixed here and not by the publish targets,
// which the main service sets over the channel: an npm secret goes to the npm registry only, and
// a registry host (an oci-image target) needs the "hosts" form, else it is refused.
import { z } from "zod";
import type { Db } from "../db";
import { appendAudit } from "../db/repos";
import { hostAllowed, type PublishUseRequest, type PublishUseResult } from "../secrets/vault";
import type { SecretVault } from "../secrets/vault";
import type { AttestationStore } from "./attest";
import { destinationsFor } from "./config";
import { EnvPinError } from "./env-pins";
import { resolveProjectSlug } from "./env-pins-apply";

export const RELEASE_SECRETS_ENV = "TURNTABLE_RELEASE_SECRETS";
const SINGLE_PREFIX = "TURNTABLE_RELEASE_SECRET_";
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

/** What the variables say, by slug. Nothing resolved yet. */
export type ParsedEnvSecrets = {
  /** `<org slug>/<project slug>/<name>` to value and the registry hosts pinned for it. */
  scoped: Map<string, { value: string; hosts: string[] }>;
  /** Variable suffix (upper case) to value: for every project. */
  any: Map<string, string>;
};

const key = (name: string): string => name.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/** Reads the variables and removes them from `env`. Throws EnvPinError on a bad one, never echoing a value. */
export function takeEnvSecrets(env: Record<string, string | undefined>): ParsedEnvSecrets {
  const scoped = new Map<string, { value: string; hosts: string[] }>();
  const any = new Map<string, string>();
  const raw = env[RELEASE_SECRETS_ENV]?.trim();
  delete env[RELEASE_SECRETS_ENV];
  if (raw) {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      throw new EnvPinError(`${RELEASE_SECRETS_ENV} is not valid JSON`);
    }
    const p = z
      .record(
        z.string(),
        z.record(
          z.string(),
          z.record(
            z.string(),
            z.union([z.string(), z.object({ value: z.string(), hosts: z.array(z.string()) })]),
          ),
        ),
      )
      .safeParse(v);
    if (!p.success)
      throw new EnvPinError(
        `${RELEASE_SECRETS_ENV} must be a JSON object of org slug to project slug to name to a value or {value, hosts}`,
      );
    for (const [org, projects] of Object.entries(p.data))
      for (const [project, names] of Object.entries(projects))
        for (const [name, value] of Object.entries(names)) {
          if (!NAME.test(name))
            throw new EnvPinError(`${RELEASE_SECRETS_ENV}: a secret name is not a valid name`);
          const o = typeof value === "string" ? { value, hosts: [] } : value;
          if (o.value !== "") scoped.set(`${org}/${project}/${name}`, o);
        }
  }
  for (const name of Object.keys(env)) {
    if (!name.startsWith(SINGLE_PREFIX) || name === SINGLE_PREFIX) continue;
    const value = env[name]?.trim();
    delete env[name];
    if (value) any.set(name.slice(SINGLE_PREFIX.length).toUpperCase(), value);
  }
  return { scoped, any };
}

/** The names the variables hold, for the doctor: `org/project/name` or the variable suffix. Never a value. */
export function envSecretNames(env: Record<string, string | undefined>): string[] {
  try {
    const p = takeEnvSecrets({ ...env });
    return [...p.scoped.keys(), ...[...p.any.keys()].map((k) => `${SINGLE_PREFIX}${k}`)].sort();
  } catch {
    return [];
  }
}

/** The environment's lane secrets with slugs resolved to ids. */
export class EnvSecrets {
  readonly #byId: Map<string, { value: string; hosts: string[] }>;
  readonly #any: Map<string, string>;

  constructor(byId: Map<string, { value: string; hosts: string[] }>, any: Map<string, string>) {
    this.#byId = byId;
    this.#any = any;
  }

  static none(): EnvSecrets {
    return new EnvSecrets(new Map(), new Map());
  }

  /** Resolves each `<org slug>/<project slug>` against the main database; an unknown one stops the boot. */
  static async resolve(db: Db, p: ParsedEnvSecrets): Promise<EnvSecrets> {
    const byId = new Map<string, { value: string; hosts: string[] }>();
    for (const [k, entry] of p.scoped) {
      const at = k.lastIndexOf("/");
      const { orgId, projectId } = await resolveProjectSlug(
        db,
        k.slice(0, at),
        RELEASE_SECRETS_ENV,
      );
      byId.set(`${orgId}/${projectId}/${k.slice(at + 1)}`, entry);
    }
    return new EnvSecrets(byId, p.any);
  }

  /** The value and the registry hosts pinned for it (none for the per-secret form). */
  get(
    orgId: string,
    projectId: string,
    name: string,
  ): { value: string; hosts: string[] } | undefined {
    const one = this.#byId.get(`${orgId}/${projectId}/${name}`);
    if (one) return one;
    const any = this.#any.get(key(name));
    return any === undefined ? undefined : { value: any, hosts: [] };
  }

  has(orgId: string, projectId: string, name: string): boolean {
    return this.get(orgId, projectId, name) !== undefined;
  }
}

/**
 * The lane's publish credential source: an environment secret first, the vault otherwise. An
 * environment secret goes only to a host a target of the project that names it declares.
 */
export function publishCredentials(o: {
  vault: SecretVault;
  env: EnvSecrets;
  attest: AttestationStore;
  db: Db;
  npmRegistry?: string;
}): Pick<SecretVault, "usePublishCredential"> {
  return {
    async usePublishCredential(req: PublishUseRequest): Promise<PublishUseResult> {
      const held = o.env.get(req.orgId, req.projectId, req.name);
      if (held === undefined) return o.vault.usePublishCredential(req);
      const value = held.value;
      const scope = { orgId: req.orgId, projectId: req.projectId };
      // Only the npm registry host comes from the targets (a fixed host). A registry host a target
      // declares is main's to set, so it counts only when the environment pinned it.
      const fromTargets = destinationsFor(
        o.attest.publishTargets(req.orgId, req.projectId),
        req.name,
        o.npmRegistry ?? "https://registry.npmjs.org",
      );
      const npmHost = new URL(o.npmRegistry ?? "https://registry.npmjs.org").hostname;
      const hosts = [...fromTargets.filter((h) => h === npmHost), ...held.hosts];
      const ok = hostAllowed(hosts, req.destination);
      await appendAudit(o.db, scope, {
        principalKind: "system",
        principalId: "release-lane",
        op: "secret_use",
        effect: "use",
        outcome: ok ? "ok" : "error:destination_not_allowed",
        input: {
          secret: req.name,
          source: "environment",
          request: req.requestId,
          tag: req.tag,
          destination: req.destination,
          class: "release",
        },
      });
      return ok
        ? { ok: true, value, version: 0, secretId: `env:${req.name}` }
        : { ok: false, reason: "destination_not_allowed" };
    },
  };
}
