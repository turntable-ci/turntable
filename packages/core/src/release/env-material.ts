// Key and certificate material from environment variables (#352). A shell-less host (Railway)
// cannot put a file on a service, so every key, certificate and CA of the release channel can come
// from a variable as well as from a file. At boot the value is written into a private temporary
// directory (mode 0700) as a file (mode 0600), the variable naming the file is pointed at it, and
// the variable holding the value is removed from the environment so a child process never
// inherits it. The values are never logged and never put in an error message.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One variable that can carry a file's content, and the `*_FILE` variable that names the file. */
export interface MaterialSpec {
  /** The variable holding the content (`*_PEM`, or the inline key). */
  value: string;
  /** The variable naming a file with the same content. */
  file: string;
}

/** The lane's channel certificate, key and client CA, as variables. */
export const LANE_CHANNEL_MATERIAL: readonly MaterialSpec[] = [
  {
    value: "TURNTABLE_RELEASE_CHANNEL_TLS_CERT_PEM",
    file: "TURNTABLE_RELEASE_CHANNEL_TLS_CERT_FILE",
  },
  {
    value: "TURNTABLE_RELEASE_CHANNEL_TLS_KEY_PEM",
    file: "TURNTABLE_RELEASE_CHANNEL_TLS_KEY_FILE",
  },
  { value: "TURNTABLE_RELEASE_CHANNEL_TLS_CA_PEM", file: "TURNTABLE_RELEASE_CHANNEL_TLS_CA_FILE" },
];

/**
 * What the main service (and a worker) holds to reach the lane: its own client certificate and
 * key, the CA that signed the lane's certificate (public), the request key and the config key.
 * Nothing the lane holds: not its server key, not its master key, not a signing key.
 */
export const MAIN_CHANNEL_MATERIAL: readonly MaterialSpec[] = [
  {
    value: "TURNTABLE_PUBLISH_CHANNEL_TLS_CERT_PEM",
    file: "TURNTABLE_PUBLISH_CHANNEL_TLS_CERT_FILE",
  },
  {
    value: "TURNTABLE_PUBLISH_CHANNEL_TLS_KEY_PEM",
    file: "TURNTABLE_PUBLISH_CHANNEL_TLS_KEY_FILE",
  },
  { value: "TURNTABLE_PUBLISH_CHANNEL_TLS_CA_PEM", file: "TURNTABLE_PUBLISH_CHANNEL_TLS_CA_FILE" },
  { value: "TURNTABLE_PUBLISH_CHANNEL_KEY", file: "TURNTABLE_PUBLISH_CHANNEL_KEY_FILE" },
  { value: "TURNTABLE_PUBLISH_CONFIG_KEY", file: "TURNTABLE_PUBLISH_CONFIG_KEY_FILE" },
];

let privateDir: string | undefined;

/** One private directory per process, removed when it exits. */
function dir(): string {
  if (privateDir) return privateDir;
  const d = mkdtempSync(join(tmpdir(), "tt-material-"));
  chmodSync(d, 0o700);
  const remove = (): void => rmSync(d, { recursive: true, force: true });
  process.once("exit", remove);
  privateDir = d;
  return d;
}

/**
 * Writes each variable in `specs` that is set to a 0600 file and points its `*_FILE` variable at
 * it, then removes the value variable from `env`. Setting both a value and its file is refused.
 * Returns the names of the variables it materialized (names only, never values).
 */
export function materializeEnvFiles(
  env: Record<string, string | undefined>,
  specs: readonly MaterialSpec[],
): string[] {
  const done: string[] = [];
  for (const spec of specs) {
    const raw = env[spec.value];
    if (raw === undefined) continue;
    delete env[spec.value];
    const value = raw.trim();
    if (value === "") continue;
    if (env[spec.file]?.trim()) {
      throw new Error(`${spec.value} and ${spec.file} are both set: use one`);
    }
    // A PEM pasted into a variable often carries literal "\n" escapes: restore the line breaks.
    const text =
      (value.includes("\\n") && !value.includes("\n") ? value.replace(/\\n/g, "\n") : value) + "\n";
    const path = join(dir(), spec.file.toLowerCase());
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600);
    env[spec.file] = path;
    done.push(spec.value);
  }
  return done;
}
