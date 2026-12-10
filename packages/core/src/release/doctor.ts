// The release service's side of the split-deploy doctor (#352), run by `turntable doctor --roles
// release`: what it must hold (its key, its own volume, its artifact source) and that it holds
// none of the main service's. It lives with the lane because it reads the lane's variables. Nothing
// here prints a value.
import { Database } from "bun:sqlite";
import { sql } from "drizzle-orm";
import { join } from "node:path";
import { keyFiles, mk, roleCheck, roleStanding, set } from "../doctor/split";
import { envSecretNames } from "./env-secrets";
import { parseEnvPins } from "./env-pins";
import type { DoctorCheck, DoctorInputs } from "../doctor/types";

/** The org ids that hold a built-in signing key: the sealed files are named `<org id>.<key>`. */
export function orgsWithSigningKey(names: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const n of names) {
    const dot = n.indexOf(".");
    if (dot > 0 && n.endsWith(".sealed")) ids.add(n.slice(0, dot));
  }
  return [...ids].sort();
}

/**
 * `release_lane_approvers`: an org that has a signing key here and no pinned approver here cannot
 * release at all (every signature fails with `signer:no_approval`, after the run, the gate and the
 * dry run passed). Warns for each such org. Reads the lane's own pins (variables and its file);
 * the main database's approver rows are not trusted and not read.
 */
export async function checkLaneApprovers(i: DoctorInputs, dataDir: string): Promise<DoctorCheck> {
  const id = "release_lane_approvers";
  const orgs = orgsWithSigningKey(keyFiles(i, join(dataDir, "keys")));
  if (orgs.length === 0)
    return mk("pass", id, "no org has a signing key on this service, so no approver is needed yet");
  let pins;
  try {
    pins = parseEnvPins(i.env);
  } catch {
    return mk(
      "warn",
      id,
      "the approver variables are invalid, so pinned approvers cannot be counted",
    );
  }
  const slugs = new Map<string, string>();
  if (i.db && Object.keys(pins.orgApprovers).length > 0) {
    for (const r of await i.db.all(sql`SELECT id, slug FROM orgs`))
      slugs.set(String(r.slug), String(r.id));
  }
  const filed = new Map<string, number>();
  const file = join(dataDir, "attested.db");
  if (i.fs.stat(file)) {
    let db: Database | undefined;
    try {
      db = new Database(file, { readonly: true });
      for (const r of db
        .query(
          "SELECT org_id AS org, COUNT(*) AS n FROM pinned_approvers WHERE revoked_at IS NULL GROUP BY org_id",
        )
        .all() as { org: string; n: number }[])
        filed.set(r.org, r.n);
    } catch {
      // No table yet: nothing was pinned through the file.
    } finally {
      db?.close();
    }
  }
  const none = orgs.filter((org) => {
    const scoped = Object.entries(pins.orgApprovers).some(
      ([slug, list]) => slugs.get(slug) === org && list.length > 0,
    );
    return pins.approvers.length === 0 && !scoped && (filed.get(org) ?? 0) === 0;
  });
  if (none.length === 0)
    return mk("pass", id, "every org with a signing key has a pinned approver on this service");
  return mk(
    "warn",
    id,
    `${none.length} org(s) with a signing key have no pinned approver on this service (${none.join(", ")}): every release is refused with signer:no_approval`,
    "Pin the approver's key from the device's own assertions: turntable release approver export --from-assertions a.json b.json, then put the entry in TURNTABLE_RELEASE_APPROVERS (or `release approver pin`). See docs/releasing.mdx.",
  );
}

/** The release service: its key, its own volume, its artifact source, a limited database role. */
export async function checkReleaseSplit(i: DoctorInputs): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const e = i.env;
  const hasKey = Boolean(set(e.TURNTABLE_RELEASE_MASTER_KEY));
  const keyFile = set(e.TURNTABLE_RELEASE_MASTER_KEY_FILE);
  const keyOk = hasKey || (keyFile !== undefined && i.fs.stat(keyFile) !== undefined);
  out.push(
    keyOk
      ? mk("pass", "release_master_key", "the release master key is set on this service")
      : mk(
          "fail",
          "release_master_key",
          "no release master key: TURNTABLE_RELEASE_MASTER_KEY (or a readable TURNTABLE_RELEASE_MASTER_KEY_FILE) is not set",
          "Generate 32 random bytes for this service (openssl rand -base64 32) and set TURNTABLE_RELEASE_MASTER_KEY. See docs/hosted.mdx.",
        ),
  );
  if (set(e.TURNTABLE_MASTER_KEY) || set(e.TURNTABLE_MASTER_KEY_FILE)) {
    out.push(
      mk(
        "fail",
        "release_holds_main_key",
        "this service holds the main service's master key",
        "Remove TURNTABLE_MASTER_KEY and TURNTABLE_MASTER_KEY_FILE: the release service has its own key and never needs the main one.",
      ),
    );
  }
  const dataDir = set(e.TURNTABLE_RELEASE_DATA_DIR);
  if (!dataDir) {
    out.push(
      mk(
        "fail",
        "release_data_dir",
        "TURNTABLE_RELEASE_DATA_DIR is not set",
        "Give the release service its own volume and set TURNTABLE_RELEASE_DATA_DIR to it.",
      ),
    );
  } else if (!i.fs.stat(dataDir)?.isDirectory || !i.fs.writable(dataDir)) {
    out.push(
      mk(
        "fail",
        "release_data_dir",
        "the release data directory does not exist or cannot be written by this process",
        "Mount the release service's own volume there and make it writable by the service user.",
      ),
    );
  } else {
    const n = keyFiles(i, join(dataDir, "keys")).length;
    out.push(await checkLaneApprovers(i, dataDir));
    out.push(
      n > 0
        ? mk(
            "pass",
            "release_data_dir",
            `the release data directory is writable and holds ${n} signing key file(s)`,
          )
        : mk(
            "warn",
            "release_data_dir",
            "the release data directory is writable but holds no signing key yet",
            "Generate the key on this service: turntable release init-key --org <slug> --name release. See docs/hosted.mdx.",
          ),
    );
  }
  const url = set(e.TURNTABLE_RELEASE_ARTIFACT_URL);
  const dir = set(e.TURNTABLE_RELEASE_ARTIFACT_DIR);
  if (url) {
    const hasToken = Boolean(
      set(e.TURNTABLE_RELEASE_ARTIFACT_TOKEN) || set(e.TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE),
    );
    out.push(
      hasToken
        ? mk(
            "pass",
            "release_artifacts",
            "artifact bytes are fetched from the main service over HTTP with a token",
          )
        : mk(
            "fail",
            "release_artifacts",
            "TURNTABLE_RELEASE_ARTIFACT_URL is set without a fetch token",
            "Set TURNTABLE_RELEASE_ARTIFACT_TOKEN, and the token's SHA-256 as TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256 on the main service.",
          ),
    );
  } else if (dir) {
    out.push(
      mk(
        "warn",
        "release_artifacts",
        "artifact bytes are read from a directory: that only works when this service shares a volume with the main service",
        "In a split deploy set TURNTABLE_RELEASE_ARTIFACT_URL (and a token) instead.",
      ),
    );
  } else {
    out.push(
      mk(
        "fail",
        "release_artifacts",
        "no artifact source: set TURNTABLE_RELEASE_ARTIFACT_URL with a token, or a directory",
        "See docs/hosted.mdx.",
      ),
    );
  }
  let fromEnv: string[] = [];
  let bad: string | undefined;
  try {
    fromEnv = envSecretNames(e);
  } catch (err) {
    bad = err instanceof Error ? err.message : "invalid";
  }
  if (bad !== undefined) {
    out.push(
      mk(
        "fail",
        "release_secrets_env",
        `the lane secret variables are invalid: ${bad}`,
        "Each secret needs its hosts, and the per-secret form needs a scope. See docs/hosted.mdx.",
      ),
    );
  } else if (
    fromEnv.length > 0 &&
    (set(e.TURNTABLE_MASTER_KEY) || set(e.TURNTABLE_MASTER_KEY_FILE))
  ) {
    out.push(
      mk(
        "warn",
        "release_secrets_env",
        `lane publish secrets (${fromEnv.join(", ")}) sit in the same environment as the main service's key: in one process, they are not kept off the main service`,
        "Run the release lane as its own service with its own environment. See docs/hosted.mdx.",
      ),
    );
  } else
    out.push(
      fromEnv.length > 0
        ? mk(
            "pass",
            "release_secrets_env",
            `lane publish secrets from this service's variables (names only): ${fromEnv.join(", ")}`,
          )
        : mk(
            "warn",
            "release_secrets_env",
            "no lane publish secret comes from this service's variables: they pass through the main service over the config channel",
            "Set TURNTABLE_RELEASE_SECRETS, or TURNTABLE_RELEASE_SECRET_<NAME> with _HOSTS and _SCOPE, on this service to keep them off the main service. See docs/hosted.mdx.",
          ),
    );
  return [...out, ...roleCheck("release", await roleStanding(i))];
}
