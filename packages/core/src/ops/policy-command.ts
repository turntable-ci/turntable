import { loadSettingsRuntime } from "../settings/boot";
import { parseArgs } from "node:util";
import { openDatabase } from "../db";
import { GithubClient } from "../poll/github";
import { policyCommand as actionPolicyCommand } from "../pins/cli";
import {
  POLICY_USAGE,
  setCacheReleaseRestorePolicy,
  setChecksModePolicy,
  setPublicRunsPolicy,
  showPublicRuns,
  setOidcAudiencesPolicy,
  showOidcAudiences,
  setIngestPolicy,
  setSandboxPolicy,
  showIngest,
  showSandbox,
  setSigningPolicy,
  showChecksMode,
  showSigning,
  setEgressPolicy,
  setPolicy,
  showEgress,
  showPolicy,
} from "./policy-cli";
import { resolveData } from "../release/lane-layout";

/** `--var NAME=value` (repeatable) into a record; a repeat of a name or a missing `=` is an error. */
function parseVars(raw: string[] | undefined): Record<string, string> | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const item of raw) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new Error(`--var wants NAME=value, got ${JSON.stringify(item)}`);
    const name = item.slice(0, eq);
    if (Object.hasOwn(out, name)) throw new Error(`--var ${name} is given twice`);
    out[name] = item.slice(eq + 1);
  }
  return out;
}

/** `--splits-json '<json>'` into the value the settings schema validates; bad JSON is an error. */
function parseSplits(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("--splits-json is not valid JSON");
  }
}

async function ownPolicy(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      org: { type: "string", default: "local" },
      project: { type: "string" },
      egress: { type: "string" },
      "sandbox-snapshot": { type: "string" },
      "max-concurrent": { type: "string" },
      "untrusted-run-approval": { type: "string" },
      config: { type: "string" },
      "checks-mode": { type: "string" },
      "public-runs": { type: "string" },
      "oidc-audiences": { type: "string" },
      ingest: { type: "string" },
      workflow: { type: "string" },
      "default-branch": { type: "string" },
      "pr-mode": { type: "string" },
      authors: { type: "string" },
      "merge-queue": { type: "boolean", default: false },
      "every-push": { type: "boolean", default: false },
      "push-branches": { type: "string" },
      "cache-release-restore": { type: "string" },
      "tag-refs": { type: "string" },
      var: { type: "string", multiple: true },
      "splits-json": { type: "string" },
      "release-refs": { type: "string" },
      "signing-key": { type: "string" },
      "signing-environment": { type: "string" },
      "data-dir": { type: "string", default: "./data" },
    },
    allowPositionals: true,
    strict: true,
  });
  const [sub, key, value] = positionals;
  if (sub !== "show" && sub !== "set") {
    console.error(POLICY_USAGE);
    process.exit(2);
  }
  const db = openDatabase(resolveData(values["data-dir"]).dbPath);
  try {
    if (sub === "show") {
      const p = await showPolicy(db, values.org);
      console.log(`approve-run-min-role: ${p.approveRunMinRole}`);
      for (const e of await showEgress(db, values.org))
        console.log(`egress ${e.project}: ${e.egress}`);
      for (const x of await showSigning(db, values.org)) {
        console.log(
          `signing ${x.project}: release refs ${x.releaseRefs.join(", ")}; key ${x.signingKey ?? "(none)"}; approval environment ${x.environment}`,
        );
      }
      for (const x of await showSandbox(
        db,
        values.org,
        loadSettingsRuntime({ config: values.config }),
      ))
        console.log(
          `sandbox ${x.project}: snapshot ${x.settings.sandboxSnapshot ?? "(default)"}; max concurrent ${x.settings.maxConcurrent ?? "(no project limit)"}; untrusted run approval ${x.settings.untrustedRunApproval}`,
        );
      for (const c of await showChecksMode(
        db,
        values.org,
        loadSettingsRuntime({ config: values.config }),
      ))
        console.log(`checks-mode ${c.project}: ${c.mode}`);
      for (const p of await showPublicRuns(db, values.org))
        console.log(`public-runs ${p.project}: ${p.on ? "on" : "off"}`);
      for (const o of await showOidcAudiences(db, values.org))
        console.log(
          `oidc-audiences ${o.project}: ${o.audiences ? o.audiences.join(", ") || "(none allowed)" : "any"}`,
        );
      for (const i of await showIngest(db, values.org)) {
        console.log(
          `ingest ${i.project}: ${i.ingest ? `on (${i.ingest.workflow}, pr-mode ${i.ingest.prMode}, authors ${i.ingest.authors.join(",") || "(none)"}, merge queue ${i.ingest.mergeQueue}, tag refs ${i.ingest.tagRefs.join(",") || "(none)"}, vars ${Object.keys(i.ingest.vars ?? {}).join(",") || "(none)"}, splits ${(i.ingest.splits ?? []).map((s) => `${s.job}x${s.shards.length}`).join(",") || "(none)"})` : "off"}`,
        );
      }
    } else if (
      values["release-refs"] !== undefined ||
      values["signing-key"] !== undefined ||
      values["signing-environment"] !== undefined
    ) {
      const refs = values["release-refs"];
      for (const r of await setSigningPolicy(db, values.org, values.project, {
        releaseRefs:
          refs === undefined
            ? undefined
            : refs
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
        signingKey: values["signing-key"],
        environment: values["signing-environment"],
      })) {
        console.error(
          `signing ${r.project}: release refs ${r.releaseRefs.join(", ")}; key ${r.signingKey ?? "(none)"}; approval environment ${r.environment}`,
        );
      }
    } else if (
      values["sandbox-snapshot"] !== undefined ||
      values["max-concurrent"] !== undefined ||
      values["untrusted-run-approval"] !== undefined
    ) {
      const r = await setSandboxPolicy(
        db,
        values.org,
        values.project,
        {
          sandboxSnapshot: values["sandbox-snapshot"],
          maxConcurrent: values["max-concurrent"],
          untrustedRunApproval: values["untrusted-run-approval"],
        },
        loadSettingsRuntime({ config: values.config }),
      );
      console.error(
        `sandbox ${r.project}: snapshot ${r.from.sandboxSnapshot ?? "(default)"} -> ${r.to.sandboxSnapshot ?? "(default)"}; max concurrent ${r.from.maxConcurrent ?? "none"} -> ${r.to.maxConcurrent ?? "none"}; untrusted run approval ${r.from.untrustedRunApproval} -> ${r.to.untrustedRunApproval}`,
      );
    } else if (values.ingest !== undefined) {
      const r = await setIngestPolicy(db, values.org, values.project, values.ingest, {
        workflow: values.workflow,
        defaultBranch: values["default-branch"],
        prMode: values["pr-mode"],
        authors: values.authors
          ?.split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        mergeQueue: values["merge-queue"],
        vars: parseVars(values.var),
        splits: parseSplits(values["splits-json"]),
        tagRefs: values["tag-refs"]
          ?.split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        everyPush: values["every-push"],
        pushBranches: values["push-branches"]
          ?.split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        // Asked once, now; the token (optional, for private repos) comes from the environment.
        resolveDefaultBranch: (repo) =>
          new GithubClient({
            baseUrl: "https://api.github.com",
            token: process.env.TURNTABLE_GITHUB_TOKEN?.trim() || undefined,
          }).repoDefaultBranch(repo),
      });
      console.error(`ingest ${r.project}: ${r.from ? "on" : "off"} -> ${r.to ? "on" : "off"}`);
    } else if (values["cache-release-restore"] !== undefined) {
      for (const r of await setCacheReleaseRestorePolicy(
        db,
        values.org,
        values.project,
        values["cache-release-restore"],
      )) {
        console.error(`cache-release-restore ${r.project}: ${r.from} -> ${r.to}`);
      }
    } else if (values["oidc-audiences"] !== undefined) {
      for (const r of await setOidcAudiencesPolicy(
        db,
        values.org,
        values.project,
        values["oidc-audiences"],
      )) {
        console.error(
          `oidc-audiences ${r.project}: ${r.from ? r.from.join(",") : "any"} -> ${r.to ? r.to.join(",") : "any"}`,
        );
      }
    } else if (values["checks-mode"] !== undefined) {
      for (const r of await setChecksModePolicy(
        db,
        values.org,
        values.project,
        values["checks-mode"],
        loadSettingsRuntime({ config: values.config }),
      )) {
        console.error(`checks-mode ${r.project}: ${r.from} -> ${r.to}`);
      }
    } else if (values["public-runs"] !== undefined) {
      for (const r of await setPublicRunsPolicy(
        db,
        values.org,
        values.project,
        values["public-runs"],
      )) {
        console.error(
          `public-runs ${r.project}: ${r.from ? "on" : "off"} -> ${r.to ? "on" : "off"}`,
        );
      }
    } else if (values.egress !== undefined) {
      for (const r of await setEgressPolicy(db, values.org, values.project, values.egress)) {
        console.error(`egress ${r.project}: ${r.from} -> ${r.to}`);
      }
    } else {
      if (!key || !value) throw new Error(POLICY_USAGE);
      const r = await setPolicy(db, values.org, key, value);
      console.error(`${r.key}: ${r.from} -> ${r.to}`);
    }
  } finally {
    db.close();
  }
}

/**
 * `turntable policy`: one command for every per-org and per-project policy. Action pinning
 * (`--require-sha-pins`, `--allow-owners`) is handled by the pins module; `approve-run-min-role`
 * and `--egress` here. `show` prints both.
 */
export async function policyCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const ours =
    rest.includes("approve-run-min-role") ||
    rest.some((a) =>
      /^--(egress|sandbox-snapshot|max-concurrent|untrusted-run-approval|checks-mode|public-runs|oidc-audiences|ingest|release-refs|signing-key|signing-environment|tag-refs)(=|$)/.test(
        a,
      ),
    );
  if (sub === "set" && ours) return ownPolicy(args);
  if (sub === "show") {
    await actionPolicyCommand(args);
    return ownPolicy(args);
  }
  return actionPolicyCommand(args);
}
