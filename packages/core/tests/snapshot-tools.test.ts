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
