// The run_hold_approval_level setting (#1070) at ingest: auto releases an untrusted pull request
// run with no human step; every other level keeps it held.
import { beforeEach, expect, test } from "bun:test";
import {
  type Db,
  ensureLocalTenant,
  listAudit,
  listJobs,
  listRuns,
  openDatabase,
  putStoredSetting,
  schema,
  type Scope,
} from "../src/db";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { parseTrust } from "../src/db/repos";

const REPO = "acme/web";
const LABEL = "ci:approved";
const WORKFLOW = `name: CI
on: [push, pull_request]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
`;
const SHA = (c: string) => c.repeat(40);

type Ev =
  | {
      event: "labeled";
      id: number;
      at: number;
      login: string | null;
      type?: string;
      label?: string;
    }
  | { event: "committed"; at: number }
  | { event: "head_ref_force_pushed"; at: number };

function fake() {
  const state = {
    headSha: SHA("b"),
    labels: [] as string[],
    author: "stranger",
    timeline: [] as Ev[],
    permission: new Map<string, string>(),
    permissionUnknown: false,
    writes: [] as string[],
  };
  const fetchStub = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      state.writes.push(`${method} ${u.pathname}`);
      return new Response("{}", { status: 200 });
    }
    if (u.pathname === `/repos/${REPO}/commits/main`) {
      return Response.json({
        sha: SHA("a"),
        commit: { message: "m" },
        author: { login: "octocat" },
      });
    }
    const commit = /\/commits\/([0-9a-f]{40})$/.exec(u.pathname);
    if (commit) {
      return Response.json({
        sha: commit[1],
        commit: { message: "m" },
        author: { login: "octocat" },
      });
    }
    if (u.pathname === `/repos/${REPO}/events`) return Response.json([]);
    if (u.pathname === `/repos/${REPO}/branches/main`) return Response.json({ protected: true });
    if (u.pathname === `/repos/${REPO}/pulls`) {
      return Response.json([
        {
          number: 7,
          title: "PR 7",
          user: { login: state.author, type: "User" },
          labels: state.labels.map((name) => ({ name })),
          head: { sha: state.headSha, ref: "topic", repo: { full_name: "stranger/web" } },
          base: { repo: { full_name: REPO } },
        },
      ]);
    }
    if (/\/repos\/acme\/web\/pulls\/7$/.test(u.pathname)) return Response.json({ state: "open" });
    if (u.pathname === `/repos/${REPO}/issues/7/timeline`) {
      return Response.json(
        state.timeline.map((e) =>
          e.event === "labeled"
            ? {
                event: "labeled",
                id: e.id,
                created_at: new Date(e.at).toISOString(),
                actor: e.login === null ? null : { login: e.login, type: e.type ?? "User" },
                label: { name: e.label ?? LABEL },
              }
            : e.event === "committed"
              ? { event: "committed", committer: { date: new Date(e.at).toISOString() } }
              : { event: e.event, created_at: new Date(e.at).toISOString() },
        ),
      );
    }
    const perm = /\/collaborators\/([^/]+)\/permission$/.exec(u.pathname);
    if (perm) {
      if (state.permissionUnknown) return new Response("no", { status: 403 });
      const role = state.permission.get(decodeURIComponent(perm[1]!)) ?? "none";
      return Response.json({ permission: role, role_name: role });
    }
    if (u.pathname.startsWith(`/repos/${REPO}/contents/`)) return new Response(WORKFLOW);
    return new Response("unexpected", { status: 500 });
  };
  return { state, fetch: fetchStub };
}

let db: Db;
let scope: Required<Scope>;

beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
});

const cfg = pollConfigSchema.parse({
  allowUnauthenticated: true,
  repos: [
    {
      repo: REPO,
      workflow: ".github/workflows/ci.yml",
      defaultBranch: "main",
      prMode: "approval",
      prBaseline: false,
      authors: ["octocat"],
    },
  ],
}).repos[0]!;

async function poll(gh: ReturnType<typeof fake>) {
  return pollRepo(
    {
      db,
      github: new GithubClient({
        fetch: gh.fetch,
        baseUrl: "https://api.github.com",
        token: "test-token",
      }),
      provider: "docker",
    },
    cfg,
  );
}

const setLevel = (value: string) =>
  putStoredSetting(
    db,
    { kind: "org", id: scope.orgId, orgId: scope.orgId },
    "run_hold_approval_level",
    value,
    "test",
    Date.now(),
  );

const prRun = async (gh: ReturnType<typeof fake>) =>
  (await listRuns(db, scope)).find(
    (r) => r.event === "pull_request" && r.sha === gh.state.headSha,
  )!;

test("the default level holds an untrusted pull request run for a person", async () => {
  const gh = fake();
  await poll(gh);
  expect((await prRun(gh)).status).toBe("awaiting_approval");
});

test("auto releases it at once: audited, notified, still untrusted", async () => {
  await setLevel("auto");
  const gh = fake();
  await poll(gh);
  const run = await prRun(gh);
  expect(run.status).toBe("queued");
  expect(parseTrust(run)?.class).toBe("untrusted_pr");
  expect((await listJobs(db, scope, run.id)).every((j) => j.state === "queued")).toBe(true);
  const entry = (await listAudit(db, scope)).find((a) => a.op === "approval.auto_released")!;
  expect(JSON.parse(entry.input)).toMatchObject({ run: run.id, kind: "run_hold", level: "auto" });
  const events = await db.run((h) => h.orm.select().from(schema.events));
  expect(events.map((e) => e.type)).toContain("approval.auto_released");
});

test("passkey and hardware still hold it", async () => {
  await setLevel("hardware");
  const gh = fake();
  await poll(gh);
  expect((await prRun(gh)).status).toBe("awaiting_approval");
});
