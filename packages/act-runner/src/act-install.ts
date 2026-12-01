import { ResponseTooLargeError, SsrfError, TooManyRedirectsError, safeFetch } from "@turntable/net";
import { InfraError } from "@turntable/provider-sdk";
import { PlanError } from "./plan";

/** nektos/act (MIT). Bump version and both hashes together, from the release's checksums.txt. */
export const ACT_VERSION = "v0.2.97";
export const ACT_RELEASES = {
  amd64: {
    asset: "act_Linux_x86_64.tar.gz",
    sha256: "67b4976a56f33ea7870b798912e738ec44eef38e7578ae7b532f2def1c73a5ad",
  },
  arm64: {
    asset: "act_Linux_arm64.tar.gz",
    sha256: "44d48e3d4a6409053fdec6fc6518322467d79a2d5be8f72c021b0421e2ac113d",
  },
} as const;

/** The act release tarball is about 12 MiB; the cap leaves room without being open-ended. */
const ACT_MAX_BYTES = 128 * 1024 * 1024;
/** A GitHub source tarball of one action commit. */
const ACTION_MAX_BYTES = 256 * 1024 * 1024;

/** An address the guard refused is deterministic (a policy failure); anything else is transient. */
export function netError(e: unknown, what: string): Error {
  return e instanceof SsrfError
    ? new PlanError("outbound-address", e.message)
    : new InfraError(what, e);
}

export type ActArch = keyof typeof ACT_RELEASES;

export interface ActTarball {
  bytes: Uint8Array;
  sha256: string;
}

export function archFromUname(machine: string): ActArch | undefined {
  const m = machine.trim();
  if (m === "x86_64" || m === "amd64") return "amd64";
  if (m === "aarch64" || m === "arm64") return "arm64";
  return undefined;
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const cache = new Map<ActArch, Uint8Array>();

/** Injection points for tests. */
export interface FetchDeps {
  fetch?: typeof safeFetch;
  sleep?: (ms: number) => Promise<void>;
  env?: Record<string, string | undefined>;
  /** Replaces the pinned sha256 and bypasses the process cache. Tests only. */
  pinSha256?: string;
}

/** Attempts per download, and the wait before each retry (plus up to 1 s of jitter). */
export const DOWNLOAD_ATTEMPTS = 3;
const BACKOFF_MS = [1_000, 4_000, 10_000];

/** A 5xx or 429 is transient; any other status is a definite answer. */
const retryableStatus = (status: number): boolean => status === 429 || status >= 500;

/**
 * Downloads a url with retries on network errors and HTTP 5xx/429. An SsrfError is a policy
 * failure and is never retried. The body is read inside the loop so a dropped connection retries.
 */
async function downloadWithRetry(
  url: string,
  maxBytes: number,
  deps: FetchDeps,
): Promise<Uint8Array> {
  const doFetch = deps.fetch ?? safeFetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: Error = new InfraError(`cannot download ${url}`);
  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await sleep((BACKOFF_MS[attempt - 1] ?? 10_000) + Math.floor(Math.random() * 1_000));
    }
    try {
      const res = await doFetch(url, { timeoutMs: 120_000, maxBytes });
      if (res.ok) return await res.bytes();
      last = new InfraError(`download ${url} failed: HTTP ${res.status}`);
      if (!retryableStatus(res.status)) throw last;
      // Release the connection before waiting for the retry.
      await res.body?.cancel().catch(() => undefined);
    } catch (e) {
      if (
        e instanceof SsrfError ||
        e instanceof ResponseTooLargeError ||
        e instanceof TooManyRedirectsError
      ) {
        throw netError(e, `cannot download ${url}`);
      }
      if (e === last) throw e;
      last = netError(e, `cannot download ${url}`);
    }
  }
  throw last;
}

/**
 * Returns the pinned act release, verified against the committed sha256. If TURNTABLE_ACT_TARBALL
 * names an existing file it is used instead of downloading (CI restores it from a cache); it is
 * checked against the same pin.
 */
export async function fetchAct(arch: ActArch, deps: FetchDeps = {}): Promise<ActTarball> {
  const rel = ACT_RELEASES[arch];
  const want = deps.pinSha256 ?? rel.sha256;
  const hit = deps.pinSha256 ? undefined : cache.get(arch);
  if (hit) return { bytes: hit, sha256: want };
  const local = (deps.env ?? process.env).TURNTABLE_ACT_TARBALL;
  let bytes: Uint8Array;
  let source: string;
  const file = local ? Bun.file(local) : undefined;
  if (file && (await file.exists())) {
    bytes = await file.bytes();
    source = local ?? "";
  } else {
    source = `https://github.com/nektos/act/releases/download/${ACT_VERSION}/${rel.asset}`;
    bytes = await downloadWithRetry(source, ACT_MAX_BYTES, deps);
  }
  const got = sha256Hex(bytes);
  if (got !== want) {
    throw new InfraError(
      `act checksum mismatch for ${rel.asset} (${source}): got ${got}, want ${want}`,
    );
  }
  if (!deps.pinSha256) cache.set(arch, bytes);
  return { bytes, sha256: want };
}

/** Sandbox script. Args: tarball sha256 root. Verifies again inside the sandbox, then unpacks. */
export const INSTALL_SH = `set -eu
f=$1; want=$2; root=$3
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$f" | cut -d' ' -f1)
else got=$(shasum -a 256 "$f" | cut -d' ' -f1); fi
[ "$got" = "$want" ] || { echo "act checksum mismatch: $got" >&2; exit 3; }
tar xzf "$f" -C "$root" act
chmod 0755 "$root/act"
mkdir -p "$root/repo"
tar xzf "$root/repo.tgz" --no-same-owner -C "$root/repo"
`;

/**
 * Sandbox script for a patch try run. Args: repo dir, patch file, guarded files and guarded
 * directories (each a newline-separated list; the root directory is `.`). Applies the diff to the
 * delivered repository and commits it, so the checkout stub (which checks out a commit, never the
 * working tree) delivers the patched files. `git apply` refuses a path outside the tree or under
 * `.git`. Afterwards git's own account of what changed is authoritative: a commit that touches
 * `.github/`, a guarded file, or an `action.yml` / `action.yaml` in a guarded directory fails the
 * job (exit 5), whatever the controller's parser made of the patch.
 */
export const APPLY_PATCH_SH = `set -eu
cd "$1"
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
if ! git -c core.hooksPath=/dev/null apply -p1 --index --whitespace=nowarn -- "$2"; then
  echo "the patch does not apply to the base commit" >&2
  exit 4
fi
git -c core.hooksPath=/dev/null -c user.name=turntable -c user.email=turntable@localhost -c commit.gpgsign=false commit -q --no-verify --allow-empty -m "turntable try patch"
files=\${3-}; dirs=\${4-}
bad=$(git -c core.quotePath=false diff --name-only --no-renames -z HEAD^ HEAD | tr '\\0' '\\n' | while IFS= read -r p; do
  low=$(printf '%s' "$p" | tr 'A-Z' 'a-z')
  case "$low" in .github/*|.git/*|.git) echo "$p"; continue;; esac
  if printf '%s\\n' "$files" | grep -Fxq -- "$p"; then echo "$p"; continue; fi
  case "$p" in */*) d=\${p%/*};; *) d=.;; esac
  case "\${p##*/}" in action.yml|action.yaml)
    if printf '%s\\n' "$dirs" | grep -Fxq -- "$d"; then echo "$p"; fi;;
  esac
done)
if [ -n "$bad" ]; then
  echo "the patch changes what the run executes: $bad" >&2
  exit 5
fi
`;

/** Fetches the source tarball of an action at an exact commit sha (never a tag or branch). */
export type ActionFetcher = (repo: string, sha: string) => Promise<Uint8Array>;

export function makeActionFetcher(deps: FetchDeps = {}): ActionFetcher {
  return async (repo, sha) => {
    if (!/^[0-9a-f]{40}$/.test(sha))
      throw new InfraError(`refusing to fetch ${repo} by non-sha ${sha}`);
    return downloadWithRetry(
      `https://codeload.github.com/${repo}/tar.gz/${sha}`,
      ACTION_MAX_BYTES,
      deps,
    );
  };
}

export const fetchActionTarball: ActionFetcher = makeActionFetcher();

/** Sandbox script. Args: tarball dir. Unpacks a GitHub source tarball (one top dir) into dir. */
export const EXTRACT_ACTION_SH = `set -eu
mkdir -p "$2"
tar xzf "$1" --strip-components=1 --no-same-owner -C "$2"
`;
