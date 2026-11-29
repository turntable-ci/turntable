// Where the cache blobs live. The cache is disposable (a miss rebuilds an entry), so an operator
// may put it on a volume that is not backed up. The directory holds job-written bytes, so it must
// never be somewhere a job can reach: a path inside a workspace or the sandbox mount is refused.
import { chmod, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Roots a sandbox or its workspace can be mounted at, besides the server's own working dir. */
const SANDBOX_ROOTS = ["/workspace", "/github", "/home/runner/work", "/mnt/sandbox"];

const inside = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The real path of `p`, resolving symlinks through the deepest ancestor that exists. */
async function realish(p: string): Promise<string> {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(await realpath(cur), ...rest.toReversed());
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      rest.push(basename(cur));
      cur = up;
    }
  }
}

/**
 * Validates `TURNTABLE_CACHE_DIR` and creates it 0700. The path must be absolute and not inside the
 * server's working directory, a workspace or the sandbox mount (symlinks resolved), and an existing
 * directory is tightened to 0700. Throws a message without a secret in it.
 */
export async function prepareCacheDir(
  dir: string,
  opts: { cwd?: string; home?: string } = {},
): Promise<string> {
  if (!isAbsolute(dir)) throw new Error("TURNTABLE_CACHE_DIR must be an absolute path");
  const real = await realish(dir);
  const home = opts.home ?? homedir();
  const roots = [
    // A cwd of "/" (systemd's default) would forbid every path, so it is not a root.
    ...((opts.cwd ?? process.cwd()) === "/" ? [] : [opts.cwd ?? process.cwd()]),
    ...SANDBOX_ROOTS,
    join(home, ".cache", "act"),
    "/root/.cache/act",
  ];
  for (const r of roots) {
    if (inside(real, resolve(r)) || inside(real, await realish(r)))
      throw new Error(
        "TURNTABLE_CACHE_DIR must not be inside a workspace or the sandbox mount: jobs could reach it",
      );
  }
  await mkdir(real, { recursive: true, mode: 0o700 });
  if (!(await stat(real)).isDirectory()) throw new Error("TURNTABLE_CACHE_DIR is not a directory");
  try {
    await chmod(real, 0o700);
  } catch (e) {
    // After a privilege drop a root-owned volume cannot be tightened: say what to do.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES")
      throw new Error(
        "TURNTABLE_CACHE_DIR must be owned by the user the server runs as (the TURNTABLE_DROP_PRIVILEGES uid); chown the volume before starting",
      );
    throw e;
  }
  return real;
}
