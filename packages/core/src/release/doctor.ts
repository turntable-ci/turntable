// The release service's side of the split-deploy doctor (#352), run by `turntable doctor --roles
// release`: what it must hold (its key, its own volume, its artifact source) and that it holds
// none of the main service's. It lives with the lane because it reads the lane's variables. Nothing
// here prints a value.
import { join } from "node:path";
import { keyFiles, mk, roleCheck, roleStanding, set } from "../doctor/split";
import { envSecretNames } from "./env-secrets";
import { parseEnvPins } from "./env-pins";
import type { DoctorCheck, DoctorInputs } from "../doctor/types";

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

/**
 * Warns when this service's own environment waives human release approval for an org (#1070).
 * Nothing at all when none does. An unreadable pin is the boot's failure, not this check's.
 */
export function checkReleaseAutoApprove(i: DoctorInputs): DoctorCheck[] {
  let orgs: string[];
  try {
    orgs = Object.entries(parseEnvPins(i.env).orgPolicies)
      .filter(([, p]) => p.auto)
      .map(([slug]) => slug)
      .toSorted();
  } catch {
    return [];
  }
  if (orgs.length === 0) return [];
  return [
    mk(
      "warn",
      "release_auto_approve",
      `releases of ${orgs.join(", ")} are signed with no human approval (TURNTABLE_RELEASE_APPROVAL_POLICY)`,
      "Remove the org from TURNTABLE_RELEASE_APPROVAL_POLICY on the release service to require approvals again. Each such signing is audited and notified.",
    ),
  ];
}
