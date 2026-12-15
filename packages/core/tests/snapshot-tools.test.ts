// Snapshot tool preflight (#830): the commands a job calls, the ones a snapshot lacks, and the
// first-use probe and record.
import { expect, test } from "bun:test";
import type { Provider } from "@turntable/provider-sdk";
import { commandsInScript, missingTools } from "../src/poll/command-scan";
import { previewWorkflow } from "../src/poll/workflow-preview";
import { openDatabase } from "../src/db";
import { getSnapshotTools, putSnapshotTools } from "../src/db/repos/snapshot-tools";
import { probeTools } from "../src/run/tool-probe";

test("commandsInScript finds the first word of each command, through pipes and prefixes", () => {
  const got = commandsInScript(
    [
      "set -e",
      "make build && jq . package.json | sort",
      "sudo docker build . \\",
      "  -t x",
      "FOO=1 python3 -m build; echo $(git rev-parse HEAD)",
      "echo make is not run here",
      "./make-it.sh",
    ].join("\n"),
  );
  expect([...got].toSorted()).toEqual(["docker", "git", "jq", "make", "python3"]);
});

test("missingTools lists called commands the snapshot lacks", () => {
  const job = { steps: [{ run: "make test" }, { uses: "actions/checkout@v4" }, { run: "jq ." }] };
  expect(missingTools(job, ["jq", "git"])).toEqual(["make"]);
  expect(missingTools(job, ["jq", "make"])).toEqual([]);
});

test("missingTools skips a container or services job, which runs in its own image", () => {
  const steps = [{ run: "npm test" }];
  expect(missingTools({ container: "node:20", steps }, ["git"])).toEqual([]);
  expect(missingTools({ services: { db: { image: "postgres" } }, steps }, ["git"])).toEqual([]);
  expect(missingTools({ steps }, ["git"])).toEqual(["npm"]);
});

const WF = `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: make all
      - run: docker ps
`;

test("the preview names missing tools only when the snapshot's tools are known", () => {
  const base = { defaultBranch: "main", vars: {} };
  const known = previewWorkflow(WF, { ...base, snapshotTools: ["make"] });
  expect(known?.jobs[0]?.missing_tools).toEqual(["docker"]);
  const unknown = previewWorkflow(WF, base);
  expect(unknown?.jobs[0]?.missing_tools).toBeUndefined();
});

test("tools are recorded per snapshot", async () => {
  const db = openDatabase(":memory:");
  expect(await getSnapshotTools(db, "snap-a")).toBeUndefined();
  await putSnapshotTools(db, "snap-a", ["make", "git"], 1);
  expect(await getSnapshotTools(db, "snap-a")).toEqual(["git", "make"]);
  expect(await getSnapshotTools(db, "snap-b")).toBeUndefined();
});

test("probeTools keeps only the names it asked about", async () => {
  const provider = {
    exec: {
      start: async () => ({ execId: "e1" }),
      status: async () => ({ state: "exited", exitCode: 0 }),
      logs: async () => ({
        bytes: new TextEncoder().encode("have make\nhave evil-tool\nhave jq\n"),
      }),
    },
  } as unknown as Provider;
  expect((await probeTools(provider, "sb", { pollMs: 1 }))?.toSorted()).toEqual(["jq", "make"]);
});

test("commandsInScript ignores `command -v` lookups and ${var} expansions", () => {
  expect([
    ...commandsInScript(
      'command -v jq || apt-get install -y jq\nif ! command -v make; then exit 0; fi\necho "${go}"',
    ),
  ]).toEqual([]);
  expect([...commandsInScript("command jq . x.json")]).toEqual(["jq"]);
});

// #1061: the warning names the class's snapshot, and the API shows the recorded tools.
import { previewSnapshotNames, toolsForJobs } from "../src/poll/workflow-preview";
import { parseSandboxSizes } from "../src/scheduler/sandbox-size";
import { imageView } from "../src/ops/definitions/sandbox-images";

const SIZES = parseSandboxSizes(
  JSON.stringify({
    classes: {
      small: { cpus: 1 },
      release: { cpus: 2, providers: { daytona: { snapshot: "release-snap", ttlSeconds: 3600 } } },
    },
    labels: { "release-box": "release" },
    default: "small",
  }),
  "test",
);

test("the preview warns, naming the class snapshot, for a tool its image lacks", () => {
  const wf = `
on: push
jobs:
  build:
    runs-on: release-box
    steps:
      - run: make all
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: make lint
`;
  const recorded = new Map([["release-snap", ["git"]]]);
  const p = previewWorkflow(wf, {
    defaultBranch: "main",
    vars: {},
    toolsFor: toolsForJobs(SIZES, null, recorded),
  });
  const build = p?.jobs.find((j) => j.job_id === "build");
  expect(build?.missing_tools).toEqual(["make"]);
  expect(build?.missing_tools_warning).toContain("snapshot release-snap (class release)");
  expect(build?.missing_tools_warning).toContain("install it in a step, or add it to the snapshot");
  // The default class has no snapshot, so nothing is known and nothing is claimed.
  expect(p?.jobs.find((j) => j.job_id === "lint")?.missing_tools).toBeUndefined();
});

test("the project's snapshot beats the class's, and a present tool is not a warning", () => {
  const wf = `on: push\njobs:\n  b:\n    runs-on: release-box\n    steps:\n      - run: make\n`;
  const recorded = new Map([
    ["proj", ["make"]],
    ["release-snap", []],
  ]);
  const p = previewWorkflow(wf, {
    defaultBranch: "main",
    vars: {},
    toolsFor: toolsForJobs(SIZES, "proj", recorded),
  });
  expect(p?.jobs[0]?.missing_tools).toEqual([]);
  expect(p?.jobs[0]?.missing_tools_warning).toBeUndefined();
  expect(previewSnapshotNames(SIZES, "proj").toSorted()).toEqual(["proj", "release-snap"]);
});

test("a registered image's view carries the probed tools, or null before a first use", () => {
  const img = {
    name: "snap",
    image: "ghcr.io/turntable-ci/x@sha256:" + "a".repeat(64),
    digest: "sha256:" + "a".repeat(64),
    source: "turntable" as const,
    provider: "daytona",
    state: "ready" as const,
    registeredBy: "u",
    registeredAt: 1,
  };
  expect(imageView(img).tools).toBeNull();
  expect(imageView(img, ["git", "make"]).tools).toEqual(["git", "make"]);
});
