// `turntable release init-key --name <key>`: creates the release lane's built-in signing key,
// sealed under the release master key in the lane's own data directory, and prints the public key
// (to pin outside the server, and to verify releases with `turntable verify`).
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getApprover, getOrgBySlug, getProjectBySlug, openDatabase } from "../db";
import { releaseConfigFromEnv, releaseMasterKey } from "../roles";
import { AttestationStore } from "./attest";
import { recoverFromAssertions, type Assertion, type RecoveredKey } from "./assertion-key";
import { assertPinFacts, LaneConfig, validateRepo, validateTargetKey } from "./config";
import { initReleaseKey } from "./init-key";
import { fileKeyVault } from "./key-vault";
import { approverFromEntry, sha256Hex, EnvPinError, type ApproverEntry } from "./env-pins";
import { keysDir } from "./serve";
import { resolveData } from "./lane-layout";

export async function releaseCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "pin-repo") return pinRepo(rest);
  if (sub === "publish-target") return publishTarget(rest);
  if (sub === "cosign-key") return cosignKey(rest);
  if (sub === "approver") return approver(rest);
  if (sub === "approval-policy") return approvalPolicy(rest);
  if (sub === "cosign") return (await import("./cosign-cli")).releaseCosign(rest);
  if (sub !== "init-key") {
    console.error(
      "usage:\n  turntable release init-key --org <slug> --name <key> [--data-dir ./data]\n  turntable release pin-repo --org <slug> --project <slug> --repo <owner/name> [--data-dir ./data]\n  turntable release cosign <request-id> --dir <sigs> --url <https://host> [--project <slug>] [--token-file <path>] (send offline .sig files to a held release)\n  turntable release cosign-key set|remove|list --org <slug> --project <slug> [--name <key>] [...] (see docs/release-lane)\n  turntable release publish-target set|remove|list --org <slug> --project <slug> [--key <name>] [...] (see docs/release-lane)\n  turntable release approver pin|revoke|list --org <slug> [--id <approver id> --public-key-sha256 <hex> --forge-login <login> [--attested] [--aaguid <uuid>]]\n  turntable release approver export --name <name> (--key <private key file> | --public-key <base64> --kind webauthn --credential-id <id>) [--id <approver id>] [--forge-login <login>]\n  turntable release approver export --name <name> --from-assertions <a.json> <b.json> [--id <approver id>] [--forge-login <login>] (a passkey: the key is recovered from two of its own assertions)\n  turntable release approval-policy show|set --org <slug> [--env <name> --required <n> [--allow-author] [--key-policy any|hardware]]\nRuns with the release role's environment (TURNTABLE_RELEASE_*).",
    );
    return 2;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      org: { type: "string" },
      name: { type: "string" },
      "data-dir": { type: "string", default: "./data" },
    },
    strict: true,
  });
  if (!values.name || !values.org) throw new Error("--org <slug> and --name <key> are required");
  // The key is stored under the org's id: another org's project naming the same `builtin:<name>`
  // reaches its own key, never this one.
  const db = openDatabase(resolveData(values["data-dir"]).dbPath, { migrate: false });
  const org = await getOrgBySlug(db, values.org);
  db.close();
  if (!org) throw new Error(`no org with slug ${values.org}`);
  const cfg = releaseConfigFromEnv(process.env);
  // The CLI stays idempotent (a second run prints the existing public key); the op refuses.
  const pub = await initReleaseKey({
    vault: fileKeyVault(keysDir(cfg.dataDir), releaseMasterKey(cfg)),
    orgId: org.id,
    name: values.name,
    refuseExisting: false,
  });
  console.error(
    `key ${values.org}/${values.name}: keyid ${pub.keyid}. Pin this public key; it is not stored anywhere else you control.`,
  );
  console.log(pub.publicKeyPem.trim());
  return 0;
}

/**
 * Sets which repository a project releases from, in the lane's own file. The release lane asks
 * the forge about this repository only, and refuses a run whose row names another.
 */
async function pinRepo(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      org: { type: "string" },
      project: { type: "string" },
      repo: { type: "string" },
      "data-dir": { type: "string", default: "./data" },
    },
    strict: true,
  });
  if (!values.org || !values.project || !values.repo) {
    throw new Error("--org, --project and --repo are required");
  }
  validateRepo(values.repo);
  const cfg = releaseConfigFromEnv(process.env);
  const db = openDatabase(resolveData(values["data-dir"]).dbPath, { migrate: false });
  try {
    const org = await getOrgBySlug(db, values.org);
    if (!org) throw new Error(`no org with slug ${values.org}`);
    const project = await getProjectBySlug(db, { orgId: org.id }, values.project);
    if (!project) throw new Error(`no project ${values.project} in org ${values.org}`);
    const attest = new AttestationStore(join(resolve(cfg.dataDir), "attested.db"));
    try {
      const pinned = new LaneConfig({ attest }).pinRepo(org.id, project.id, values.repo);
      console.log(`${values.org}/${values.project} releases from ${pinned}`);
    } finally {
      attest.close();
    }
    return 0;
  } finally {
    db.close();
  }
}

const PUBLISH_USAGE = `usage:
  turntable release publish-target set --org <slug> --project <slug> --key <name> --kind npm \
      --package <name> --artifact <tarball artifact> --secret <vault secret> [--tag latest] \
      [--access public|restricted] --accept-long-lived-token
  turntable release publish-target set --org <slug> --project <slug> --key <name> --kind github-release \
      [--assets <a,b,...>] [--asset-artifacts <a,b,...>] [--provenance-asset <name>|none]
  turntable release publish-target set --org <slug> --project <slug> --key <name> --kind oci-image \
      --registry ghcr.io --repository <owner/name> --manifest <manifest artifact> --tags v1,latest \
      --username <registry user> --secret <vault secret> [--realm-host <token host>]
  (npm and github-release also take --mode strict|compat; an image is always compat)
  turntable release publish-target remove --org <slug> --project <slug> --key <name>
  turntable release publish-target list --org <slug> --project <slug>
Targets are stored in the release lane's own file, never in the workflow. An npm target uses a
long-lived registry token (npm has no tokenless path for a self-hosted issuer), so it needs
--accept-long-lived-token.`;

/** Sets, removes or lists the project's publish declaration in the lane's own file. */
async function publishTarget(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  const { values } = parseArgs({
    args: rest,
    options: {
      org: { type: "string" },
      project: { type: "string" },
      key: { type: "string" },
      kind: { type: "string" },
      package: { type: "string" },
      artifact: { type: "string" },
      secret: { type: "string" },
      tag: { type: "string" },
      access: { type: "string" },
      assets: { type: "string" },
      "asset-artifacts": { type: "string" },
      "provenance-asset": { type: "string" },
      "accept-long-lived-token": { type: "boolean" },
      mode: { type: "string" },
      registry: { type: "string" },
      repository: { type: "string" },
      manifest: { type: "string" },
      tags: { type: "string" },
      username: { type: "string" },
      "realm-host": { type: "string" },
      "data-dir": { type: "string", default: "./data" },
    },
    strict: true,
  });
  if (!["set", "remove", "list"].includes(action ?? "") || !values.org || !values.project) {
    console.error(PUBLISH_USAGE);
    return 2;
  }
  const cfg = releaseConfigFromEnv(process.env);
  const db = openDatabase(resolveData(values["data-dir"]).dbPath, { migrate: false });
  try {
    const org = await getOrgBySlug(db, values.org);
    if (!org) throw new Error(`no org with slug ${values.org}`);
    const project = await getProjectBySlug(db, { orgId: org.id }, values.project);
    if (!project) throw new Error(`no project ${values.project} in org ${values.org}`);
    const attest = new AttestationStore(join(resolve(cfg.dataDir), "attested.db"));
    try {
      if (action === "list") {
        for (const [k, t] of Object.entries(attest.publishTargets(org.id, project.id))) {
          console.log(`${k}: ${JSON.stringify(t)}`);
        }
        return 0;
      }
      const config = new LaneConfig({ attest });
      const key = validateTargetKey(values.key);
      if (action === "remove") {
        const gone = config.removeTarget(org.id, project.id, key);
        console.log(gone ? `removed ${key}` : `no target ${key}`);
        return gone ? 0 : 1;
      }
      const list = (v: string | undefined): string[] =>
        (v ?? "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
      const target = config.setTarget(org.id, project.id, key, {
        kind: values.kind,
        mode: values.mode,
        package: values.package,
        artifact: values.artifact,
        secret: values.secret,
        tag: values.tag,
        access: values.access,
        assets: list(values.assets),
        asset_artifacts: list(values["asset-artifacts"]),
        provenance_asset: values["provenance-asset"],
        accept_long_lived_token: values["accept-long-lived-token"],
        registry: values.registry,
        repository: values.repository,
        manifest: values.manifest,
        tags: list(values.tags),
        username: values.username,
        realm_host: values["realm-host"],
      });
      console.log(`${values.org}/${values.project}: ${key} = ${JSON.stringify(target)}`);
      return 0;
    } finally {
      attest.close();
    }
  } finally {
    db.close();
  }
}

const COSIGN_USAGE = `usage:
  turntable release cosign-key set --org <slug> --project <slug> --name <key> --public-key-file <pem> \
      --signs <file> --output-name <asset name> [--format detached-der-p256-sha256] \
      [--manifest-binaries]
  turntable release cosign-key remove --org <slug> --project <slug> --name <key>
  turntable release cosign-key list --org <slug> --project <slug>
A thin client of the release_cosign_key_* operations (the same LaneConfig code the web app's
Release lane page calls). Public keys only, stored in the release lane's own file. A configured key means every release of
the project needs a valid co-signature from it, verified by the lane.`;

/** Sets, removes or lists the project's co-signing keys (public material) in the lane's own file. */
async function cosignKey(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  const { values } = parseArgs({
    args: rest,
    options: {
      org: { type: "string" },
      project: { type: "string" },
      name: { type: "string" },
      "public-key-file": { type: "string" },
      signs: { type: "string" },
      "output-name": { type: "string" },
      format: { type: "string" },
      "manifest-binaries": { type: "boolean" },
      "data-dir": { type: "string", default: "./data" },
    },
    strict: true,
  });
  if (!["set", "remove", "list"].includes(action ?? "") || !values.org || !values.project) {
    console.error(COSIGN_USAGE);
    return 2;
  }
  const cfg = releaseConfigFromEnv(process.env);
  const db = openDatabase(resolveData(values["data-dir"]).dbPath, { migrate: false });
  try {
    const org = await getOrgBySlug(db, values.org);
    if (!org) throw new Error(`no org with slug ${values.org}`);
    const project = await getProjectBySlug(db, { orgId: org.id }, values.project);
    if (!project) throw new Error(`no project ${values.project} in org ${values.org}`);
    const attest = new AttestationStore(join(resolve(cfg.dataDir), "attested.db"));
    try {
      const config = new LaneConfig({ attest });
      if (action === "list") {
        for (const k of config.listCosignKeys(org.id, project.id)) {
          // The fingerprint, never the key.
          console.log(
            `${k.name}: key_id ${k.key_id} signs ${k.signs} -> ${k.output_name} (${k.format}${k.manifest ? ", manifest of binaries" : ""})`,
          );
        }
        return 0;
      }
      if (!values.name) throw new Error("--name is required");
      if (action === "remove") {
        const gone = config.removeCosignKey(org.id, project.id, values.name);
        console.log(gone ? `removed ${values.name}` : `no co-signing key ${values.name}`);
        return gone ? 0 : 1;
      }
      if (!values["public-key-file"]) throw new Error("--public-key-file is required");
      const key = config.setCosignKey(org.id, project.id, {
        name: values.name,
        public_key_pem: readFileSync(values["public-key-file"], "utf8"),
        signs: values.signs,
        output_name: values["output-name"],
        format: values.format ?? "detached-der-p256-sha256",
        ...(values["manifest-binaries"] ? { manifest: { shape: "binaries-map" } } : {}),
      });
      console.log(
        `${values.org}/${values.project}: ${key.name} key_id ${key.key_id} signs ${key.signs} -> ${key.output_name}`,
      );
      return 0;
    } finally {
      attest.close();
    }
  } finally {
    db.close();
  }
}

/** Opens the lane's own file and the main database (read, to resolve the org and copy a key). */
async function withLane<T>(
  args: string[],
  extra: Record<string, { type: "string" | "boolean" }>,
  f: (c: {
    values: Record<string, string | boolean | undefined>;
    org: { id: string };
    db: ReturnType<typeof openDatabase>;
    config: LaneConfig;
  }) => Promise<T>,
): Promise<T> {
  const { values } = parseArgs({
    args,
    options: {
      org: { type: "string" },
      "data-dir": { type: "string", default: "./data" },
      ...extra,
    },
    strict: true,
  });
  if (!values.org) throw new Error("--org <slug> is required");
  const cfg = releaseConfigFromEnv(process.env);
  const db = openDatabase(resolveData(String(values["data-dir"])).dbPath, { migrate: false });
  try {
    const org = await getOrgBySlug(db, values.org as string);
    if (!org) throw new Error(`no org with slug ${String(values.org)}`);
    const attest = new AttestationStore(join(resolve(cfg.dataDir), "attested.db"));
    try {
      return await f({ values, org, db, config: new LaneConfig({ attest }) });
    } finally {
      attest.close();
    }
  } finally {
    db.close();
  }
}

/**
 * Pins, revokes or lists the approver keys the lane trusts. The key is copied from the main
 * database only to save typing: the operator confirms its fingerprint, so a row swapped there
 * after enrolment is refused here.
 */
async function approver(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  if (verb === "export") return approverExport(rest);
  if (verb !== "pin" && verb !== "revoke" && verb !== "list") {
    console.error(
      "usage: turntable release approver pin --org <slug> --id <approver id> --public-key-sha256 <hex> --forge-login <login> [--attested] [--aaguid <uuid>]\n       turntable release approver revoke --org <slug> --id <approver id>\n       turntable release approver list --org <slug>",
    );
    return 2;
  }
  return withLane(
    rest,
    {
      id: { type: "string" },
      "public-key-sha256": { type: "string" },
      "forge-login": { type: "string" },
      attested: { type: "boolean" },
      aaguid: { type: "string" },
    },
    async ({ values, org, db, config }) => {
      if (verb === "list") {
        for (const a of config.listApprovers(org.id))
          console.log(
            `${a.id}\t${a.person}\t${a.forge_login ?? "-"}\t${a.kind}\t${a.public_key_sha256}${a.revoked ? "\trevoked" : ""}`,
          );
        return 0;
      }
      if (!values.id) throw new Error("--id <approver id> is required");
      if (verb === "revoke") {
        console.log(config.revokeApprover(org.id, String(values.id)) ? "revoked" : "not pinned");
        return 0;
      }
      if (!values["public-key-sha256"]) throw new Error("--public-key-sha256 is required");
      if (!values["forge-login"]) throw new Error("--forge-login is required");
      const row = await getApprover(db, org.id, String(values.id));
      if (!row || row.revokedAt !== null) throw new Error("no such active approver in that org");
      // The row is main's to write: confirm every fact that decides who the approval counts as.
      assertPinFacts(row, {
        forgeLogin: String(values["forge-login"]),
        attested: values.attested === true,
        aaguid: values.aaguid === undefined ? undefined : String(values.aaguid),
      });
      const v = config.pinApprover(
        org.id,
        {
          id: row.id,
          kind: row.kind,
          publicKey: row.publicKey,
          alg: row.alg,
          person: row.person,
          forgeLogin: row.forgeLogin,
          credentialId: row.credentialId,
          aaguid: row.aaguid,
          attested: row.attested,
        },
        String(values["public-key-sha256"]),
      );
      console.log(
        `pinned ${v.id} (${v.person}, forge login ${row.forgeLogin ?? "-"}, ${row.attested ? "hardware-attested" : "not attested"})`,
      );
      return 0;
    },
  );
}

/**
 * Reads two assertion files and recovers the passkey's key from them alone. The key is then
 * checked a second time here, with node's own verifier, against both assertions before anything
 * is printed. Each file is one JSON object: credential_id, client_data_json, authenticator_data
 * and signature, all base64url (the web page's output).
 */
async function recoverFromFiles(fa: string, fb: string): Promise<RecoveredKey> {
  const read = (f: string): Assertion => {
    const v = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
    for (const k of ["credential_id", "client_data_json", "authenticator_data", "signature"])
      if (typeof v[k] !== "string") throw new Error(`${f}: ${k} is missing`);
    return v as Assertion;
  };
  const [a, b] = [read(fa), read(fb)];
  const rec = await recoverFromAssertions(a, b);
  const pub = createPublicKey({
    key: Buffer.from(rec.publicKey, "base64"),
    format: "der",
    type: "spki",
  });
  for (const x of [a, b]) {
    const authData = Buffer.from(x.authenticator_data, "base64url");
    const hash = createHash("sha256").update(Buffer.from(x.client_data_json, "base64url")).digest();
    if (
      !verify("sha256", Buffer.concat([authData, hash]), pub, Buffer.from(x.signature, "base64url"))
    )
      throw new Error("the recovered key does not verify an assertion");
  }
  return rec;
}

/**
 * `turntable release approver export`: run on the approver's own machine. Prints the JSON entry
 * for TURNTABLE_RELEASE_APPROVERS, with the key's fingerprint computed here from the key itself,
 * so the operator pastes into the release service's variables a fingerprint that never came from
 * the main service. Reads no database and no lane variables; prints no private key.
 */
async function approverExport(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "from-assertions": { type: "boolean" },
      name: { type: "string" },
      key: { type: "string" },
      "public-key": { type: "string" },
      kind: { type: "string" },
      "credential-id": { type: "string" },
      id: { type: "string" },
      "forge-login": { type: "string" },
      alg: { type: "string" },
      aaguid: { type: "string" },
      attested: { type: "boolean" },
    },
    strict: true,
  });
  try {
    if (!values.name) throw new Error("--name is required");
    if (values["from-assertions"]) {
      if (
        values.key ||
        values["public-key"] ||
        values["credential-id"] ||
        values.kind ||
        values.alg
      )
        throw new Error("--from-assertions takes the key and credential from the assertions alone");
      if (positionals.length !== 2)
        throw new Error("--from-assertions needs two files: a.json b.json");
      const rec = await recoverFromFiles(positionals[0]!, positionals[1]!);
      const entry: ApproverEntry = {
        name: values.name,
        kind: "webauthn",
        public_key: rec.publicKey,
        public_key_sha256: sha256Hex(rec.publicKey),
        credential_id: rec.credentialId,
        alg: "ES256",
        ...(values.id ? { id: values.id } : {}),
        ...(values["forge-login"] ? { forge_login: values["forge-login"] } : {}),
        ...(values.aaguid ? { aaguid: values.aaguid } : {}),
        ...(values.attested ? { attested: true } : {}),
      };
      approverFromEntry(entry, "entry");
      console.log(JSON.stringify(entry));
      console.error(
        "The key was recovered from the two assertions and verified against both. Paste this object into the list in TURNTABLE_RELEASE_APPROVERS on the release service (a JSON list of such objects).",
      );
      return 0;
    }
    if (positionals.length > 0) throw new Error("unexpected argument (see --from-assertions)");
    if (!values.key === !values["public-key"])
      throw new Error("give exactly one of --key <private key file> and --public-key <base64>");
    const kind = values.kind ?? (values.key ? "ed25519" : "");
    if (kind !== "ed25519" && kind !== "webauthn")
      throw new Error("--kind must be ed25519 or webauthn");
    const publicKey = values.key
      ? createPublicKey(readFileSync(values.key, "utf8"))
          .export({ type: "spki", format: "der" })
          .toString("base64")
      : String(values["public-key"]).trim();
    const entry: ApproverEntry = {
      name: values.name,
      kind,
      public_key: publicKey,
      public_key_sha256: sha256Hex(publicKey),
      ...(values["credential-id"] ? { credential_id: values["credential-id"] } : {}),
      ...(values.id ? { id: values.id } : {}),
      ...(values["forge-login"] ? { forge_login: values["forge-login"] } : {}),
      ...(values.alg ? { alg: values.alg as "ES256" | "EdDSA" } : {}),
      ...(values.aaguid ? { aaguid: values.aaguid } : {}),
      ...(values.attested ? { attested: true } : {}),
    };
    // The same checks the lane makes at boot, so a bad entry is found here and not there.
    approverFromEntry(entry, "entry");
    console.log(JSON.stringify(entry));
    console.error(
      "Paste this object into the list in TURNTABLE_RELEASE_APPROVERS on the release service (a JSON list of such objects).",
    );
    return 0;
  } catch (e) {
    console.error(
      `turntable release approver export: ${e instanceof EnvPinError || e instanceof Error ? e.message : "failed"}`,
    );
    return 1;
  }
}

/** Shows or sets the approval policy the lane holds (one environment per call). */
async function approvalPolicy(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  if (verb !== "show" && verb !== "set") {
    console.error(
      "usage: turntable release approval-policy show --org <slug>\n       turntable release approval-policy set --org <slug> --env <name> --required <n> [--allow-author] [--key-policy any|hardware]\n       turntable release approval-policy set --org <slug> --key-mode any|hardware [--presets a,b] [--aaguids x,y]",
    );
    return 2;
  }
  return withLane(
    rest,
    {
      env: { type: "string" },
      required: { type: "string" },
      "allow-author": { type: "boolean" },
      "key-policy": { type: "string" },
      "key-mode": { type: "string" },
      presets: { type: "string" },
      aaguids: { type: "string" },
    },
    async ({ values, org, config }) => {
      const cur = config.approvalPolicy(org.id) ?? {
        environments: {},
        keyPolicy: { mode: "any" as const, presets: [], aaguids: [] },
      };
      if (verb === "show") {
        console.log(JSON.stringify(cur, null, 2));
        return 0;
      }
      const next = structuredClone(cur);
      if (values.env) {
        next.environments[String(values.env)] = {
          required: Number(values.required),
          allow_author_approval: values["allow-author"] === true,
          key_policy: values["key-policy"] === "hardware" ? "hardware" : "any",
        };
      }
      if (values["key-mode"]) {
        next.keyPolicy = {
          mode: values["key-mode"] === "hardware" ? "hardware" : "any",
          presets: values.presets ? String(values.presets).split(",") : [],
          aaguids: values.aaguids ? String(values.aaguids).split(",") : [],
        };
      }
      config.setApprovalPolicy(org.id, next);
      console.log("approval policy set");
      return 0;
    },
  );
}
