// `turntable serve --roles release`: the release lane as its own process.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LocalSigner } from "@turntable/signer";
import { type ApprovalTrust, createApprovalVerifier } from "../approvals/verifier";
import { relyingPartyFromEnv } from "../approvals/config";
import type { RelyingParty } from "../approvals/webauthn";
import { type Db, ensureInstance, openDatabase } from "../db";
import { DIALECT } from "../db/dialect";
import { schema } from "../db";
import { getRunArtifactsByName } from "../db/repos";
import { SecretVault } from "../secrets/vault";
import { SigningService } from "../signing";
import { type ReleaseConfig, releaseConfigFromEnv, releaseMasterKey } from "../roles";
import { systemOrgId } from "../audit/failures";
import { rewrapReleaseKey } from "./rewrap";
import { AttestationStore } from "./attest";
import { envPinsForOrg, pinnedApprovalTrust } from "./approver-trust";
import { cosignKeyId } from "./cosign";
import { LaneConfig } from "./config";
import { applyEnvPins } from "./env-pins-apply";
import { EnvSecrets, publishCredentials } from "./env-secrets";
import { resolveData } from "./lane-layout";
import { LANE_SOCKET_GROUP_ENV } from "./supervisor";
import { type ArtifactBytes, dirArtifacts } from "./artifacts";
import { httpArtifacts } from "./artifact-fetch";
import { type ForgeFacts, githubForge } from "./forge";
import type { PublishWiring } from "./publish/types";
import { fileKeyVault } from "./key-vault";
import { startChannel } from "./channel";
import { ReleaseProxy } from "./proxy";
import { ReleaseLane, type ArtifactRecords, type ReleaseSigner } from "./lane";

/** What the lane needs from the signing service and the artifact records. */
export interface ReleaseWiring {
  signer: ReleaseSigner;
  records: ArtifactRecords;
}

export type WiringFactory = (deps: {
  db: Db;
  /** The lane's own approver keys and policy: approvals are verified against these, never the database's. */
  approvalTrust: ApprovalTrust;
  masterKey: Buffer;
  dataDir: string;
  builderId: string;
  /** The ids of a project's pinned co-signing keys, read from the lane's own store. */
  cosignKeyIds?: (scope: { orgId: string; projectId: string }) => readonly string[];
  /** The WebAuthn relying party from the lane's own environment, never the database or the channel. */
  rp?: RelyingParty;
}) => ReleaseWiring | Promise<ReleaseWiring>;

/**
 * The lane's WebAuthn relying party, from its own environment only: TURNTABLE_RELEASE_WEBAUTHN_RP_ID
 * and _ORIGINS when set, else the variables the main service uses (the WebAuthn ones, with the
 * public URL). Never the database or the config channel. Undefined means passkey approvals can't be checked.
 */
export function laneRelyingParty(
  env: Record<string, string | undefined>,
): RelyingParty | undefined {
  const pick = (own: string, main: string): string | undefined =>
    env[own]?.trim() || env[main]?.trim() || undefined;
  return relyingPartyFromEnv(env.TURNTABLE_PUBLIC_URL?.trim(), {
    TURNTABLE_WEBAUTHN_RP_ID: pick("TURNTABLE_RELEASE_WEBAUTHN_RP_ID", "TURNTABLE_WEBAUTHN_RP_ID"),
    TURNTABLE_WEBAUTHN_ORIGINS: pick(
      "TURNTABLE_RELEASE_WEBAUTHN_ORIGINS",
      "TURNTABLE_WEBAUTHN_ORIGINS",
    ),
  });
}

/** Where the lane's built-in signing keys are sealed, inside its own data directory. */
export const keysDir = (dataDir: string): string => join(resolve(dataDir), "keys");

/**
 * The real wiring: the signing service with the built-in backend (keys sealed under the release
 * master key, in the lane's own directory), approvals verified against the lane's own pinned approvers and policy, and the
 * recorded artifact digests read from it only to compare with the bytes.
 */
export const signingWiring: WiringFactory = ({
  db,
  approvalTrust,
  masterKey,
  dataDir,
  builderId,
  cosignKeyIds,
  rp,
}) => {
  const service = new SigningService({
    db,
    signers: { builtin: new LocalSigner(fileKeyVault(keysDir(dataDir), masterKey)) },
    approvals: createApprovalVerifier(db, { trust: approvalTrust, ...(rp ? { rp } : {}) }),
    builderId,
    ...(cosignKeyIds ? { cosignKeyIds } : {}),
  });
  return {
    signer: {
      signRelease: (scope, req) => service.signRelease(scope, req),
      checkKey: (scope) => service.checkKey(scope),
    },
    records: {
      async recorded(scope, runId, names) {
        const rows = await getRunArtifactsByName(db, scope, runId, names);
        return rows.map((a) => ({ name: a.name, sha256: a.sha256, size: a.size }));
      },
    },
  };
};

async function hasInstance(db: Db): Promise<boolean> {
  const [row] = await db.orm.select({ id: schema.instance.id }).from(schema.instance).limit(1);
  return row !== undefined;
}

/** The worker's request key: the value a supervising parent gave, else the key file, else none. */
function channelKey(c: NonNullable<ReleaseConfig["channel"]>): string | undefined {
  if (c.key) return c.key;
  if (!c.keyFile) return undefined;
  return readFileSync(c.keyFile, "utf8").trim();
}

export async function serveRelease(
  values: { "data-dir": string },
  wiring: WiringFactory = signingWiring,
  env: Record<string, string | undefined> = process.env,
  /** Test seam: a stand-in forge, so a test of the process wiring needs no network. */
  deps: { forge?: ForgeFacts } = {},
): Promise<{ stop(): void }> {
  const cfg = releaseConfigFromEnv(env);
  // The lane's own master key, in its own file: the main process neither has nor can read it.
  const masterKey = releaseMasterKey(cfg);
  const log = (m: string) => console.log(`[turntable release] ${m}`);
  // Requests come from the main database; everything the lane itself holds is in its own files.
  // On Postgres the lane's role owns nothing and may not migrate: it only checks that the owner
  // has (`turntable db migrate`). On SQLite it is the same file as before.
  const db = openDatabase(resolveData(values["data-dir"]).dbPath, { migrate: false });
  if (DIALECT === "pg") {
    // The lane's role may not insert it: the main service made it at its first boot.
    if (!(await hasInstance(db))) {
      throw new Error(
        "the database has no instance row: start the main service once (it creates it) before the release service",
      );
    }
  } else {
    await ensureInstance(db);
  }
  // A rotation: all or nothing, before anything reads what the lane's key seals.
  if (cfg.previousMasterKey) {
    await rewrapReleaseKey({
      db,
      next: masterKey,
      previous: cfg.previousMasterKey,
      keysDir: keysDir(resolve(cfg.dataDir)),
      auditOrgId: await systemOrgId(db),
      log,
    });
    log(
      "the previous release key is set: once a clean boot is confirmed and a new backup is taken, remove it",
    );
  }
  // Where the bytes come from: a directory (one volume), or the main service over HTTP (split).
  const bytes: ArtifactBytes = cfg.artifactUrl
    ? httpArtifacts({ baseUrl: cfg.artifactUrl, token: cfg.artifactToken! })
    : dirArtifacts(cfg.artifactDir!);
  const attest = new AttestationStore(join(resolve(cfg.dataDir), "attested.db"));
  // The operator's own pins (this service's variables): read at boot, authoritative, and a change
  // moves the config version. A bad entry stopped the boot already, in releaseConfigFromEnv.
  const pinned = await applyEnvPins({ pins: cfg.envPins, attest, db });
  const autoSlugs = Object.entries(cfg.envPins.orgPolicies)
    .filter(([, p]) => p.auto)
    .map(([slug]) => slug);
  if (autoSlugs.length > 0)
    log(
      `WARNING: releases of ${autoSlugs.join(", ")} need no human approval (release_auto_approve)`,
    );
  const envSecrets = await EnvSecrets.resolve(db, cfg.envSecrets);
  if (pinned.changed) log("the pins in this service's variables changed: approvals are renewed");
  const rp = laneRelyingParty(env);
  if (!rp)
    log("no WebAuthn relying party: passkey release approvals are refused (release_lane_webauthn)");
  const { signer, records } = await wiring({
    db,
    ...(rp ? { rp } : {}),
    approvalTrust: pinnedApprovalTrust(attest, cfg.envPins, pinned.orgIds),
    masterKey,
    dataDir: resolve(cfg.dataDir),
    builderId: cfg.builderId,
    cosignKeyIds: (sc) =>
      attest.cosignKeys(sc.orgId, sc.projectId).map((k) => cosignKeyId(k.public_key_pem)),
  });
  // Publishing: the lane's own vault view (it alone can open release-class secrets) and its own
  // GitHub write credential. With no targets declared this does nothing.
  const vault = new SecretVault({ db, masterKey, lane: "release" });
  const credentialSource = publishCredentials({ vault, env: envSecrets, db });
  const publish: PublishWiring = {
    credentials: {
      async secret(scope, name, destination, tag, requestId) {
        const r = await credentialSource.usePublishCredential({
          ...scope,
          name,
          destination,
          tag,
          requestId,
        });
        return r.ok ? r.value : undefined;
      },
      async githubToken() {
        return cfg.githubPublishToken;
      },
    },
  };
  const forge = deps.forge ?? githubForge({ token: cfg.githubToken });
  const lane = new ReleaseLane({
    db,
    forge,
    bytes,
    records,
    attest,
    signer,
    publish,
    autoOrgs: new Map(
      [...pinned.orgIds].filter(([slug]) => cfg.envPins.orgPolicies[slug]?.auto === true),
    ),
    owner: `release-lane:${process.pid}`,
    log,
  });
  // Compat publishing: the release proxy, only when asked for. It is the lane's own listener, so
  // the credential it injects stays in the process that can open it.
  const proxy = cfg.proxy
    ? await ReleaseProxy.start({
        db,
        vault: credentialSource,
        attest,
        forge,
        bytes,
        githubToken: async () => cfg.githubPublishToken,
        bindHost: cfg.proxy.bind,
        port: cfg.proxy.port,
        ...(cfg.proxy.advertiseHost ? { advertiseHost: cfg.proxy.advertiseHost } : {}),
        ...(cfg.proxy.advertisePort ? { advertisePort: cfg.proxy.advertisePort } : {}),
        ...(cfg.proxy.advertiseAddresses
          ? { advertiseAddresses: cfg.proxy.advertiseAddresses }
          : {}),
        ...(cfg.proxy.tlsCertFile && cfg.proxy.tlsKeyFile
          ? {
              tls: {
                cert: readFileSync(cfg.proxy.tlsCertFile, "utf8"),
                key: readFileSync(cfg.proxy.tlsKeyFile, "utf8"),
              },
            }
          : {}),
        log,
      })
    : undefined;
  if (proxy) log(`release proxy listening on ${proxy.host}:${proxy.port}`);
  // How the worker asks for a job's proxy credential: the lane re-verifies each request itself.
  const configKey = cfg.channel
    ? (cfg.channel.configKey ??
      (cfg.channel.configKeyFile
        ? readFileSync(cfg.channel.configKeyFile, "utf8").trim()
        : undefined))
    : undefined;
  const channel = cfg.channel
    ? await startChannel({
        db,
        proxy,
        key: channelKey(cfg.channel),
        ...(configKey
          ? {
              config: {
                key: configKey,
                lane: new LaneConfig({
                  attest,
                  vault,
                  db,
                  githubCredential: cfg.githubPublishToken !== undefined,
                  envApprovers: (orgId) =>
                    envPinsForOrg(cfg.envPins, pinned.orgIds, orgId).approvers,
                  repoPinsFromEnv: cfg.envPins.repoPinsSet,
                  envSecrets,
                  keys: fileKeyVault(keysDir(resolve(cfg.dataDir)), masterKey),
                }),
              },
            }
          : {}),
        listen: cfg.channel.tcp
          ? {
              tcp: {
                host: cfg.channel.tcp.host,
                port: cfg.channel.tcp.port,
                tls: {
                  cert: readFileSync(cfg.channel.tcp.certFile, "utf8"),
                  key: readFileSync(cfg.channel.tcp.keyFile, "utf8"),
                  ca: readFileSync(cfg.channel.tcp.caFile, "utf8"),
                  ...(cfg.channel.tcp.clientSha256
                    ? { clientSha256: cfg.channel.tcp.clientSha256 }
                    : {}),
                },
              },
            }
          : { unix: cfg.channel.socket || join(resolve(cfg.dataDir), "channel.sock") },
        log,
        socketGroup: env[LANE_SOCKET_GROUP_ENV] === "1",
      })
    : undefined;
  if (channel) log("release channel listening");
  // A freeze revokes the credentials of running publish jobs, not only the next request.
  const sweep = proxy
    ? setInterval(() => {
        void proxy.sweepFrozen().catch((e) => log(`sweep failed: ${String(e)}`));
        void proxy.sweepApprovals().catch((e) => log(`sweep failed: ${String(e)}`));
      }, cfg.pollMs)
    : undefined;
  lane.start(cfg.pollMs);
  log("release lane started");
  return {
    stop() {
      if (sweep) clearInterval(sweep);
      channel?.stop();
      void proxy?.stop();
      lane.stop();
      attest.close();
      db.close();
    },
  };
}
