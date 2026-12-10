// The dry run behind `preview_workflows`: what Turntable would do with each job of one workflow
// file, decided by the real planner and the real refusal rules, never by running anything. Pure:
// text in, verdicts out. The output carries ids, names and fixed words only, never file content.
import { planWorkflow, type PlannedJob, type WorkflowEvent } from "@turntable/act-runner";
import { parse } from "yaml";
import { refusalFor } from "../scheduler/sandbox-size";
import { sizeFor, type SandboxSizes } from "../scheduler/sandbox-size";
import { missingTools } from "./command-scan";
import type { ContainerJobs } from "./onboarding-forge";

/** Events Turntable ingests today (a tag push is a `push`). */
export const INGESTED_EVENTS: readonly string[] = [
  "push",
  "pull_request",
  "merge_group",
  "workflow_dispatch",
  "schedule",
];

export type RefusalKind =
  | "other_os"
  | "arm"
  | "docker"
  | "reusable"
  | "environment_expression"
  | "expression"
  | "plan_error"
  | "other";

const GATE = "add `if: vars.TURNTABLE_CI != 'true'` to the job to skip it on Turntable";

/** The fix for each refusal kind. Fixed text: nothing from the workflow is ever put in it. */
export const FIX_BY_KIND: Readonly<Record<RefusalKind, string>> = {
  other_os: GATE,
  arm: GATE,
  docker: `${GATE}, or ask the instance operator for a Docker-capable size class`,
  reusable: `${GATE}, or inline the called workflow's jobs`,
  environment_expression: `${GATE}, or name the environment literally`,
  expression: `${GATE}, or simplify the expression`,
  plan_error: "fix the workflow so it parses and plans, then preview again",
  other: GATE,
};

/** Which refusal a planner `unsupported` text is. Keyed on the planner's own fixed phrases. */
export function refusalKind(why: string): RefusalKind {
  if (/runner \(`/.test(why) && /macOS|Windows/.test(why)) return "other_os";
  if (/arm64 runner/.test(why)) return "arm";
  if (/reusable workflow/.test(why)) return "reusable";
  if (/^unsupported: environment:|^environment:/.test(why)) return "environment_expression";
  if (/docker|services:|container:/i.test(why)) return "docker";
  if (/if:|continue-on-error expression/.test(why)) return "expression";
  return "other";
}

/** One `secrets.*` or `vars.*` name a job refers to. A name and fixed words only, never a value. */
export type PreviewRef = {
  kind: "secret" | "var";
  name: string;
  /** Where it is used, for example "job env", "step with", "step if". */
  where: string[];
  /** True for `secrets.GITHUB_TOKEN` and for a `vars.*` the project has set: nothing to add. */
  provided: boolean;
};

export type PreviewJob = {
  job_id: string;
  name: string | null;
  verdict: "run" | "skip" | "fail";
  reason?: string;
  fix?: string;
  /** For `run`: host mode, or act's container mode for a job with services: or container: (#796). */
  mode?: "host" | "container";
  refs: PreviewRef[];
  /**
   * Commands the job's `run` steps call that the project's snapshot lacks (#830). Absent when the
   * snapshot's tool list is not known yet.
   */
  missing_tools?: string[];
  /**
   * Set with `missing_tools`: what the job would run on and how to fix it (#1061), in plain words:
   * "make is not on snapshot X (class Y); install it in a step, or add it to the snapshot".
   */
  missing_tools_warning?: string;
};

/** The labels of a job's `runs-on` (a string, a list, or `{ labels }`), for picking its size class. */
export function runsOnLabels(job: unknown): string[] {
  const v =
    job && typeof job === "object" ? (job as { "runs-on"?: unknown })["runs-on"] : undefined;
  const raw =
    typeof v === "string"
      ? [v]
      : Array.isArray(v)
        ? v
        : v && typeof v === "object"
          ? ((v as { labels?: unknown }).labels as unknown)
          : undefined;
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return list.filter((x): x is string => typeof x === "string").slice(0, 10);
}

/** What a job's class image has: the snapshot it starts from (named in the warning) and its tools. */
export type JobImageTools = {
  snapshot: string;
  sizeClass?: string | undefined;
  tools: readonly string[];
};

/** The snapshots the preview needs tools for: every class's, and the project's. */
export function previewSnapshotNames(
  sizes: SandboxSizes | undefined,
  projectSnapshot: string | null | undefined,
): string[] {
  const names = new Set<string>();
  if (projectSnapshot) names.add(projectSnapshot);
  for (const c of Object.values(sizes?.classes ?? {})) {
    const s = c.providers?.daytona?.snapshot;
    if (typeof s === "string") names.add(s);
  }
  return [...names];
}

/**
 * Resolves a job's labels to the snapshot it would start from, as the scheduler does: the
 * project's snapshot beats its size class's. Tenant label maps are not read (the preview shows the
 * operator's map), so it answers for the default path. Undefined when no snapshot is named or its
 * tools were not recorded yet.
 */
export function toolsForJobs(
  sizes: SandboxSizes | undefined,
  projectSnapshot: string | null | undefined,
  recorded: ReadonlyMap<string, readonly string[]>,
): (runsOn: readonly string[]) => JobImageTools | undefined {
  return (runsOn) => {
    const size = sizeFor(sizes, runsOn);
    const classSnap = size.providers?.daytona?.snapshot;
    const snapshot = projectSnapshot || (typeof classSnap === "string" ? classSnap : undefined);
    const tools = snapshot ? recorded.get(snapshot) : undefined;
    return snapshot && tools ? { snapshot, sizeClass: size.class, tools } : undefined;
  };
}

/** The warning for tools a job calls that its image lacks. */
export function missingToolsWarning(missing: readonly string[], on: JobImageTools): string {
  const where = `snapshot ${clip(on.snapshot, 100)}${on.sizeClass ? ` (class ${clip(on.sizeClass, 64)})` : ""}`;
  return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not on ${where}; install ${missing.length === 1 ? "it" : "them"} in a step, or add ${missing.length === 1 ? "it" : "them"} to the snapshot`;
}

const REF =
  /\b(secrets|vars)(?:\.([A-Za-z_][A-Za-z0-9_-]{0,99})|\[\s*['"]([A-Za-z_][A-Za-z0-9_-]{0,99})['"]\s*\])/g;
const MAX_REFS = 100;

type Found = Map<string, PreviewRef>;

function scanText(text: string, where: string, out: Found): void {
  for (const m of text.matchAll(REF)) {
    const kind = m[1] === "secrets" ? "secret" : "var";
    const name = (m[2] ?? m[3])!;
    const key = `${kind}:${name.toUpperCase()}`;
    const cur = out.get(key);
    if (cur) {
      if (!cur.where.includes(where)) cur.where.push(where);
    } else if (out.size < MAX_REFS) {
      out.set(key, {
        kind,
        name: kind === "secret" ? name.toUpperCase() : name,
        where: [where],
        provided: kind === "secret" && name.toUpperCase() === "GITHUB_TOKEN",
      });
    }
  }
}

function scanValue(v: unknown, where: string, out: Found, depth = 0): void {
  if (typeof v === "string") scanText(v, where, out);
  else if (depth < 6 && v !== null && typeof v === "object") {
    for (const x of Object.values(v)) scanValue(x, where, out, depth + 1);
  }
}

/** Every secret and var reference of one job: env, with, if and run at job and step level. */
export function jobRefs(job: unknown, workflowEnv: unknown): PreviewRef[] {
  const out: Found = new Map();
  scanValue(workflowEnv, "workflow env", out);
  if (job === null || typeof job !== "object") return [];
  const j = job as Record<string, unknown>;
  scanValue(j.env, "job env", out);
  scanValue(j.with, "job with", out);
  scanValue(j.if, "job if", out);
  scanValue(j["runs-on"], "job runs-on", out);
  scanValue(j.container, "job container", out);
  scanValue(j.services, "job services", out);
  if (Array.isArray(j.steps)) {
    for (const st of j.steps) {
      if (st === null || typeof st !== "object") continue;
      const s = st as Record<string, unknown>;
      scanValue(s.env, "step env", out);
      scanValue(s.with, "step with", out);
      scanValue(s.if, "step if", out);
      scanValue(s.run, "step run", out);
    }
  }
  return [...out.values()];
}

export type WorkflowPreview = {
  name: string | null;
  triggers: string[];
  /** True when a trigger Turntable ingests is present. */
  hasIngestedTrigger: boolean;
  jobs: PreviewJob[];
};

const clip = (s: string, n: number): string => s.replaceAll(/[\r\n]+/g, " ").slice(0, n);

function triggerNames(on: unknown): string[] {
  const names =
    typeof on === "string"
      ? [on]
      : Array.isArray(on)
        ? on.filter((x): x is string => typeof x === "string")
        : on !== null && typeof on === "object"
          ? Object.keys(on)
          : [];
  return names.slice(0, 20).map((n) => clip(n, 64));
}

function missingToolFields(
  job: unknown,
  o: {
    snapshotTools?: readonly string[] | undefined;
    toolsFor?: ((runsOn: readonly string[]) => JobImageTools | undefined) | undefined;
  },
): Pick<PreviewJob, "missing_tools" | "missing_tools_warning"> {
  const on = o.toolsFor?.(runsOnLabels(job));
  if (on) {
    const missing = missingTools(job, on.tools);
    return {
      missing_tools: missing,
      ...(missing.length > 0 ? { missing_tools_warning: missingToolsWarning(missing, on) } : {}),
    };
  }
  return o.snapshotTools ? { missing_tools: missingTools(job, o.snapshotTools) } : {};
}

export function previewWorkflow(
  yaml: string,
  o: {
    defaultBranch: string;
    vars: Record<string, string>;
    containerJobs?: ContainerJobs;
    /** The tools recorded for the project's snapshot; undefined when not known. */
    snapshotTools?: readonly string[] | undefined;
    /**
     * The tools of the image a job's labels pick (its size class's snapshot, or the project's),
     * or undefined when not known. Beats `snapshotTools` for a job it answers for.
     */
    toolsFor?: ((runsOn: readonly string[]) => JobImageTools | undefined) | undefined;
  },
): WorkflowPreview | undefined {
  let doc: unknown;
  try {
    doc = parse(yaml, { merge: true });
  } catch {
    return undefined;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const root = doc as {
    name?: unknown;
    on?: unknown;
    true?: unknown;
    jobs?: unknown;
    env?: unknown;
  };
  if (root.jobs === null || typeof root.jobs !== "object") return undefined;
  const triggers = triggerNames(root.on ?? root.true);
  const hasIngestedTrigger = triggers.some((t) => INGESTED_EVENTS.includes(t));
  const base = {
    name: typeof root.name === "string" ? clip(root.name, 200) : null,
    triggers,
    hasIngestedTrigger,
  };
  const ids = Object.keys(root.jobs as object);
  const jobNames = new Map<string, string | null>(
    ids.map((id) => {
      const j = (root.jobs as Record<string, { name?: unknown } | null>)[id];
      return [id, typeof j?.name === "string" ? clip(j.name, 200) : null];
    }),
  );
  const definedVars = new Set(Object.keys(o.vars).map((k) => k.toUpperCase()));
  const row = (
    id: string,
    rest: Partial<PreviewJob> & Pick<PreviewJob, "verdict">,
  ): PreviewJob => ({
    job_id: clip(id, 100),
    name: jobNames.get(id) ?? null,
    refs: jobRefs((root.jobs as Record<string, unknown>)[id], root.env).map((r) =>
      r.kind === "var" && definedVars.has(r.name.toUpperCase()) ? { ...r, provided: true } : r,
    ),
    ...missingToolFields((root.jobs as Record<string, unknown>)[id], o),
    ...rest,
  });
  if (!hasIngestedTrigger) {
    return {
      ...base,
      jobs: ids.map((id) =>
        row(id, { verdict: "skip", reason: "this workflow has no trigger Turntable ingests" }),
      ),
    };
  }
  // Plan with the event the workflow would most likely get on the default branch.
  const name =
    ["push", "pull_request", "merge_group", "workflow_dispatch", "schedule"].find((e) =>
      triggers.includes(e),
    ) ?? "push";
  const event: WorkflowEvent = {
    name,
    ref: name === "pull_request" ? "refs/pull/1/head" : `refs/heads/${o.defaultBranch}`,
    ...(name === "pull_request" || name === "merge_group" ? { baseRef: o.defaultBranch } : {}),
  };
  let nodes: PlannedJob[];
  try {
    nodes = planWorkflow(yaml, event, {
      // Local composite actions are not fetched: a docker step inside one is not seen here.
      readFile: () => undefined,
      vars: o.vars,
      github: { sha: "0".repeat(40), actor: "preview" },
    }).jobs;
  } catch {
    // The planner's message can quote the file; the preview says only that it cannot plan.
    return {
      ...base,
      jobs: ids.map((id) =>
        row(id, {
          verdict: "fail",
          reason: "the planner cannot read this workflow",
          fix: FIX_BY_KIND.plan_error,
        }),
      ),
    };
  }
  const jobs = ids.map((id): PreviewJob => {
    const legs = nodes.filter((n) => n.id === id);
    let container = false;
    for (const n of legs) {
      // The provider's arch is unknown here: assume amd64 only, as the default providers are.
      let why = refusalFor(n, ["amd64"]);
      if (why === undefined && n.needsDocker !== undefined) {
        // The scheduler's own rule for a trusted run (default branch): a Docker-capable class
        // on a provider that can host Docker runs it in container mode, else the same refusal.
        const v = o.containerJobs?.(n.needsDocker);
        if (v?.runnable) container = true;
        else
          why =
            v?.reason ??
            `unsupported: ${clip(n.needsDocker, 80)}; this server cannot tell whether a Docker-capable size class exists (it runs no worker)`;
      }
      if (why) {
        return row(id, {
          verdict: "fail",
          reason: clip(why, 300),
          fix: FIX_BY_KIND[refusalKind(why)],
        });
      }
    }
    if (legs.length > 0 && legs.every((n) => n.staticSkip)) {
      return row(id, {
        verdict: "skip",
        reason: "its `if:` condition is false on Turntable before the job starts",
      });
    }
    // A matrix built from needs outputs is known only once they finish: it runs, as many jobs as
    // the expression gives.
    if (legs.some((n) => n.dynamicMatrix))
      return row(id, { verdict: "run", reason: "expanded at run time" });
    return row(id, { verdict: "run", mode: container ? "container" : "host" });
  });
  return { ...base, jobs };
}
