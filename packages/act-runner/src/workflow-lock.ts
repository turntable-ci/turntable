// GitHub workflow lockfiles (`.github/workflows/actions.lock`, written by `gh actions-lock`). A
// workflow listed under `workflows:` is onboarded: every action it uses, directly or through a
// remote composite, must have a `dependencies:` entry, and the commit recorded there is the one
// that runs. Turntable resolves actions as before (pins, moved tags, impostor commits) and then
// requires the result to be exactly the locked commit, so the lock is an extra check that can
// only refuse. Anything in the file Turntable does not understand refuses the run: a lock is
// never half-honoured or silently ignored.
import { parse } from "yaml";
import { PlanError, type JobPlan, type PlannedAction } from "./plan";

export const WORKFLOW_LOCK_PATH = ".github/workflows/actions.lock";
/** The PlanError feature of every lockfile refusal. */
export const WORKFLOW_LOCK_FEATURE = "workflow lockfile";
/** A lockfile is generated and small; anything larger is refused rather than parsed. */
export const WORKFLOW_LOCK_MAX_BYTES = 1024 * 1024;

const FIX = "run `gh actions-lock` and commit the result";
const USES = /^([^/@\s]+\/[^/@\s]+)((?:\/[^@\s]+)?)@(\S+)$/;
const COMMIT = /^sha1-([0-9a-f]{40})$/;
const VERSION = /^v0\.\d+\.\d+$/;
const TOP_KEYS = new Set(["version", "workflows", "dependencies"]);
const ENTRY_KEYS = new Set(["ref", "commit", "owner_id", "repo_id", "uses"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export interface LockedDependency {
  /** The key as written, for example `actions/checkout@v5.1.0`. */
  key: string;
  /** The tag or branch the commit was resolved from (informational). */
  ref?: string;
  /** The locked commit sha (40 hex, without the `sha1-` prefix). */
  commit: string;
  /** GitHub's numeric ids of the repository, checked so a renamed or recreated repo is refused. */
  ownerId?: number;
  repoId?: number;
  /** Normalised keys of the actions this one uses (its composite steps). */
  uses: ReadonlySet<string>;
}

export interface WorkflowLock {
  version?: string;
  /** Workflow path to the normalised keys of the actions it uses directly. */
  workflows: ReadonlyMap<string, ReadonlySet<string>>;
  /** Normalised key to entry. */
  dependencies: ReadonlyMap<string, LockedDependency>;
}

/** A lock applied to one onboarded workflow. */
export interface WorkflowLockScope {
  workflowPath: string;
  /** Normalised keys the workflow lists. */
  direct: ReadonlySet<string>;
  lock: WorkflowLock;
}

const invalid = (why: string): PlanError =>
  new PlanError(WORKFLOW_LOCK_FEATURE, `${WORKFLOW_LOCK_PATH} cannot be honoured: ${why}`);

/** `owner/repo[/path]@ref` with the case-insensitive owner/repo lowercased, or undefined. */
function normaliseKey(key: string): string | undefined {
  const m = USES.exec(key.trim());
  if (!m) return undefined;
  const [, repo = "", sub = "", ref = ""] = m;
  return `${repo.toLowerCase()}${sub}@${ref}`;
}

/**
 * The keys a `uses:` can be locked under: itself, and for an action in a subdirectory also the
 * repository-level `owner/repo@ref` (gh actions-lock records subpath actions there).
 */
function candidateKeys(uses: string): string[] {
  const m = USES.exec(uses.trim());
  if (!m) return [];
  const [, repo = "", sub = "", ref = ""] = m;
  const own = `${repo.toLowerCase()}${sub}@${ref}`;
  const repoLevel = `${repo.toLowerCase()}@${ref}`;
  return own === repoLevel ? [own] : [own, repoLevel];
}

const normalisePath = (p: string): string => p.trim().replace(/^\.\//, "");

/** A workflow key GitHub's lock can hold and a workflow can match; anything else could never apply. */
const WORKFLOW_KEY = /^\.github\/workflows\/[^/]+\.ya?ml$/;

function keyList(v: unknown, where: string): Set<string> {
  if (v === undefined || v === null) return new Set();
  if (!Array.isArray(v)) throw invalid(`${where} must be a list of action references`);
  const out = new Set<string>();
  for (const item of v) {
    const k = typeof item === "string" ? normaliseKey(item) : undefined;
    if (k === undefined) throw invalid(`${where} has an entry that is not an action reference`);
    out.add(k);
  }
  return out;
}

/** Parses an actions.lock. Throws a PlanError for anything malformed or not understood. */
export function parseWorkflowLock(text: string): WorkflowLock {
  if (new TextEncoder().encode(text).length > WORKFLOW_LOCK_MAX_BYTES) {
    throw invalid(`it is larger than ${WORKFLOW_LOCK_MAX_BYTES} bytes`);
  }
  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: 0 });
  } catch (e) {
    throw invalid(`it is not valid YAML (${(e as Error).message.split("\n")[0]})`);
  }
  if (!isObj(doc)) throw invalid("it is not a mapping");
  for (const k of Object.keys(doc)) {
    if (!TOP_KEYS.has(k)) throw invalid(`unknown top-level key "${k}"`);
  }
  if (typeof doc.version !== "string" || !VERSION.test(doc.version)) {
    throw invalid(
      `version ${JSON.stringify(doc.version)} is not a lockfile version Turntable reads (v0.x.y)`,
    );
  }
  const version: string = doc.version;
  if (!isObj(doc.workflows)) throw invalid("it has no workflows mapping");
  if (!isObj(doc.dependencies)) throw invalid("it has no dependencies mapping");

  const dependencies = new Map<string, LockedDependency>();
  for (const [key, raw] of Object.entries(doc.dependencies)) {
    const norm = normaliseKey(key);
    if (norm === undefined) throw invalid(`dependency "${key}" is not an action reference`);
    if (dependencies.has(norm)) throw invalid(`dependency "${key}" is listed twice`);
    if (!isObj(raw)) throw invalid(`dependency "${key}" is not a mapping`);
    for (const k of Object.keys(raw)) {
      if (!ENTRY_KEYS.has(k)) throw invalid(`dependency "${key}" has unknown key "${k}"`);
    }
    if (typeof raw.commit !== "string") throw invalid(`dependency "${key}" has no commit`);
    const commit = COMMIT.exec(raw.commit)?.[1];
    if (commit === undefined) {
      throw invalid(
        `dependency "${key}" has commit "${raw.commit}"; Turntable reads only sha1-<40 hex> commits`,
      );
    }
    const ref = norm.slice(norm.lastIndexOf("@") + 1);
    if (/^[0-9a-f]{40}$/.test(ref) && ref !== commit) {
      throw invalid(`dependency "${key}" is keyed by a sha but locks a different commit`);
    }
    if (raw.ref !== undefined && typeof raw.ref !== "string") {
      throw invalid(`dependency "${key}" has a ref that is not a string`);
    }
    const id = (v: unknown, name: string): number | undefined => {
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
        throw invalid(`dependency "${key}" has a ${name} that is not a positive integer`);
      }
      return v;
    };
    const ownerId = id(raw.owner_id, "owner_id");
    const repoId = id(raw.repo_id, "repo_id");
    dependencies.set(norm, {
      key,
      ...(typeof raw.ref === "string" ? { ref: raw.ref } : {}),
      commit,
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(repoId !== undefined ? { repoId } : {}),
      uses: keyList(raw.uses, `dependency "${key}" uses`),
    });
  }

  const workflows = new Map<string, Set<string>>();
  for (const [path, list] of Object.entries(doc.workflows)) {
    const p = normalisePath(path);
    if (!WORKFLOW_KEY.test(p)) {
      throw invalid(
        `workflow key "${path}" is not a workflow path of the form .github/workflows/<name>.yml, so it could never apply`,
      );
    }
    if (workflows.has(p)) throw invalid(`workflow "${path}" is listed twice`);
    workflows.set(p, keyList(list, `workflow "${path}"`));
  }
  // Every reference must lead to an entry: an incomplete lock is refused, not partly applied.
  const missing = (keys: ReadonlySet<string>, where: string): void => {
    for (const k of keys) {
      if (!dependencies.has(k))
        throw invalid(`${where} lists ${k}, which has no dependencies entry`);
    }
  };
  for (const [p, keys] of workflows) missing(keys, `workflow "${p}"`);
  for (const d of dependencies.values()) missing(d.uses, `dependency "${d.key}"`);

  return { version, workflows, dependencies };
}

/** Reads and parses the repository's lockfile, or undefined when it has none. */
export function readWorkflowLock(
  readFile: (path: string) => string | undefined,
): WorkflowLock | undefined {
  const text = readFile(WORKFLOW_LOCK_PATH);
  return text === undefined ? undefined : parseWorkflowLock(text);
}

/** The lock for one workflow, or undefined when the workflow is not onboarded (not listed). */
export function lockScope(
  lock: WorkflowLock | undefined,
  workflowPath: string,
): WorkflowLockScope | undefined {
  if (!lock) return undefined;
  const p = normalisePath(workflowPath);
  const direct = lock.workflows.get(p);
  return direct ? { workflowPath: p, direct, lock } : undefined;
}

/** The entry a `uses:` is locked under, and its key, or undefined. */
function entryFor(
  lock: WorkflowLock,
  uses: string,
  among?: ReadonlySet<string>,
): LockedDependency | undefined {
  for (const k of candidateKeys(uses)) {
    if (among && !among.has(k)) continue;
    const d = lock.dependencies.get(k);
    if (d) return d;
  }
  return undefined;
}

/**
 * Checks one planned action against the lock: it must be listed where it is used (the workflow
 * for its own steps and its local actions, the parent's entry for an action inside a remote
 * composite) and its resolved sha must be the locked commit. Returns the entry.
 */
export function checkLockedAction(s: WorkflowLockScope, a: PlannedAction): LockedDependency {
  const parentUses =
    a.nestedIn !== undefined && !a.nestedIn.startsWith("./") ? a.nestedIn : undefined;
  let entry: LockedDependency | undefined;
  if (parentUses === undefined) {
    entry = entryFor(s.lock, a.uses, s.direct);
    if (!entry) {
      throw new PlanError(
        WORKFLOW_LOCK_FEATURE,
        `${a.uses} is used by ${s.workflowPath} but ${WORKFLOW_LOCK_PATH} does not lock it for that workflow; ${FIX}`,
      );
    }
  } else {
    const parent = entryFor(s.lock, parentUses);
    entry = parent ? entryFor(s.lock, a.uses, parent.uses) : undefined;
    if (!entry) {
      throw new PlanError(
        WORKFLOW_LOCK_FEATURE,
        `${a.uses} is used by ${parentUses} but ${WORKFLOW_LOCK_PATH} does not lock it under that action; ${FIX}`,
      );
    }
  }
  if (!a.sha) {
    throw new PlanError(WORKFLOW_LOCK_FEATURE, `${a.uses} is not resolved to a sha`);
  }
  if (a.sha !== entry.commit) {
    throw new PlanError(
      WORKFLOW_LOCK_FEATURE,
      `${a.uses} resolves to ${a.sha}, but ${WORKFLOW_LOCK_PATH} locks ${entry.key} to ${entry.commit}; ${FIX} if the change is intended`,
    );
  }
  return entry;
}

/** Checks every action of a resolved plan against the lock (see checkLockedAction). */
export function checkPlanLocked(plan: JobPlan, s: WorkflowLockScope): void {
  for (const a of plan.actions) checkLockedAction(s, a);
}

/**
 * GitHub's technical preview put a `dependencies:` section inside the workflow itself. That
 * format is not honoured (the generally available lock is actions.lock), so a workflow carrying
 * it is refused rather than run unlocked.
 */
export function rejectInlineLock(doc: unknown): void {
  if (isObj(doc) && doc.dependencies !== undefined) {
    throw new PlanError(
      WORKFLOW_LOCK_FEATURE,
      `the workflow has a top-level dependencies: section (the preview lock format), which Turntable does not honour; lock its actions in ${WORKFLOW_LOCK_PATH} with gh actions-lock instead`,
    );
  }
}
