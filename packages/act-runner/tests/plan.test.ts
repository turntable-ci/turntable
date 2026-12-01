import { describe, expect, test } from "bun:test";
import { checkoutStubAction } from "../src/checkout-stub";
import {
  PlanError,
  assertNoDockerAccess,
  assertPinned,
  localActionDir,
  planJob,
  resolveActions,
  rebuildArgv,
  rewriteUses,
  staticResolver,
  untrustedIn,
} from "../src/plan";

const noFiles = (): undefined => undefined;
const CO = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const wf = (job: string): string => `name: t\non: push\njobs:\n  j:\n${job}`;
const plan = (job: string) =>
  planJob(wf(job), "j", {
    workflowPath: ".github/workflows/ci.yml",
    readFile: noFiles,
  });
const feature = (job: string): string | undefined => {
  try {
    plan(job);
  } catch (e) {
    if (e instanceof PlanError) return e.feature;
    throw e;
  }
  return undefined;
};

describe("planJob accepts", () => {
  test("simple job: argv has -W, --concurrent-jobs, host mode, never -n", () => {
    const p = plan(
      `    runs-on: ubuntu-latest\n    steps:\n      - uses: ${CO}\n      - run: echo hi\n`,
    );
    expect(p.argv[0]).toBe("/tmp/tt-act/act");
    expect(p.argv).toContain("-W");
    expect(p.argv[p.argv.indexOf("-W") + 1]).toBe(".github/workflows/ci.yml");
    expect(p.argv[p.argv.indexOf("-j") + 1]).toBe("j");
    expect(p.argv).toContain("--concurrent-jobs");
    expect(p.argv).toContain("--json");
    expect(p.argv).toContain("--no-skip-checkout");
    expect(p.argv[p.argv.indexOf("--artifact-server-addr") + 1]).toBe("127.0.0.1");
    expect(p.argv[p.argv.indexOf("--cache-server-addr") + 1]).toBe("127.0.0.1");
    expect(p.argv).toContain("ubuntu-latest=-self-hosted");
    for (const bad of ["-n", "--dryrun"]) expect(p.argv).not.toContain(bad);
    expect(p.checkoutRefs).toEqual([CO]);
    expect(p.argv).toContain(`${CO}=/tmp/tt-act/stubs/checkout-0`);
    expect(p.cwd).toBe("/tmp/tt-act/repo");
  });
  test("one --local-repository per distinct checkout ref", () => {
    const p = plan(
      `    runs-on: [self-hosted, linux]\n    steps:\n      - uses: ${CO}\n      - uses: ${CO}\n      - uses: actions/checkout@v4\n        with: { path: x }\n`,
    );
    expect(p.argv.filter((a) => a === "--local-repository")).toHaveLength(2);
  });
  test("empty needs is fine", () => {
    expect(feature("    runs-on: ubuntu-24.04\n    needs: []\n    steps: []\n")).toBeUndefined();
  });
});

describe("planJob rejects, naming the feature", () => {
  const base = "    runs-on: ubuntu-latest\n";
  test.each([
    ["needs", `${base}    needs: other\n    steps: []\n`],
    ["services", `${base}    services:\n      db:\n        image: postgres\n    steps: []\n`],
    ["container", `${base}    container: node:22\n    steps: []\n`],
    ["matrix", `${base}    strategy:\n      matrix:\n        n: [1, 2]\n    steps: []\n`],
    ["non-Linux runs-on", "    runs-on: windows-latest\n    steps: []\n"],
    ["non-Linux runs-on", "    runs-on: macos-14\n    steps: []\n"],
    ["runs-on expression", "    runs-on: ${{ matrix.os }}\n    steps: []\n"],
    ["docker:// action", `${base}    steps:\n      - uses: docker://alpine:3\n`],
    ["reusable workflow", "    uses: ./.github/workflows/x.yml\n"],
  ])("%s", (name, job) => {
    expect(feature(job)).toBe(name);
  });
  test("unknown job and bad yaml", () => {
    expect(() =>
      planJob(wf("    runs-on: ubuntu-latest\n    steps: []\n"), "nope", {
        workflowPath: "w",
        readFile: noFiles,
      }),
    ).toThrow(PlanError);
    expect(() => planJob("a: [", "j", { workflowPath: "w", readFile: noFiles })).toThrow(PlanError);
  });
});

const SHA = "a".repeat(40);

describe("security requirements", () => {
  test("never mounts the container socket", () => {
    const p = plan("    runs-on: ubuntu-latest\n    steps: []\n");
    const i = p.argv.indexOf("--container-daemon-socket");
    expect(p.argv[i + 1]).toBe("-");
    for (const bad of ["-b", "--bind"]) expect(p.argv).not.toContain(bad);
    expect(p.argv.join(" ")).not.toContain("docker.sock");
  });

  test("records the action list with shas; tags stay unresolved until resolveActions", async () => {
    const p = plan(
      `    runs-on: ubuntu-latest\n    steps:\n      - uses: ${CO}\n      - uses: acme/tool/sub@v1\n      - uses: acme/pinned@${SHA}\n      - uses: ./local\n`,
    );
    expect(p.actions.map((a) => [a.repo, a.subpath, a.ref, a.sha, a.kind])).toEqual([
      ["actions/checkout", "", CO.split("@")[1], CO.split("@")[1], "checkout"],
      ["acme/tool", "sub", "v1", undefined, "remote"],
      ["acme/pinned", "", SHA, SHA, "remote"],
    ]);
    expect(p.argv).toContain("acme/tool@v1=/tmp/tt-act/stubs/action-1");
    const r = await resolveActions(p, staticResolver({ "acme/tool@v1": "d".repeat(40) }));
    expect(r.actions[1]?.sha).toBe("d".repeat(40));
    expect(r.argv).toContain(`acme/tool@${"d".repeat(40)}=/tmp/tt-act/stubs/action-1`);
    expect(r.actions[2]?.sha).toBe(SHA);
    expect(p.actions[1]?.sha).toBeUndefined();
  });

  test("warns on untrusted context interpolated into run and script", () => {
    const p = plan(
      `    runs-on: ubuntu-latest\n    steps:\n      - name: bad\n        run: echo "\${{ github.event.pull_request.title }}"\n      - name: ok\n        env:\n          T: \${{ github.event.pull_request.title }}\n        run: echo "$T \${{ github.sha }}"\n      - uses: acme/gs@${SHA}\n        with:\n          script: console.log('\${{ github.head_ref }}')\n`,
    );
    expect(p.warnings.map((w) => [w.code, w.step, w.expression])).toEqual([
      ["untrusted-expression", "bad", "github.event.pull_request.title"],
      ["untrusted-expression", "step 3", "github.head_ref"],
    ]);
  });

  test.each([
    "github.event.pull_request.title",
    "github.event.pull_request.body",
    "github.event.pull_request.head.ref",
    "github.event.pull_request.head.label",
    "github.event.issue.title",
    "github.event.issue.body",
    "github.event.comment.body",
    "github.event.review.body",
    "github.head_ref",
    "github.event.commits.*.message",
    "github.event.commits[0].message",
    "github.event.commits[1].author.name",
    "github.event.head_commit.message",
  ])("untrusted: %s", (e) => {
    expect(untrustedIn("s", `echo "\${{ ${e} }}"`)).toHaveLength(1);
  });

  test("trusted expressions do not warn", () => {
    expect(
      untrustedIn("s", "echo ${{ github.sha }} ${{ secrets.X }} ${{ steps.a.outputs.b }}"),
    ).toEqual([]);
  });

  test("a job's argv and a checked command never expose docker", () => {
    expect(() => assertNoDockerAccess(["act", "-v", "/var/run/docker.sock:/x"])).toThrow(PlanError);
    expect(() => assertNoDockerAccess(["act", "--privileged"])).toThrow(PlanError);
    expect(() => assertNoDockerAccess(["act", "--container-daemon-socket", "/var/run/x"])).toThrow(
      PlanError,
    );
    expect(() => assertNoDockerAccess(["act", "-b"])).toThrow(PlanError);
    const p = plan("    runs-on: ubuntu-latest\n    steps: []\n");
    expect(() => assertNoDockerAccess(p.argv)).not.toThrow();
  });

  test("rewriteUses pins tags to shas, keeps comments, passes shas through", () => {
    const sha = "e".repeat(40);
    const text = `steps:\n  - uses: acme/tool/sub@v1 # keep\n  - uses: "acme/other@main"\n  - uses: acme/pinned@${SHA}\n`;
    const p = plan(
      `    runs-on: ubuntu-latest\n    steps:\n      - uses: acme/tool/sub@v1\n      - uses: acme/other@main\n      - uses: acme/pinned@${SHA}\n`,
    );
    const actions = p.actions.map((a) => (a.sha ? a : { ...a, sha }));
    expect(rewriteUses(text, actions)).toBe(
      `steps:\n  - uses: acme/tool/sub@${sha} # keep\n  - uses: "acme/other@${sha}" # main\n  - uses: acme/pinned@${SHA}\n`,
    );
  });

  test("local composite actions are scanned and rewritten too", async () => {
    const files: Record<string, string> = {
      ".github/actions/x/action.yml":
        'name: x\nruns:\n  using: composite\n  steps:\n    - uses: acme/inner@v2\n    - shell: bash\n      run: echo "${{ github.head_ref }}"\n',
    };
    const p = planJob(
      wf("    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/x\n"),
      "j",
      { workflowPath: ".github/workflows/ci.yml", readFile: (f) => files[f] },
    );
    expect(p.actions.map((a) => a.uses)).toEqual(["acme/inner@v2"]);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]?.file).toBe(".github/actions/x/action.yml");
    const r = await resolveActions(p, staticResolver({ "acme/inner@v2": "f".repeat(40) }));
    const f = r.files.find((x) => x.path.endsWith("action.yml"));
    expect(f?.text).toContain(`acme/inner@${"f".repeat(40)} # v2`);
  });

  test("checkout stub works from the delivered repository, never touches the network", () => {
    const s = checkoutStubAction("/tmp/tt-act/repo");
    for (const net of [
      "git fetch",
      "git clone",
      "git pull",
      "curl",
      "wget",
      "http://",
      "https://",
    ]) {
      expect(s).not.toContain(net);
    }
    expect(s).toContain("src='/tmp/tt-act/repo'");
    expect(s).toContain('cp -a "$src/.git" "$dest/.git"');
    // Submodules come from what was delivered: a module that is missing fails, it is not fetched.
    expect(s).toContain("--no-fetch");
  });
});

describe("pinning fails closed whatever the YAML looks like", () => {
  const SHA2 = "d".repeat(40);
  const head = "    runs-on: ubuntu-latest\n    steps:\n";
  const forms: [string, string][] = [
    ["plain list item", "      - uses: acme/tool@v1\n"],
    ["flow mapping", "      - { uses: acme/tool@v1, with: { a: b } }\n"],
    ["quoted key", '      - "uses": acme/tool@v1\n'],
    ["quoted value", "      - uses: 'acme/tool@v1'\n"],
    ["block scalar", "      - uses: >-\n          acme/tool@v1\n"],
    ["name on same line", "      - name: x\n        uses: acme/tool@v1\n"],
    ["anchor and alias", "      - &s\n        uses: acme/tool@v1\n      - *s\n"],
    ["merge key", "      - <<: { uses: acme/tool@v1 }\n"],
  ];
  test.each(forms)("%s is delivered locally by sha (never fetched)", async (_n, steps) => {
    const p = plan(head + steps);
    const r = await resolveActions(p, staticResolver({ "acme/tool@v1": SHA2 }));
    // Both the written ref and the sha point at the same sha-delivered dir.
    const keys = r.argv.filter((_a, i) => r.argv[i - 1] === "--local-repository");
    expect(keys).toContain("acme/tool@v1=/tmp/tt-act/stubs/action-0");
    expect(keys).toContain(`acme/tool@${SHA2}=/tmp/tt-act/stubs/action-0`);
    expect(() => assertPinned(r)).not.toThrow();
  });

  const stripMappings = (argv: string[]): string[] =>
    argv.filter((a, i) => a !== "--local-repository" && argv[i - 1] !== "--local-repository");

  test.each([
    ["a tag", "acme/tool@v1"],
    ["a sha", `acme/tool@${SHA}`],
  ])("%s with no local mapping throws unpinned-action", async (_n, uses) => {
    const p = plan(head + `      - { uses: ${uses} }\n`);
    const r = await resolveActions(p, staticResolver({ "acme/tool@v1": SHA2 }));
    expect(() => assertPinned(r)).not.toThrow();
    try {
      assertPinned({ ...r, argv: stripMappings(r.argv) });
      throw new Error("expected PlanError");
    } catch (e) {
      expect(e).toBeInstanceOf(PlanError);
      expect((e as PlanError).feature).toBe("unpinned-action");
    }
  });
});

describe("local action paths cannot leave the repository", () => {
  const wfUses = (uses: string) =>
    `name: t\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${uses}\n`;
  const planUses = (uses: string, readFile: (p: string) => string | undefined = () => undefined) =>
    planJob(wfUses(uses), "a", { workflowPath: ".github/workflows/ci.yml", readFile });

  test("localActionDir normalises inside paths and refuses the rest", () => {
    expect(localActionDir("./.github/actions/x")).toBe(".github/actions/x");
    expect(localActionDir("./.github/actions/x/")).toBe(".github/actions/x");
    expect(localActionDir("./a/b/../c")).toBe("a/c");
    expect(localActionDir("./")).toBe("");
    for (const bad of ["./..", "./../x", "./a/../../x", "../x", "/etc/x", "./a\\b", "./a\0b"]) {
      expect(localActionDir(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  test("a uses: that climbs out is a PlanError and nothing is read for it", () => {
    for (const uses of ["./../../../../etc/x", "./a/../../b", "../x", "./.."]) {
      const reads: string[] = [];
      expect(() => planUses(uses, (p) => (reads.push(p), undefined)), uses).toThrow(PlanError);
      expect(reads, uses).toEqual([]);
    }
  });

  test("an ordinary local action is still read, including the repo root", () => {
    const reads: string[] = [];
    planUses("./.github/actions/x", (p) => (reads.push(p), undefined));
    expect(reads).toEqual([".github/actions/x/action.yml", ".github/actions/x/action.yaml"]);
    const root: string[] = [];
    planUses("./", (p) => (root.push(p), undefined));
    expect(root).toEqual(["action.yml", "action.yaml"]); // never an absolute "/action.yml"
  });
});

describe("local actions: runs.using is normalised and fails closed", () => {
  const using = (u: string, steps = ""): string => `name: l\nruns:\n  using: ${u}\n${steps}`;
  const plan2 = (files: Record<string, string>) =>
    planJob(wf("    runs-on: ubuntu-latest\n    steps:\n      - uses: ./l\n"), "j", {
      workflowPath: ".github/workflows/ci.yml",
      readFile: (f) => files[f],
    });

  test.each(["composite", "Composite", " COMPOSITE "])(
    "a %j local composite is still scanned",
    (u) => {
      const p = plan2({ "l/action.yml": using(u, "  steps:\n    - uses: acme/tool@v1\n") });
      expect(p.actions.map((a) => a.uses)).toEqual(["acme/tool@v1"]);
    },
  );

  test("docker, unknown runtimes and a composite without steps are refused", () => {
    expect(() => plan2({ "l/action.yml": using("Docker") })).toThrow(/docker action/);
    expect(() => plan2({ "l/action.yml": using("bash") })).toThrow(/unsupported runs.using/);
    expect(() => plan2({ "l/action.yml": using("composite") })).toThrow(/without a steps list/);
    expect(() => plan2({ "l/action.yml": using("node20", "  main: i.js\n") })).not.toThrow();
  });

  test("local actions nested deeper than the cap are refused, not ignored", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i += 1) {
      files[`${i === 0 ? "l" : `n${i}`}/action.yml`] = using(
        "composite",
        `  steps:\n    - uses: ./n${i + 1}\n`,
      );
    }
    files["n8/action.yml"] = using("node20", "  main: i.js\n");
    expect(() => plan2(files)).toThrow(/deeper than 5/);
  });
});

describe("the control-plane cache", () => {
  const base = plan("    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
  test("without a cache URL act keeps its own cache server and no cache env is passed", () => {
    expect(base.argv.some((a) => a.startsWith("ACTIONS_CACHE_URL"))).toBe(false);
  });
  test("with one, act is told the URL as the job's ACTIONS_CACHE_URL and the plan never stores it", () => {
    const withCache = rebuildArgv({
      ...base,
      cacheUrl: "http://host.docker.internal:8080/_cache/tok/",
    });
    const i = withCache.argv.indexOf("--env");
    expect(withCache.argv[i + 1]).toBe(
      "ACTIONS_CACHE_URL=http://host.docker.internal:8080/_cache/tok/",
    );
    // The original plan (the one stored) carries no URL and so no credential.
    expect(JSON.stringify(base)).not.toContain("_cache/");
    expect(() => rebuildArgv(withCache)).not.toThrow();
  });
});

describe("the control-plane cache, v2", () => {
  const base = plan("    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
  const envs = (p: { argv: string[] }) =>
    p.argv.flatMap((a, i, all) => (all[i - 1] === "--env" ? [a] : []));
  test("without it no v2 variable is passed", () => {
    expect(envs(rebuildArgv({ ...base, cacheUrl: "http://h/_cache/t/" })).join("\n")).not.toContain(
      "ACTIONS_CACHE_SERVICE_V2",
    );
  });
  test("with it the job gets the flag, the results URL and the token, and v1's URL stays", () => {
    const e = envs(
      rebuildArgv({
        ...base,
        cacheUrl: "http://h/_cache/t/",
        cacheV2: { resultsUrl: "http://h/", token: "tok" },
      }),
    );
    expect(e).toContain("ACTIONS_CACHE_SERVICE_V2=true");
    expect(e).toContain("ACTIONS_RESULTS_URL=http://h/");
    expect(e).toContain("ACTIONS_RUNTIME_TOKEN=tok");
    expect(e).toContain("ACTIONS_CACHE_URL=http://h/_cache/t/");
  });
  test("with an artifact credential too, the artifact service's URL and token are the ones set", () => {
    const e = envs(
      rebuildArgv({
        ...base,
        cacheUrl: "http://h/_cache/t/",
        cacheV2: { resultsUrl: "http://h/", token: "tok" },
        artifacts: { resultsUrl: "http://a/", token: "a.b.c" },
      }),
    );
    expect(e.filter((x) => x.startsWith("ACTIONS_RESULTS_URL="))).toEqual([
      "ACTIONS_RESULTS_URL=http://a/",
    ]);
    expect(e.filter((x) => x.startsWith("ACTIONS_RUNTIME_TOKEN="))).toEqual([
      "ACTIONS_RUNTIME_TOKEN=a.b.c",
    ]);
    expect(e).toContain("ACTIONS_CACHE_SERVICE_V2=true");
  });
});

describe("the control-plane artifact service", () => {
  const base = plan("    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
  test("without one, no artifact env is passed", () => {
    expect(base.argv.some((a) => a.startsWith("ACTIONS_RESULTS_URL"))).toBe(false);
    expect(base.argv.some((a) => a.startsWith("ACTIONS_RUNTIME_TOKEN"))).toBe(false);
  });
  test("with one, the job gets ACTIONS_RESULTS_URL and ACTIONS_RUNTIME_TOKEN and the stored plan has neither", () => {
    const withArtifacts = rebuildArgv({
      ...base,
      cacheUrl: "http://host/_cache/tok/",
      artifacts: { resultsUrl: "http://host:8080/", token: "a.b.c" },
    });
    const envs = withArtifacts.argv.flatMap((a, i, all) => (all[i - 1] === "--env" ? [a] : []));
    expect(envs).toContain("ACTIONS_RESULTS_URL=http://host:8080/");
    expect(envs).toContain("ACTIONS_RUNTIME_TOKEN=a.b.c");
    expect(envs).toContain("ACTIONS_CACHE_URL=http://host/_cache/tok/");
    expect(JSON.stringify(base)).not.toContain("a.b.c");
  });
});

describe("merge_group GITHUB_REF (#840)", () => {
  const wf =
    "name: t\non: merge_group\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
  const q = "refs/heads/gh-readonly-queue/main/pr-7-0123456789abcdef0123456789abcdef01234567";
  const mk = (event: string, ref?: string) =>
    planJob(wf, "a", {
      workflowPath: ".github/workflows/ci.yml",
      readFile: () => undefined,
      event,
      ...(ref ? { ref } : {}),
    });
  test("a merge_group job passes the queue ref as GITHUB_REF", () => {
    expect(mk("merge_group", q).argv).toContain(`GITHUB_REF=${q}`);
  });
  test("GITHUB_HEAD_REF and GITHUB_BASE_REF stay unset, empty as on GitHub for merge_group", () => {
    const a = mk("merge_group", q).argv.join(" ");
    expect(a).not.toContain("GITHUB_HEAD_REF");
    expect(a).not.toContain("GITHUB_BASE_REF");
  });
  test("other events and non-queue refs pass none", () => {
    expect(mk("push", q).argv.join(" ")).not.toContain("GITHUB_REF");
    expect(mk("merge_group", "refs/heads/main").argv.join(" ")).not.toContain("GITHUB_REF");
    expect(mk("merge_group").argv.join(" ")).not.toContain("GITHUB_REF");
  });
});
