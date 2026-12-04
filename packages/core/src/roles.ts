// Which parts of Turntable one process runs, and what each part may hold.
//
//  web      the HTTP server: API, UI, webhooks, the OIDC issuer
//  worker   the job scheduler and runner (what `--worker` starts)
//  poller   the GitHub poller (what `--poll` starts)
//  release  the release lane, ALONE: it signs and publishes, and holds what that needs
//
// The release role is the only one that holds the signing backend configuration, cloud (KMS)
// credentials, the release master key and the forge credential it uses to re-check a release. It
// shares no process with the other roles, so a process that runs untrusted code paths (web,
// worker) has no signer to call and no key to read, whatever its database access. Nothing outside
// `releaseConfigFromEnv`, which only the release role calls, looks at those variables.
import { readFileSync } from "node:fs";
import { LANE_CHANNEL_MATERIAL, materializeEnvFiles } from "./release/env-material";
import { type EnvPins, parseEnvPins } from "./release/env-pins";
import { type ParsedEnvSecrets, takeEnvSecrets } from "./release/env-secrets";
import { loadMasterKey } from "./secrets/crypto";
import { parseMasterKeyValue } from "./secrets/master-key";
export const ROLES = ["web", "worker", "poller", "release"] as const;
export type Role = (typeof ROLES)[number];
/** The release lane's key variables: read once by the lane, never left in an environment. */
export const RELEASE_KEY_ENV = "TURNTABLE_RELEASE_MASTER_KEY";
export const RELEASE_KEY_PREVIOUS_ENV = "TURNTABLE_RELEASE_MASTER_KEY_PREVIOUS";
/** The channel's keys by value, for a supervised lane: its parent makes them per boot and they never touch disk. */
export const RELEASE_CHANNEL_KEY_ENV = "TURNTABLE_RELEASE_CHANNEL_KEY";
export const RELEASE_CHANNEL_CONFIG_KEY_ENV = "TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY";
/** The token the lane presents when it fetches artifact bytes from the main service (#352). */
export const RELEASE_ARTIFACT_TOKEN_ENV = "TURNTABLE_RELEASE_ARTIFACT_TOKEN";
export const MAIN_ROLES: readonly Role[] = ["web", "worker", "poller"];

/** Every environment variable that belongs to the release lane and to nothing else. */
export const RELEASE_ENV_PREFIXES = ["TURNTABLE_RELEASE_", "LONGSHORE_RELEASE_"] as const; // rename-keep: the second is the pre-rename spelling

/**
 * The roles for this process. `--roles` is explicit (`all` is web, worker and poller; `release`
 * stands alone). Without it, the long-standing flags decide: always web, plus worker for
 * `--worker` and poller for `--poll`.
 */
export function resolveRoles(
  raw: string | undefined,
  legacy: { worker?: boolean | undefined; poll?: string | undefined },
): Set<Role> {
  if (raw === undefined) {
    const out = new Set<Role>(["web"]);
    if (legacy.worker) out.add("worker");
    if (legacy.poll) out.add("poller");
    return out;
  }
  const out = new Set<Role>();
  for (const part of raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (part === "all") {
      for (const r of MAIN_ROLES) out.add(r);
    } else if ((ROLES as readonly string[]).includes(part)) {
      out.add(part as Role);
    } else {
      throw new Error(`unknown role "${part}"; use ${[...ROLES, "all"].join(", ")}`);
    }
  }
  if (out.size === 0) throw new Error("--roles needs at least one role");
  if (out.has("release") && out.size > 1) {
    throw new Error(
      "the release role runs alone: it holds the signing keys and publish credentials that no other role may have. Start it as its own process: serve --roles release",
    );
  }
  if (legacy.worker && !out.has("worker") && !out.has("release")) {
    throw new Error("--worker conflicts with --roles: add worker to --roles");
  }
  if (legacy.poll && !out.has("poller") && !out.has("release")) {
    throw new Error("--poll conflicts with --roles: add poller to --roles");
  }
  return out;
}

export interface ReleaseConfig {
  /** The release role's own master key file: unreadable by the other roles. Absent when the key is in `masterKey`. */
  masterKeyFile?: string | undefined;
  /** The release key from TURNTABLE_RELEASE_MASTER_KEY, already removed from the environment. */
  masterKey?: Buffer | undefined;
  /** The key the lane's sealed state is under before a rotation (TURNTABLE_RELEASE_MASTER_KEY_PREVIOUS). */
  previousMasterKey?: Buffer | undefined;
  /** Where the release role keeps its own state (its own SQLite file), apart from the main data dir. */
  dataDir: string;
  /** The release role's own forge credential, used only to re-check tags and shas. */
  githubToken: string;
  /** Read-only directory of artifact bytes, `<dir>/<run id>/<name>`. Absent when `artifactUrl` is used. */
  artifactDir?: string | undefined;
  /**
   * Split deploy: the main service's base URL, from which the lane fetches artifact bytes with
   * `artifactToken` (no shared volume). Exactly one of `artifactDir` and `artifactUrl` is set.
   */
  artifactUrl?: string | undefined;
  /** The fetch token itself, removed from the environment at read. */
  artifactToken?: string | undefined;
  /** The instance URL, as the provenance's builder id. */
  builderId: string;
  pollMs: number;
  /** A GitHub credential that may write releases, for publishing. Only the lane has it. */
  githubPublishToken?: string | undefined;
  /**
   * Where the release proxy (compat publishing) listens. Absent: no release proxy. The lane
   * hosts it so the credential it injects never leaves the process that can open it.
   */
  proxy?:
    | {
        bind: string;
        port: number;
        advertiseHost: string | undefined;
        advertisePort: number | undefined;
        advertiseAddresses: string[] | undefined;
        tlsCertFile: string | undefined;
        tlsKeyFile: string | undefined;
      }
    | undefined;
  /** The operator's pins from this service's variables (env-pins.ts): approvers, policy, repositories. */
  envPins: EnvPins;
  /** Lane secrets from this service's variables (removed from the environment). */
  envSecrets: ParsedEnvSecrets;
  /**
   * How the worker asks the lane for a publish job's proxy credential. Needs the proxy. A unix
   * socket by default; TCP with mutual TLS when the worker is on another host.
   */
  channel?:
    | {
        /** The worker's request key, from a file. Absent when `key` carries it (a supervised lane). */
        keyFile?: string | undefined;
        /** The worker's request key itself (TURNTABLE_RELEASE_CHANNEL_KEY), removed from the environment. */
        key?: string | undefined;
        /** The config key itself (TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY), removed from the environment. */
        configKey?: string | undefined;
        /**
         * The key under which the main process may change the lane's configuration over the
         * channel (#541), a different file from `keyFile`: the worker never holds it. Absent, the
         * config endpoint is off and the instance's release config ops are refused.
         */
        configKeyFile: string | undefined;
        socket: string;
        tcp:
          | {
              host: string;
              port: number;
              certFile: string;
              keyFile: string;
              caFile: string;
              /** The one client certificate allowed (sha256 of its DER, lower-case hex). Absent: any cert from the CA. */
              clientSha256: string | undefined;
            }
          | undefined;
      }
    | undefined;
}

/** The pinned client certificate fingerprint: hex, with or without colons, any case. */
function clientSha256(env: Record<string, string | undefined>): string | undefined {
  const raw = env.TURNTABLE_RELEASE_CHANNEL_CLIENT_SHA256?.trim();
  if (!raw) return undefined;
  const hex = raw.replace(/:/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex))
    throw new Error(
      "TURNTABLE_RELEASE_CHANNEL_CLIENT_SHA256 must be the sha256 of the certificate in hex",
    );
  return hex;
}

function channelConfig(
  env: Record<string, string | undefined>,
  key: { keyFile: string | undefined; key: string | undefined; configKey: string | undefined },
  need: (name: string) => string,
): NonNullable<ReleaseConfig["channel"]> {
  const keyFile = key.keyFile;
  const tcp = env.TURNTABLE_RELEASE_CHANNEL_TCP?.trim();
  let parsed: NonNullable<ReleaseConfig["channel"]>["tcp"];
  if (tcp) {
    const m = /^(.+):(\d{1,5})$/.exec(tcp);
    if (!m || Number(m[2]) > 65535)
      throw new Error("TURNTABLE_RELEASE_CHANNEL_TCP must be host:port");
    parsed = {
      // `[::]:7443` and `:::7443` both listen on every IPv6 address (a private network is often IPv6 only).
      host: m[1]!.replace(/^\[(.*)\]$/, "$1"),
      port: Number(m[2]),
      certFile: need("TURNTABLE_RELEASE_CHANNEL_TLS_CERT_FILE"),
      keyFile: need("TURNTABLE_RELEASE_CHANNEL_TLS_KEY_FILE"),
      caFile: need("TURNTABLE_RELEASE_CHANNEL_TLS_CA_FILE"),
      clientSha256: clientSha256(env),
    };
  } else if (env.TURNTABLE_RELEASE_CHANNEL_CLIENT_SHA256?.trim()) {
    throw new Error("TURNTABLE_RELEASE_CHANNEL_CLIENT_SHA256 needs TURNTABLE_RELEASE_CHANNEL_TCP");
  }
  const configKeyFile = env.TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE?.trim() || undefined;
  if (configKeyFile !== undefined && key.configKey !== undefined) {
    throw new Error(
      "TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY and TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE are both set: use one",
    );
  }
  if (configKeyFile !== undefined && configKeyFile === keyFile) {
    throw new Error(
      "TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE must be a different file from the worker's channel key",
    );
  }
  if (key.configKey !== undefined && key.configKey === key.key) {
    throw new Error(
      "TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY must differ from the worker's channel key",
    );
  }
  return {
    keyFile,
    key: key.key,
    configKey: key.configKey,
    configKeyFile,
    socket: env.TURNTABLE_RELEASE_CHANNEL_SOCKET?.trim() || "",
    tcp: parsed,
  };
}

/**
 * The release role's configuration, from its own environment. Called ONLY when the release role
 * is chosen: a main process never calls it, so these variables do nothing there even when set.
 */
export function releaseConfigFromEnv(env: Record<string, string | undefined>): ReleaseConfig {
  // The channel's certificate, key and CA may come as variables (a host with no shell): they are
  // written to private files and the variables removed, before anything else can fail.
  materializeEnvFiles(env, LANE_CHANNEL_MATERIAL);
  // First, before anything can fail or start: the key variables are read and removed.
  const keyValue = env[RELEASE_KEY_ENV]?.trim();
  const prevValue = env[RELEASE_KEY_PREVIOUS_ENV]?.trim();
  const channelKeyValue = env[RELEASE_CHANNEL_KEY_ENV]?.trim() || undefined;
  const channelConfigKeyValue = env[RELEASE_CHANNEL_CONFIG_KEY_ENV]?.trim() || undefined;
  delete env[RELEASE_KEY_ENV];
  delete env[RELEASE_KEY_PREVIOUS_ENV];
  delete env[RELEASE_CHANNEL_KEY_ENV];
  delete env[RELEASE_CHANNEL_CONFIG_KEY_ENV];
  const artifactTokenValue = env[RELEASE_ARTIFACT_TOKEN_ENV]?.trim() || undefined;
  delete env[RELEASE_ARTIFACT_TOKEN_ENV];
  const keyFile = env.TURNTABLE_RELEASE_MASTER_KEY_FILE?.trim();
  if (keyValue && keyFile) {
    throw new Error(
      `${RELEASE_KEY_ENV} and TURNTABLE_RELEASE_MASTER_KEY_FILE are both set: use one`,
    );
  }
  if (prevValue && !keyValue && !keyFile) {
    throw new Error(`${RELEASE_KEY_PREVIOUS_ENV} is set but there is no current release key`);
  }
  const masterKey = keyValue ? parseMasterKeyValue(RELEASE_KEY_ENV, keyValue) : undefined;
  let previousMasterKey = prevValue
    ? parseMasterKeyValue(RELEASE_KEY_PREVIOUS_ENV, prevValue)
    : undefined;
  if (previousMasterKey && masterKey?.equals(previousMasterKey)) previousMasterKey = undefined;
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`the release role needs ${name}`);
    return v;
  };
  const artifactDir = env.TURNTABLE_RELEASE_ARTIFACT_DIR?.trim() || undefined;
  const artifactUrl = env.TURNTABLE_RELEASE_ARTIFACT_URL?.trim() || undefined;
  const artifactTokenFile = env.TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE?.trim() || undefined;
  if (artifactDir && artifactUrl) {
    throw new Error(
      "TURNTABLE_RELEASE_ARTIFACT_DIR and TURNTABLE_RELEASE_ARTIFACT_URL are both set: use one (a directory on this volume, or the main service's URL)",
    );
  }
  if (!artifactDir && !artifactUrl) {
    throw new Error(
      "the release role needs TURNTABLE_RELEASE_ARTIFACT_DIR or TURNTABLE_RELEASE_ARTIFACT_URL",
    );
  }
  if (artifactUrl && !artifactTokenValue && !artifactTokenFile) {
    throw new Error(
      `TURNTABLE_RELEASE_ARTIFACT_URL needs ${RELEASE_ARTIFACT_TOKEN_ENV} (or TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE)`,
    );
  }
  if (artifactUrl && artifactTokenValue && artifactTokenFile) {
    throw new Error(
      `${RELEASE_ARTIFACT_TOKEN_ENV} and TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE are both set: use one`,
    );
  }
  if (!artifactUrl && (artifactTokenValue || artifactTokenFile)) {
    throw new Error("an artifact fetch token is set without TURNTABLE_RELEASE_ARTIFACT_URL");
  }
  const pollMs = Number(env.TURNTABLE_RELEASE_POLL_MS ?? "5000");
  if (!Number.isInteger(pollMs) || pollMs < 100) {
    throw new Error(
      "TURNTABLE_RELEASE_POLL_MS must be a whole number of milliseconds, at least 100",
    );
  }
  const channelKeyFile = env.TURNTABLE_RELEASE_CHANNEL_KEY_FILE?.trim() || undefined;
  if (channelKeyFile && channelKeyValue) {
    throw new Error(
      "TURNTABLE_RELEASE_CHANNEL_KEY and TURNTABLE_RELEASE_CHANNEL_KEY_FILE are both set: use one",
    );
  }
  const hasWorkerKey = Boolean(channelKeyFile || channelKeyValue);
  // A channel for configuration only (no worker key) needs no proxy: a lane that publishes
  // nothing through the compat proxy is still configured and asked about approvals over it.
  const hasChannel = Boolean(
    hasWorkerKey || channelConfigKeyValue || env.TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY_FILE?.trim(),
  );
  if (hasWorkerKey && !env.TURNTABLE_RELEASE_PROXY_PORT?.trim()) {
    throw new Error(
      "the release channel key needs the release proxy (TURNTABLE_RELEASE_PROXY_PORT)",
    );
  }
  const proxyPort = env.TURNTABLE_RELEASE_PROXY_PORT?.trim();
  if (proxyPort !== undefined && proxyPort !== "") {
    const n = Number(proxyPort);
    if (!Number.isInteger(n) || n < 0 || n > 65535)
      throw new Error("TURNTABLE_RELEASE_PROXY_PORT must be a port number (0 for any free port)");
  }
  return {
    envPins: parseEnvPins(env),
    envSecrets: takeEnvSecrets(env),
    ...(masterKey
      ? { masterKey }
      : { masterKeyFile: keyFile || need("TURNTABLE_RELEASE_MASTER_KEY_FILE") }),
    ...(previousMasterKey ? { previousMasterKey } : {}),
    dataDir: need("TURNTABLE_RELEASE_DATA_DIR"),
    githubToken: need("TURNTABLE_RELEASE_GITHUB_TOKEN"),
    ...(artifactDir ? { artifactDir } : {}),
    ...(artifactUrl
      ? {
          artifactUrl,
          artifactToken: artifactTokenValue ?? readFileSync(artifactTokenFile!, "utf8").trim(),
        }
      : {}),
    builderId: need("TURNTABLE_RELEASE_BUILDER_ID"),
    githubPublishToken: env.TURNTABLE_RELEASE_GITHUB_PUBLISH_TOKEN?.trim() || undefined,
    ...(proxyPort
      ? {
          proxy: {
            bind: env.TURNTABLE_RELEASE_PROXY_BIND?.trim() || "127.0.0.1",
            port: Number(proxyPort),
            advertiseHost: env.TURNTABLE_RELEASE_PROXY_ADVERTISE_HOST?.trim() || undefined,
            advertisePort: env.TURNTABLE_RELEASE_PROXY_ADVERTISE_PORT?.trim()
              ? Number(env.TURNTABLE_RELEASE_PROXY_ADVERTISE_PORT.trim())
              : undefined,
            advertiseAddresses: env.TURNTABLE_RELEASE_PROXY_ADVERTISE_ADDRESSES?.trim()
              ? env.TURNTABLE_RELEASE_PROXY_ADVERTISE_ADDRESSES.split(",")
                  .map((x) => x.trim())
                  .filter(Boolean)
              : undefined,
            tlsCertFile: env.TURNTABLE_RELEASE_PROXY_TLS_CERT_FILE?.trim() || undefined,
            tlsKeyFile: env.TURNTABLE_RELEASE_PROXY_TLS_KEY_FILE?.trim() || undefined,
          },
        }
      : {}),
    ...(hasChannel
      ? {
          channel: channelConfig(
            env,
            { keyFile: channelKeyFile, key: channelKeyValue, configKey: channelConfigKeyValue },
            need,
          ),
        }
      : {}),
    pollMs,
  };
}

/**
 * Removes every release-lane variable from an environment and returns them. The supervising
 * process (`TURNTABLE_LANE_SUPERVISED`) does this once, before it loads anything else, and hands
 * them to the lane's child process and to nothing else.
 */
export function takeReleaseEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of releaseEnvPresent(env)) {
    const v = env[k];
    delete env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Release-lane variables present in an environment: for a warning in a process that is not the lane. */
export function releaseEnvPresent(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((k) => RELEASE_ENV_PREFIXES.some((p) => k.startsWith(p)));
}

/**
 * What a non-release process holds of the release lane: nothing. A value, so a test can assert it
 * with the release variables present in the environment.
 */
export interface MainRuntime {
  roles: Set<Role>;
  release: undefined;
  /** Release variables seen and deliberately ignored. */
  ignoredReleaseEnv: string[];
}

export function mainRuntime(
  roles: Set<Role>,
  env: Record<string, string | undefined>,
): MainRuntime {
  if (roles.has("release"))
    throw new Error("mainRuntime is for processes that are not the release lane");
  return { roles, release: undefined, ignoredReleaseEnv: releaseEnvPresent(env) };
}

/** The release lane's master key, from the variable (already parsed) or its file. */
export function releaseMasterKey(cfg: ReleaseConfig): Buffer {
  return cfg.masterKey ?? loadMasterKey(cfg.masterKeyFile!);
}

/** Where the release lane's key file and own data directory are, for doctor. Reads, never changes, the environment. */
export function releaseKeyLocation(
  env: Record<string, string | undefined>,
): { file: string; dataDir: string | undefined } | undefined {
  const file = env.TURNTABLE_RELEASE_MASTER_KEY_FILE?.trim();
  return file ? { file, dataDir: env.TURNTABLE_RELEASE_DATA_DIR?.trim() || undefined } : undefined;
}

/**
 * The release keys a main process holds, for its boot re-wrap (alpha.1 runs the lane in-process, so
 * both pairs can be present). Reads and removes both variables, like the lane's own config does.
 */
export function takeReleaseKeys(
  env: Record<string, string | undefined>,
): { next: Buffer; previous?: Buffer } | undefined {
  const keyValue = env[RELEASE_KEY_ENV]?.trim();
  const prevValue = env[RELEASE_KEY_PREVIOUS_ENV]?.trim();
  delete env[RELEASE_KEY_ENV];
  delete env[RELEASE_KEY_PREVIOUS_ENV];
  if (!keyValue) {
    if (prevValue)
      throw new Error(`${RELEASE_KEY_PREVIOUS_ENV} is set but there is no current release key`);
    return undefined;
  }
  const next = parseMasterKeyValue(RELEASE_KEY_ENV, keyValue);
  const previous = prevValue ? parseMasterKeyValue(RELEASE_KEY_PREVIOUS_ENV, prevValue) : undefined;
  return previous && !previous.equals(next) ? { next, previous } : { next };
}

/**
 * Whether a release lane is configured for this instance while its keys are not in this process:
 * the lane's key file, or the worker's publish channel to it, is set.
 */
export function releaseLaneConfigured(env: Record<string, string | undefined>): boolean {
  return [
    "TURNTABLE_RELEASE_MASTER_KEY_FILE",
    "TURNTABLE_PUBLISH_CHANNEL_KEY_FILE",
    "TURNTABLE_PUBLISH_CHANNEL_URL",
    "TURNTABLE_PUBLISH_CHANNEL_SOCKET",
  ].some((k) => Boolean(env[k]?.trim()));
}
