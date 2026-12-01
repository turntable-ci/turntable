// Which common tools a sandbox snapshot has (#830). One `command -v` pass over a fixed list on a
// snapshot's first use; the result is stored per snapshot so `preview_workflows` can name the
// commands a job calls that the snapshot lacks. The list is fixed: nothing from a workflow or a
// repo reaches the probe, and only names from this list can come back.
import type { Provider } from "@turntable/provider-sdk";

/** The commands the probe asks about, and so the only ones a preview can report as missing. */
export const PROBE_TOOLS: readonly string[] = [
  "make",
  "jq",
  "docker",
  "git",
  "curl",
  "wget",
  "unzip",
  "zip",
  "tar",
  "gzip",
  "xz",
  "rsync",
  "ssh",
  "openssl",
  "python",
  "python3",
  "pip",
  "pip3",
  "node",
  "npm",
  "npx",
  "yarn",
  "pnpm",
  "bun",
  "go",
  "cargo",
  "rustc",
  "java",
  "mvn",
  "gradle",
  "ruby",
  "gem",
  "bundle",
  "php",
  "composer",
  "dotnet",
  "gcc",
  "g++",
  "cc",
  "cmake",
  "sqlite3",
  "psql",
  "shellcheck",
];

const PROBE_SH = String.raw`for t in "$@"; do command -v "$t" >/dev/null 2>&1 && echo "have $t"; done; exit 0`;

const dec = new TextDecoder();

/**
 * The probe tools found in the sandbox, or undefined when the probe could not run (so nothing is
 * recorded and the next job tries again).
 */
export async function probeTools(
  provider: Provider,
  sandboxId: string,
  o: { pollMs?: number; timeoutSeconds?: number; signal?: AbortSignal | undefined } = {},
): Promise<string[] | undefined> {
  const timeoutSeconds = o.timeoutSeconds ?? 20;
  const { execId } = await provider.exec.start(sandboxId, {
    argv: ["sh", "-c", PROBE_SH, "tools", ...PROBE_TOOLS],
    timeoutSeconds,
  });
  const deadline = Date.now() + (timeoutSeconds + 10) * 1000;
  for (;;) {
    if (o.signal?.aborted) return undefined;
    const s = await provider.exec.status(sandboxId, execId);
    if (s.state !== "running") {
      if (s.state !== "exited" || s.exitCode !== 0) return undefined;
      const logs = await provider.exec.logs(sandboxId, execId, { fromOffset: 0, maxBytes: 8192 });
      // Output comes from inside the sandbox: keep only names the probe asked about.
      const known = new Set(PROBE_TOOLS);
      const found = new Set<string>();
      for (const line of dec.decode(logs.bytes).split("\n")) {
        const m = /^have (\S+)$/.exec(line.trim());
        if (m && known.has(m[1]!)) found.add(m[1]!);
      }
      return [...found];
    }
    if (Date.now() > deadline) return undefined;
    await Bun.sleep(o.pollMs ?? 250);
  }
}
