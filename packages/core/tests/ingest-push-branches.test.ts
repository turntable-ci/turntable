// `pushBranches` for an installation-bound repo (ingest settings): the same ingest rules as a
// static poll entry (protected refs, hourly cap, deleted-branch cleanup), set with
// `policy set --ingest on --push-branches`, and changed by the pr policy op with audit.
import { beforeEach, expect, test } from "bun:test";
import {
  bindRepo,
  createOrg,
  createProject,
  getProjectIngest,
  listAudit,
  listRuns,
  openDatabase,
  type Db,
} from "../src/db";
import { dispatch, registry, type Credential, type DispatchEnv } from "../src/ops";
import { setIngestPolicy } from "../src/ops/policy-cli";
import { Poller, pollConfigSchema } from "../src/poll";
import { ingestSettingsSchema } from "../src/poll/config";
import { SHA, makeGithub } from "./github-stub";

const WORKFLOW = `name: CI
on:
  push:
    branches: [main, 'longshore/queue/**']
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
`;

let db: Db;
let scope: { orgId: string; projectId: string };
beforeEach(async () => {
  db = openDatabase(":memory:");
  const org = await createOrg(db, { slug: "acme", name: "acme" });
  const project = await createProject(db, { orgId: org.id }, { slug: "web", name: "web" });
  scope = { orgId: org.id, projectId: project.id };
  await bindRepo(db, scope, { forge: "github", owner: "acme", repo: "web" });
});

const world = () => {
  const gh = makeGithub();
  gh.state.files.set("*", WORKFLOW);
  gh.state.branches.set("longshore/queue/1", SHA("c"));
  gh.state.branches.set("feature/x", SHA("d"));
  return gh;
};
const poller = (gh: ReturnType<typeof makeGithub>) =>
  new Poller({
    db,
    config: pollConfigSchema.parse({
      allowUnauthenticated: true,
      repos: [
        { repo: "static/other", workflow: ".github/workflows/ci.yml", defaultBranch: "main" },
      ],
    }),
    fetch: gh.fetch,
    now: () => 1_800_000_000_000,
    log: () => {},
    bindings: true,
  });
const refs = async (): Promise<string[]> => (await listRuns(db, scope)).map((r) => r.ref ?? "");

test("a binding with pushBranches turns a new queue head into a push run; one without does not", async () => {
  await setIngestPolicy(db, "acme", "web", "on", {
    defaultBranch: "main",
    pushBranches: ["longshore/queue/**"],
  });
  const gh = world();
  const p = poller(gh);
  await p.pollAll();
  let r = await refs();
  expect(r).toContain("refs/heads/longshore/queue/1");
  expect(r).not.toContain("refs/heads/feature/x");
  const run = (await listRuns(db, scope)).find((x) => x.ref === "refs/heads/longshore/queue/1")!;
  expect(run.event).toBe("push");
  gh.state.branches.set("longshore/queue/1", SHA("e"));
  await p.pollAll();
  r = await refs();
  expect(r.filter((x) => x === "refs/heads/longshore/queue/1")).toHaveLength(2);

  await setIngestPolicy(db, "acme", "web", "on", { defaultBranch: "main" });
  const gh2 = world();
  gh2.state.branches.set("longshore/queue/2", SHA("f"));
  await poller(gh2).pollAll();
  expect((await refs()).filter((x) => x.includes("queue/2"))).toHaveLength(0);
});

test("a protected queue branch is refused and a deleted one is cancelled, for a binding", async () => {
  await setIngestPolicy(db, "acme", "web", "on", {
    defaultBranch: "main",
    pushBranches: ["longshore/queue/**"],
  });
  const gh = world();
  gh.state.protectedBranches.add("longshore/queue/1");
  await poller(gh).pollAll();
  expect(await refs()).not.toContain("refs/heads/longshore/queue/1");

  const gh2 = world();
  const p = poller(gh2);
  await p.pollAll();
  const run = (await listRuns(db, scope)).find((x) => x.ref === "refs/heads/longshore/queue/1")!;
  expect(run.status).toBe("queued");
  gh2.state.branches.delete("longshore/queue/1");
  await p.pollAll();
  const after = (await listRuns(db, scope)).find((x) => x.id === run.id)!;
  expect(after.status).toBe("cancelled");
});

test("the hourly cap bounds a bound repo's queue runs", async () => {
  await setIngestPolicy(db, "acme", "web", "on", {
    defaultBranch: "main",
    pushBranches: ["longshore/queue/**"],
  });
  const gh = world();
  for (let i = 0; i < 40; i++)
    gh.state.branches.set(`longshore/queue/a${String(i).padStart(2, "0")}`, SHA("c"));
  const p = poller(gh);
  await p.pollAll();
  await p.pollAll();
  await p.pollAll();
  expect((await listRuns(db, scope)).length).toBeLessThanOrEqual(30);
});

test("the schema refuses a glob that could match the default or a protected branch", () => {
  const base = { defaultBranch: "main", protectedRefs: ["refs/heads/staging"] };
  expect(
    ingestSettingsSchema.safeParse({ ...base, pushBranches: ["longshore/queue/**"] }).success,
  ).toBe(true);
  expect(ingestSettingsSchema.safeParse({ ...base, pushBranches: ["ma*"] }).success).toBe(false);
  expect(ingestSettingsSchema.safeParse({ ...base, pushBranches: ["stag*"] }).success).toBe(false);
  expect(ingestSettingsSchema.safeParse({ ...base, pushBranches: ["**"] }).success).toBe(false);
  expect(ingestSettingsSchema.parse(base).pushBranches).toEqual([]);
});

test("the pr policy op sets push_branches: owner only, audited, refused when it overlaps main", async () => {
  await setIngestPolicy(db, "acme", "web", "on", { defaultBranch: "main" });
  const env: DispatchEnv = { registry, db, allowInstance: true };
  const as = (role: "owner" | "admin"): Credential =>
    ({
      kind: "principal",
      principal: { kind: "member", id: "m", orgId: scope.orgId, role },
    }) as Credential;
  const change = (cred: Credential, input: object) =>
    dispatch(env, cred, "change_project_pr_policy", { project: "web", ...input });

  const denied = await change(as("admin"), { push_branches: ["longshore/queue/**"] });
  expect(!denied.ok && denied.error.code).toBe("forbidden");
  const bad = await change(as("owner"), { push_branches: ["ma*"] });
  expect(!bad.ok && bad.error.code).toBe("invalid_input");
  const ok = await change(as("owner"), { push_branches: ["longshore/queue/**"] });
  expect(ok.ok && ok.output).toMatchObject({
    loosened: true,
    to: { push_branches: ["longshore/queue/**"] },
  });
  expect(JSON.parse((await getProjectIngest(db, scope)) as string).pushBranches).toEqual([
    "longshore/queue/**",
  ]);
  const audit = (await listAudit(db, scope)).find(
    (x) => x.op === "change_project_pr_policy" && String(x.input).includes("push_branches"),
  );
  expect(audit).toBeDefined();
  // Removing it is a tightening an admin may do.
  expect((await change(as("admin"), { push_branches: [] })).ok).toBe(true);
  const get = await dispatch(env, as("admin"), "get_project_pr_policy", { project: "web" });
  expect(get.ok && get.output).toMatchObject({ push_branches: [] });
});
