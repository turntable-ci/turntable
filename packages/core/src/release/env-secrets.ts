// Lane publish secrets from the release service's own environment (#1020). The npm token and the
// registry credentials of the lane normally go through the config channel from the main service,
// which then sees them once. Set here instead, they never pass through the main service:
//
//   TURNTABLE_RELEASE_SECRETS               JSON {org slug: {project slug: {name: {"value": "...",
//                                           "hosts": ["registry.npmjs.org"]}}}}
//   TURNTABLE_RELEASE_SECRET_<NAME>         one value for the secret NAME (upper case, other
//                                           characters as _), with both of:
//   TURNTABLE_RELEASE_SECRET_<NAME>_HOSTS   comma-separated hosts it may be sent to, and
//   TURNTABLE_RELEASE_SECRET_<NAME>_SCOPE   `org` or `org/project`: who may use it
//
// The hosts and the scope are fixed here, at boot. The publish targets (which the main service
// sets over the channel) never widen them, so a compromised main cannot redirect a secret to a
// host of its own: a use of a host that is not pinned is refused and audited (the secret's name,
// never the value). A secret without hosts, or the per-secret form without a scope, stops the
// boot. They win over a vault secret of the same name and the channel cannot overwrite them. They
// are used only on the release lane. The values are removed from the process environment at boot
// so a child never inherits them; the boot environment block (/proc/<pid>/environ) of the process
// that started with them still holds them, like every release variable (see the launcher).
import { z } from "zod";
import type { Db } from "../db";
import { appendAudit } from "../db/repos";
import { getOrgBySlug } from "../db/repos";
import { hostAllowed, type PublishUseRequest, type PublishUseResult } from "../secrets/vault";
import type { SecretVault } from "../secrets/vault";
import { EnvPinError } from "./env-pins";
import { resolveProjectSlug } from "./env-pins-apply";

export const RELEASE_SECRETS_ENV = "TURNTABLE_RELEASE_SECRETS";
const SINGLE_PREFIX = "TURNTABLE_RELEASE_SECRET_";
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

type Held = { value: string; hosts: string[] };

/** What the variables say, by slug. Nothing resolved yet. */
export type ParsedEnvSecrets = {
  /** `<org slug>/<project slug>/<name>` to value and pinned hosts. */
  scoped: Map<string, Held>;
  /** Variable suffix (upper case) to value, hosts and scope (`org` or `org/project`). */
  single: Map<string, Held & { scope: string }>;
};

const key = (name: string): string => name.toUpperCase().replace(/[^A-Z0-9]/g, "_");

const hostList = (hosts: string[], where: string): string[] => {
  const out = hosts.map((h) => h.trim().toLowerCase()).filter((h) => h !== "");
  if (out.length === 0) throw new EnvPinError(`${where} needs at least one host`);
  return out;
};

/** Reads the variables and removes them from `env`. Throws EnvPinError on a bad one, never echoing a value. */
export function takeEnvSecrets(env: Record<string, string | undefined>): ParsedEnvSecrets {
  const scoped = new Map<string, Held>();
  const single = new Map<string, Held & { scope: string }>();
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
          z.record(z.string(), z.object({ value: z.string(), hosts: z.array(z.string()) })),
        ),
      )
      .safeParse(v);
    if (!p.success)
      throw new EnvPinError(
        `${RELEASE_SECRETS_ENV} must be a JSON object of org slug to project slug to name to {value, hosts}`,
      );
    for (const [org, projects] of Object.entries(p.data))
      for (const [project, names] of Object.entries(projects))
        for (const [name, o] of Object.entries(names)) {
          if (!NAME.test(name))
            throw new EnvPinError(`${RELEASE_SECRETS_ENV}: a secret name is not a valid name`);
          const hosts = hostList(o.hosts, `${RELEASE_SECRETS_ENV}: a secret`);
          if (o.value !== "") scoped.set(`${org}/${project}/${name}`, { value: o.value, hosts });
        }
  }
  const values = new Map<string, string>();
  const hosts = new Map<string, string>();
  const scopes = new Map<string, string>();
  for (const name of Object.keys(env)) {
    if (!name.startsWith(SINGLE_PREFIX) || name === SINGLE_PREFIX) continue;
    const value = env[name]?.trim();
    delete env[name];
    const rest = name.slice(SINGLE_PREFIX.length).toUpperCase();
    const into = rest.endsWith("_HOSTS") ? hosts : rest.endsWith("_SCOPE") ? scopes : values;
    const k = into === values ? rest : rest.replace(/_(HOSTS|SCOPE)$/, "");
    if (into.has(k)) throw new EnvPinError(`${name} is set twice (names are case-insensitive)`);
    if (value) into.set(k, value);
  }
  for (const k of [...hosts.keys(), ...scopes.keys()])
    if (!values.has(k))
      throw new EnvPinError(
        `${SINGLE_PREFIX}${k}_HOSTS or _SCOPE is set without ${SINGLE_PREFIX}${k}`,
      );
  for (const [k, value] of values) {
    const h = hosts.get(k);
    const sc = scopes.get(k);
    if (h === undefined)
      throw new EnvPinError(
        `${SINGLE_PREFIX}${k} needs ${SINGLE_PREFIX}${k}_HOSTS (comma-separated)`,
      );
    if (sc === undefined)
      throw new EnvPinError(
        `${SINGLE_PREFIX}${k} needs ${SINGLE_PREFIX}${k}_SCOPE (org or org/project)`,
      );
    if (!/^[^/\s]+(\/[^/\s]+)?$/.test(sc))
      throw new EnvPinError(`${SINGLE_PREFIX}${k}_SCOPE must be org or org/project`);
    single.set(k, {
      value,
      hosts: hostList(h.split(","), `${SINGLE_PREFIX}${k}_HOSTS`),
      scope: sc,
    });
  }
  return { scoped, single };
}

/** The names the variables hold, for the doctor: `org/project/name` or the variable suffix. Never a value. Throws EnvPinError on a bad setup. */
export function envSecretNames(env: Record<string, string | undefined>): string[] {
  const p = takeEnvSecrets({ ...env });
  return [...p.scoped.keys(), ...[...p.single.keys()].map((k) => `${SINGLE_PREFIX}${k}`)].sort();
}

/** The environment's lane secrets with slugs resolved to ids. */
export class EnvSecrets {
  readonly #byId: Map<string, Held>;
  readonly #single: Map<string, Held & { orgId: string; projectId?: string }>;

  constructor(
    byId: Map<string, Held>,
    single: Map<string, Held & { orgId: string; projectId?: string }> = new Map(),
  ) {
    this.#byId = byId;
    this.#single = single;
  }

  static none(): EnvSecrets {
    return new EnvSecrets(new Map());
  }

  /** Resolves each slug against the main database; an unknown one stops the boot. */
  static async resolve(db: Db, p: ParsedEnvSecrets): Promise<EnvSecrets> {
    const byId = new Map<string, Held>();
    for (const [k, entry] of p.scoped) {
      const at = k.lastIndexOf("/");
      const { orgId, projectId } = await resolveProjectSlug(
        db,
        k.slice(0, at),
        RELEASE_SECRETS_ENV,
      );
      byId.set(`${orgId}/${projectId}/${k.slice(at + 1)}`, entry);
    }
    const single = new Map<string, Held & { orgId: string; projectId?: string }>();
    for (const [k, e] of p.single) {
      const where = `${SINGLE_PREFIX}${k}_SCOPE`;
      if (e.scope.includes("/")) {
        const { orgId, projectId } = await resolveProjectSlug(db, e.scope, where);
        single.set(k, { value: e.value, hosts: e.hosts, orgId, projectId });
      } else {
        const org = await getOrgBySlug(db, e.scope);
        if (!org) throw new EnvPinError(`${where} is not the slug of an existing org`);
        single.set(k, { value: e.value, hosts: e.hosts, orgId: org.id });
      }
    }
    return new EnvSecrets(byId, single);
  }

  /** The value and the hosts pinned for it, for a project that is in its scope. */
  get(orgId: string, projectId: string, name: string): Held | undefined {
    const one = this.#byId.get(`${orgId}/${projectId}/${name}`);
    if (one) return one;
    const s = this.#single.get(key(name));
    if (!s || s.orgId !== orgId) return undefined;
    if (s.projectId !== undefined && s.projectId !== projectId) return undefined;
    return s;
  }

  has(orgId: string, projectId: string, name: string): boolean {
    return this.get(orgId, projectId, name) !== undefined;
  }
}

/**
 * The lane's publish credential source: an environment secret first, the vault otherwise. An
 * environment secret goes only to a host the environment pinned for it.
 */
export function publishCredentials(o: {
  vault: SecretVault;
  env: EnvSecrets;
  db: Db;
}): Pick<SecretVault, "usePublishCredential"> {
  return {
    async usePublishCredential(req: PublishUseRequest): Promise<PublishUseResult> {
      const held = o.env.get(req.orgId, req.projectId, req.name);
      if (held === undefined) return o.vault.usePublishCredential(req);
      const value = held.value;
      const scope = { orgId: req.orgId, projectId: req.projectId };
      // The hosts are the environment's, fixed at boot: the publish targets (main's to set) never widen them.
      const hosts = held.hosts;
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
