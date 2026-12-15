import { beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createRun,
  ensureLocalTenant,
  getRun,
  listJobs,
  listRuns,
  openDatabase,
  type Db,
  type Scope,
} from "../src/db";
import { runs as runsTable } from "../src/db/schema";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { SHA, makeGithub } from "./github-stub";

const WORKFLOW = `name: CI
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  merge_group:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  guard:
    if: github.event_name == 'merge_group'
    runs-on: ubuntu-latest
    steps:
      - run: echo "base is \${{ github.event.merge_group.base_sha }}"
`;

let db: Db;
let scope: Required<Scope>;
beforeEach(async () => {
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
});

const config = (over: Record<string, unknown> = {}) =>
  pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode: "off",
        authors: ["octocat"],
        mergeQueue: true,
        ...over,
      },
    ],
  }).repos[0]!;

const poll = (gh: ReturnType<typeof makeGithub>, cfg = config(), now = 1_800_000_000_000) =>
  pollRepo(
    {
      db,
      github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
      provider: "docker",
      now: () => now,
    },
    cfg,
  );

const QSHA = SHA("c");
const queueRef = (n: number, base = SHA("b")) =>
  `refs/heads/gh-readonly-queue/main/pr-${n}-${base}`;

function world() {
  const gh = makeGithub();
  gh.state.files.set("*", WORKFLOW);
  gh.state.pulls.push({ number: 7, user: "octocat", headSha: SHA("d") });
  gh.state.queue.push({ ref: queueRef(7), sha: QSHA });
  return gh;
}

test("a verified queue commit for an allowlisted same-repo PR becomes a merge_group run", async () => {
  const gh = world();
  const res = await poll(gh);
  expect(res.created).toHaveLength(2); // the default branch push and the queue run
  const runs = await listRuns(db, scope);
  const run = runs.find((r) => r.event === "merge_group")!;
  expect(run.sha).toBe(QSHA);
  expect(run.ref).toBe(queueRef(7));
  expect(run.headBranch).toBe(`gh-readonly-queue/main/pr-7-${SHA("b")}`);
  expect(run.actor).toBe("octocat");
  const full = (await getRun(db, scope, run.id))!;
  const plan = JSON.parse(full.plan as string) as {
    trust: string;
    github: { event_name: string; event: { merge_group: Record<string, string> } };
  };
  expect(plan.trust).toBe("trusted_pr"); // no secrets, no write token
  expect(JSON.parse(full.trust as string).facts.sameRepo).toBe(true);
  expect(plan.github.event_name).toBe("merge_group");
  expect(plan.github.event.merge_group).toMatchObject({
    head_sha: QSHA,
    head_ref: queueRef(7),
    base_ref: "refs/heads/main",
    base_sha: SHA("b"),
  });
  // the merge_group-only job is in the plan
  expect((await listJobs(db, scope, run.id)).map((j) => j.name).sort()).toEqual(["build", "guard"]);
  // idempotent
  expect((await poll(gh)).created).toEqual([]);
});

test("off by default: a queue branch is not even listed", async () => {
  const gh = world();
  const res = await poll(gh, config({ mergeQueue: false }));
  expect(res.created).toHaveLength(1);
  expect(gh.state.calls.some((c) => c.path.includes("matching-refs"))).toBe(false);
});

test("a branch someone with write access made to look like a queue branch is refused", async () => {
  for (const bad of [
    { verified: false },
    { committerEmail: "someone@example.com" },
    { verified: false, committerEmail: "noreply@github.com" },
  ]) {
    const gh = world();
    Object.assign(gh.state.queue[0]!, bad);
    const res = await poll(gh, config(), 1_800_000_000_000);
    expect(res.created).toHaveLength(1); // only the push
    expect(
      res.refused.some((r) => r.reason === "queue commit is not a verified GitHub commit"),
    ).toBe(true);
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
  }
});

test("the PR must be open, in this repo and by a listed author; the name must match", async () => {
  const closed = world();
  closed.state.pulls.length = 0;
  expect((await poll(closed)).refused.some((r) => r.reason === "pr #7 is not open")).toBe(true);

  for (const [pull, why] of [
    [{ number: 7, user: "stranger", headSha: SHA("d") }, /author is not on the allowlist/],
    [
      { number: 7, user: "octocat", headSha: SHA("d"), headRepo: "evil/web" },
      /head repo is a fork/,
    ],
  ] as const) {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
    const gh = world();
    gh.state.pulls[0] = pull;
    const res = await poll(gh);
    expect(res.created).toHaveLength(1);
    expect(res.refused.some((r) => why.test(r.reason))).toBe(true);
    expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
  }

  // a name for another base branch, or a malformed one, is ignored
  db = openDatabase(":memory:");
  scope = await ensureLocalTenant(db);
  const odd = world();
  odd.state.queue[0]!.ref = `refs/heads/gh-readonly-queue/main/pr-7-nothex`;
  expect((await poll(odd)).created).toHaveLength(1);
});

const WF = ".github/workflows/ci.yml";

/** A pull request run of acme/web as Turntable records it once a person approved it. */
async function approvedPrRun(
  sha: string,
  over: { approvedSha?: string; workflow?: string; hash?: string } = {},
) {
  const run = await createRun(db, scope, {
    workflowPath: over.workflow ?? WF,
    event: "pull_request",
    ref: "refs/pull/7/head",
    sha,
    prNumber: 7,
    repo: "acme/web",
  });
  await db.orm
    .update(runsTable)
    .set({
      approval: JSON.stringify({
        by: "maintainer",
        at: 1,
        head_sha: over.approvedSha ?? sha,
        workflow_hash: over.hash ?? createHash("sha256").update(WORKFLOW).digest("hex"),
      }),
    })
    .where(eq(runsTable.id, run.id));
}

const forkWorld = () => {
  const gh = world();
  gh.state.pulls[0] = { number: 7, user: "stranger", headSha: SHA("d"), headRepo: "stranger/web" };
  return gh;
};

type Refusal = { scope: unknown; repo: string; sha: string; reason: string };
const pollRefusals = async (gh: ReturnType<typeof makeGithub>, cfg = config()) => {
  const posted: Refusal[] = [];
  const res = await pollRepo(
    {
      db,
      github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
      provider: "docker",
      now: () => 1_800_000_000_000,
      onQueueRefused: async (i) => {
        posted.push(i);
        return "posted";
      },
    },
    cfg,
  );
  return { res, posted };
};

test("an approved fork PR by an unlisted author gets an untrusted_pr merge_group run", async () => {
  await approvedPrRun(SHA("d"));
  const res = await poll(forkWorld());
  expect(res.refused).toEqual([]);
  const run = (await listRuns(db, scope)).find((r) => r.event === "merge_group")!;
  expect(run.sha).toBe(QSHA);
  const full = (await getRun(db, scope, run.id))!;
  const plan = JSON.parse(full.plan as string) as { trust: string };
  expect(plan.trust).toBe("untrusted_pr"); // never trusted_pr: the group tree holds the fork's code
  const decision = JSON.parse(full.trust as string) as {
    class: string;
    facts: { sameRepo: boolean };
  };
  expect(decision.class).toBe("untrusted_pr");
  expect(decision.facts.sameRepo).toBe(false);
  // The scheduler's backstop for an untrusted run reads exactly these: an approval bound to the
  // group's sha and workflow hash (act-runner.ts, "untrusted run has no approval").
  const approval = JSON.parse(full.approval as string) as Record<string, unknown>;
  expect(approval).toMatchObject({
    head_sha: QSHA,
    workflow_hash: JSON.parse(full.trust as string).workflowHash,
    from_pr: { number: 7, head_sha: SHA("d") },
  });
  expect(approval.workflow_hash).toBe(createHash("sha256").update(WORKFLOW).digest("hex"));
  // not held again: the approval at the head admitted it, or the queue would time out
  expect(full.status).not.toBe("awaiting_approval");
  expect((await listJobs(db, scope, run.id)).every((j) => j.state !== "awaiting_approval")).toBe(
    true,
  );
});

test("a fork PR with no approval at its current head is refused and a failing check is requested", async () => {
  for (const seed of [
    async () => {},
    async () => approvedPrRun(SHA("a"), {}), // approval of an older sha
    async () => approvedPrRun(SHA("d"), { approvedSha: SHA("a") }), // row for another sha
    async () => approvedPrRun(SHA("d"), { workflow: ".github/workflows/other.yml" }),
  ]) {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
    await seed();
    const gh = forkWorld();
    const { res, posted } = await pollRefusals(gh);
    expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
    const why = res.refused.find((r) => r.what.startsWith("merge_group"))!;
    expect(why.reason).toMatch(/head repo is a fork, and no recorded approval of its current head/);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ repo: "acme/web", sha: QSHA, reason: why.reason });
    // reported once, not on every poll
    expect((await pollRefusals(gh)).posted).toHaveLength(0);
  }
});

test("an approval of another workflow text does not admit the group", async () => {
  await approvedPrRun(SHA("d"), { hash: "0".repeat(64) });
  const { res, posted } = await pollRefusals(forkWorld());
  expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
  expect(res.refused.some((r) => /workflow differs from the one approved/.test(r.reason))).toBe(
    true,
  );
  expect(posted).toHaveLength(1);
});

test("a refusal nothing could post (checks off) is reported again on a later poll", async () => {
  const gh = forkWorld();
  let outcome: "unavailable" | "posted" = "unavailable";
  const seen: string[] = [];
  const go = () =>
    pollRepo(
      {
        db,
        github: new GithubClient({ baseUrl: "https://api.github.test", fetch: gh.fetch }),
        provider: "docker",
        now: () => 1_800_000_000_000,
        onQueueRefused: async (i) => {
          seen.push(i.reason);
          return outcome;
        },
      },
      config(),
    );
  await go();
  outcome = "posted";
  await go();
  await go();
  expect(seen).toHaveLength(2);
});

test("an unlisted author's same-repo PR needs the approval too", async () => {
  const gh = world();
  gh.state.pulls[0] = { number: 7, user: "stranger", headSha: SHA("d") };
  expect((await pollRefusals(gh)).posted).toHaveLength(1);
  await approvedPrRun(SHA("d"));
  expect((await poll(gh)).created.length).toBe(1);
});

test("the approval of a PR does not admit a closed PR or a push of a new head", async () => {
  await approvedPrRun(SHA("d"));
  const gh = forkWorld();
  gh.state.pulls[0]!.headSha = SHA("e"); // pushed after the approval
  const { posted } = await pollRefusals(gh);
  expect(posted).toHaveLength(1);
  const closed = forkWorld();
  closed.state.pulls.length = 0;
  expect((await pollRefusals(closed)).posted[0]?.reason).toBe("pr #7 is not open");
});

test("the queue commit check applies to the approved outside path as well", async () => {
  for (const bad of [{ verified: false }, { committerEmail: "someone@example.com" }]) {
    db = openDatabase(":memory:");
    scope = await ensureLocalTenant(db);
    await approvedPrRun(SHA("d"));
    const gh = forkWorld();
    Object.assign(gh.state.queue[0]!, bad);
    const { res, posted } = await pollRefusals(gh);
    expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
    expect(
      res.refused.some((r) => r.reason === "queue commit is not a verified GitHub commit"),
    ).toBe(true);
    // No check is posted for a commit GitHub did not make.
    expect(posted).toEqual([]);
  }
});

test("an allowlisted PR queued behind an approved outside PR is not trusted_pr", async () => {
  await approvedPrRun(SHA("d"));
  const gh = world();
  gh.state.pulls.push({ number: 8, user: "stranger", headSha: SHA("e") });
  // PR 8 (outside, approved) is first; PR 7's group is built on top of it.
  gh.state.queue.length = 0;
  gh.state.queue.push({ ref: queueRef(8), sha: SHA("8") });
  gh.state.queue.push({ ref: queueRef(7, SHA("8")), sha: QSHA, parent: SHA("8") });
  const { res } = await pollRefusals(gh);
  expect(res.refused.some((r) => r.reason.includes("queued ahead"))).toBe(true);
  expect(
    (await listRuns(db, scope)).filter((r) => r.event === "merge_group" && r.sha === QSHA),
  ).toEqual([]);
});

test("an allowlisted PR queued behind another allowlisted PR keeps trusted_pr", async () => {
  const gh = world();
  gh.state.pulls.push({ number: 6, user: "octocat", headSha: SHA("e") });
  gh.state.queue.length = 0;
  gh.state.queue.push({ ref: queueRef(6), sha: SHA("6") });
  gh.state.queue.push({ ref: queueRef(7, SHA("6")), sha: QSHA, parent: SHA("6") });
  await poll(gh);
  const run = (await listRuns(db, scope)).find((r) => r.event === "merge_group" && r.sha === QSHA)!;
  expect(JSON.parse((await getRun(db, scope, run.id))!.trust as string).class).toBe("trusted_pr");
});

test("a rebase-method group of an allowlisted PR (intermediate commits) keeps trusted_pr", async () => {
  const gh = world();
  gh.state.queue[0]!.parent = SHA("1");
  gh.state.queue.push({ ref: "hidden", sha: SHA("1"), parent: SHA("2"), hidden: true });
  gh.state.queue.push({ ref: "hidden", sha: SHA("2"), hidden: true });
  await poll(gh);
  const run = (await listRuns(db, scope)).find((r) => r.event === "merge_group" && r.sha === QSHA)!;
  expect(JSON.parse((await getRun(db, scope, run.id))!.trust as string).class).toBe("trusted_pr");
});

test("a rebase-method group of 45 commits keeps trusted_pr (the walk is not capped at 40 in total)", async () => {
  const gh = world();
  const sha = (i: number): string => i.toString(16).padStart(40, "a");
  gh.state.queue[0]!.parent = sha(1);
  for (let i = 1; i <= 45; i++) {
    gh.state.queue.push({
      ref: "hidden",
      sha: sha(i),
      ...(i < 45 ? { parent: sha(i + 1) } : {}),
      hidden: true,
    });
  }
  await poll(gh);
  const run = (await listRuns(db, scope)).find((r) => r.event === "merge_group" && r.sha === QSHA)!;
  expect(JSON.parse((await getRun(db, scope, run.id))!.trust as string).class).toBe("trusted_pr");
});

test("look-alike queue branches on a long verified history cost a bounded number of fetches per poll", async () => {
  const gh = world();
  const sha = (i: number): string => i.toString(16).padStart(40, "a");
  const LEN = 1500;
  // A long chain of GitHub-made commits that never reaches the base the branch names claim.
  const chain: typeof gh.state.queue = [];
  for (let i = 1; i <= LEN; i++) {
    chain.push({
      ref: "hidden",
      sha: sha(i),
      ...(i < LEN ? { parent: sha(i + 1) } : {}),
      hidden: true,
    });
  }
  gh.state.queue.length = 0;
  // Writer-made branches: tips are chain commits spaced apart, named for the open allowlisted PR.
  for (let k = 0; k < 6; k++) {
    gh.state.queue.push({
      ref: queueRef(7, sha(9000 + k)),
      sha: sha(1 + k * 240),
      parent: sha(2 + k * 240),
    });
  }
  gh.state.queue.push(...chain.filter((c) => !gh.state.queue.some((q) => q.sha === c.sha)));
  let commitFetches = 0;
  const inner = gh.fetch;
  gh.fetch = async (url: string, init?: RequestInit) => {
    if (/\/commits\/[0-9a-f]{40}$/.test(url)) commitFetches++;
    return inner(url, init);
  };
  await poll(gh);
  expect(commitFetches).toBeLessThanOrEqual(520);
  expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
});

test("an intermediate commit that GitHub did not make refuses the group", async () => {
  const gh = world();
  gh.state.queue[0]!.parent = SHA("1");
  gh.state.queue.push({ ref: "hidden", sha: SHA("1"), verified: false, hidden: true });
  const { posted } = await pollRefusals(gh);
  expect(posted).toHaveLength(1);
  expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
});

test("a group not built on the base sha in its branch name is refused", async () => {
  const gh = world();
  gh.state.queue[0]!.parent = SHA("9");
  const { posted } = await pollRefusals(gh);
  expect(posted).toHaveLength(1);
  expect((await listRuns(db, scope)).some((r) => r.event === "merge_group")).toBe(false);
});

test("a webhook for merge_group wakes the poller for the repo", async () => {
  const { createWebhookHandler, WEBHOOK_PATH } = await import("../src/github/webhook");
  const { WEBHOOK_SECRET, fakeFacts, setup, sign } = await import("./github-helpers");
  const s = await setup();
  const woke: string[] = [];
  const handler = createWebhookHandler({
    db: s.db,
    store: s.store,
    facts: fakeFacts().facts,
    onRepoEvent: (repo, event) => void woke.push(`${repo}:${event}`),
    log: () => {},
  });
  const body = JSON.stringify({
    action: "checks_requested",
    repository: { full_name: "acme/web" },
  });
  await handler.handle(
    new Request(`http://x${WEBHOOK_PATH}`, {
      method: "POST",
      headers: {
        "x-github-event": "merge_group",
        "x-github-delivery": "00000000-bbbb-0000-0000-000000000001",
        "x-hub-signature-256": sign(WEBHOOK_SECRET, body),
      },
      body,
    }),
  );
  await handler.drain();
  expect(woke).toEqual(["acme/web:merge_group"]);
});

test("an unapproved entry past the 20 branch cap is still seen as queued ahead", async () => {
  const gh = world();
  gh.state.pulls.push({ number: 8, user: "stranger", headSha: SHA("e") });
  gh.state.queue.length = 0;
  gh.state.queue.push({ ref: queueRef(7, SHA("8")), sha: QSHA, parent: SHA("8") });
  for (let i = 0; i < 19; i++) {
    gh.state.queue.push({ ref: queueRef(900 + i), sha: SHA("a").slice(0, 36) + String(1000 + i) });
  }
  // The entry ahead (PR 8, a stranger's) is listed after the cap.
  gh.state.queue.push({ ref: queueRef(8), sha: SHA("8") });
  const res = await poll(gh);
  expect(res.refused.some((r) => r.reason.includes("queued ahead"))).toBe(true);
  expect(
    (await listRuns(db, scope)).filter((r) => r.event === "merge_group" && r.sha === QSHA),
  ).toEqual([]);
});
