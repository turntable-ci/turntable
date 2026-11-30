// Issue #838: a label change on an allowlisted PR's current head runs the workflow when its
// `types` include labeled / unlabeled, once per (head, label set), under the hourly cap.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { type Db, ensureLocalTenant, listRuns, openDatabase, type Scope } from "../src/db";
import { GithubClient, pollConfigSchema, pollRepo } from "../src/poll";
import { SHA, makeGithub } from "./github-stub";

setDefaultTimeout(30_000);

const opened: Db[] = [];
afterAll(() => {
  for (const d of opened) d.close();
});

const wf = (types: string) =>
  `name: CI\non:\n  pull_request:\n    types: [${types}]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`;
const DEFAULT = "opened, synchronize, reopened";
const WITH_LABELS = "opened, synchronize, reopened, labeled, unlabeled";

async function setup(types: string, extra: Record<string, unknown> = {}, yaml: string = wf(types)) {
  const db = openDatabase(":memory:");
  opened.push(db);
  const scope = (await ensureLocalTenant(db)) as Required<Scope>;
  const gh = makeGithub();
  gh.state.files.set("*", yaml);
  const cfg = pollConfigSchema.parse({
    allowUnauthenticated: true,
    repos: [
      {
        repo: "acme/web",
        workflow: ".github/workflows/ci.yml",
        defaultBranch: "main",
        prMode: "allowlist",
        prBaseline: false,
        authors: ["octocat"],
        ...extra,
      },
    ],
  });
  const github = new GithubClient({
    fetch: gh.fetch,
    baseUrl: "https://api.github.com",
    token: undefined,
  });
  const poll = () =>
    pollRepo({ db, github, provider: "docker", now: () => 1_800_000_000_000 }, cfg.repos[0]!);
  const prRuns = async () => (await listRuns(db, scope)).filter((r) => r.event === "pull_request");
  const labels = (l: string[]) => {
    gh.state.pulls = [{ number: 7, user: "octocat", headSha: SHA("d"), labels: l }];
  };
  return { gh, poll, prRuns, labels };
}

const actions = (runs: { plan?: string | null }[]): string[] =>
  runs
    .map((r) => JSON.parse(r.plan ?? "{}") as { github?: { event?: { action?: string } } })
    .map((p) => p.github?.event?.action ?? "");

test("a label added at the same head runs with action labeled and the current labels", async () => {
  const t = await setup(WITH_LABELS);
  t.labels([]);
  await t.poll();
  t.labels(["ci:full"]);
  await t.poll();
  await t.poll(); // not repeated
  const runs = await t.prRuns();
  expect(runs).toHaveLength(2);
  const labeled = runs.find((r) => (r as { plan?: string }).plan?.includes('"labeled"'))!;
  const ev = (JSON.parse((labeled as { plan: string }).plan) as any).github.event;
  expect(ev.action).toBe("labeled");
  expect(ev.pull_request.labels).toEqual([{ name: "ci:full" }]);
});

test("a label removed is unlabeled", async () => {
  const t = await setup(WITH_LABELS);
  t.labels(["a", "b"]);
  await t.poll();
  t.labels(["a"]);
  await t.poll();
  const runs = await t.prRuns();
  expect(runs).toHaveLength(2);
  expect(actions(runs as never)).toContain("unlabeled");
});

test("one run per (head, label set): toggling back to a set that ran does not re-run", async () => {
  const t = await setup(WITH_LABELS);
  t.labels([]);
  await t.poll();
  t.labels(["x"]);
  await t.poll();
  t.labels([]); // back to the first set: already ran
  await t.poll();
  t.labels(["x"]);
  await t.poll();
  expect(await t.prRuns()).toHaveLength(2);
  t.labels(["x", "y"]); // a new set
  await t.poll();
  expect(await t.prRuns()).toHaveLength(3);
});

test("no labeled or unlabeled in the workflow's types: no run, and no repeat work", async () => {
  const t = await setup(DEFAULT);
  t.labels([]);
  await t.poll();
  t.labels(["x"]);
  await t.poll();
  await t.poll();
  expect(await t.prRuns()).toHaveLength(1);
});

test("a new head runs as before, and a label change counts under maxRunsPerHour", async () => {
  const t = await setup(WITH_LABELS, { maxRunsPerHour: 2 });
  t.labels([]);
  await t.poll();
  t.labels(["x"]);
  await t.poll();
  t.labels(["x", "y"]);
  const r = await t.poll();
  expect(await t.prRuns()).toHaveLength(2);
  expect(r.refused.some((x) => x.reason.includes("hourly run cap"))).toBe(true);
});

test("toggling back keeps the baseline: [x,y] -> [x] -> [x,y] -> [y] is unlabeled", async () => {
  const t = await setup("opened, synchronize, reopened, unlabeled");
  t.labels(["x", "y"]);
  await t.poll();
  t.labels(["x"]);
  await t.poll();
  t.labels(["x", "y"]); // already ran: no run, baseline moves
  await t.poll();
  t.labels(["y"]);
  await t.poll();
  const runs = await t.prRuns();
  expect(runs).toHaveLength(3);
  expect(actions(runs as never).filter((a) => a === "unlabeled")).toHaveLength(2);
});

test("a very large label set does not break the marker", async () => {
  const t = await setup(WITH_LABELS);
  const big = (n: number) => Array.from({ length: n }, (_, i) => `label-${i}-${"z".repeat(40)}`);
  t.labels(big(100));
  await t.poll();
  t.labels(big(99));
  await t.poll();
  expect(await t.prRuns()).toHaveLength(2);
});

test("a workflow whose jobs read the labels runs on a label change without labeled in types", async () => {
  const yaml = wf(DEFAULT).replace(
    "- run: echo hi",
    "- if: contains(github.event.pull_request.labels.*.name, 'ci:full')\n        run: echo hi",
  );
  const t = await setup(DEFAULT, {}, yaml);
  t.labels([]);
  await t.poll();
  t.labels(["ci:full"]);
  await t.poll();
  expect(await t.prRuns()).toHaveLength(2);
});
