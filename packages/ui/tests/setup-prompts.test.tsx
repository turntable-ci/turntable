import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { OnboardingApi, SetupPrompt } from "../src/api/onboarding";
import { loadSetupPrompts, SetupPromptsView } from "../src/features/onboarding/setup-prompts";
import { createFixtureOnboarding } from "../src/api/fixture/onboarding";

const mk = (kind: SetupPrompt["kind"]): SetupPrompt => ({
  kind,
  title: `T ${kind}`,
  agent_prompt: `org \`acme\`, project \`web\`, repo \`acme/web\` ${kind}`,
  checklist: ["Do the passkey step"],
});
const all = [mk("project_setup"), mk("secret_provider"), mk("secret_mapping")];

describe("setup prompts view", () => {
  test("each page renders its prompt and checklist with the real values", () => {
    for (const kind of ["project_setup", "secret_provider", "secret_mapping"] as const) {
      const h = renderToStaticMarkup(<SetupPromptsView prompts={all} kinds={[kind]} />);
      expect(h).toContain(`setup-prompt-${kind}`);
      expect(h).toContain("org `acme`".replace(/`/g, "`"));
      expect(h).toContain("acme/web");
      expect(h).toContain("Copy prompt");
      expect(h).toContain("Do the passkey step");
    }
  });
  test("only the requested kinds render", () => {
    const h = renderToStaticMarkup(<SetupPromptsView prompts={all} kinds={["secret_mapping"]} />);
    expect(h).not.toContain("setup-prompt-project_setup");
  });
  test("the fixture api returns all three and ends with the no-secrets line", async () => {
    const r = await createFixtureOnboarding().setupPrompts({ org: "acme", project: "web" });
    expect(r.prompts.map((p) => p.kind).toSorted()).toEqual([
      "project_setup",
      "secret_mapping",
      "secret_provider",
    ]);
    for (const p of r.prompts) expect(p.agent_prompt).toContain("Never print or paste secret");
  });
});

describe("the pages ask for their own org and project", () => {
  type Args = Parameters<OnboardingApi["setupPrompts"]>[0];
  // Echoes what it was asked for, as the real op does, so a page that passes the wrong
  // org or project renders the wrong text and the test fails.
  const recording = () => {
    const calls: Args[] = [];
    return {
      calls,
      api: {
        async setupPrompts(a: Args) {
          calls.push(a);
          const text = (k: string) =>
            `${k} for org \`${a.org}\`, project \`${a.project}\`, repo \`${a.org}/${a.project}\``;
          return {
            needed_names: [],
            prompts: (["project_setup", "secret_provider", "secret_mapping"] as const).map(
              (kind) => ({
                kind,
                title: kind,
                agent_prompt: text(kind),
                checklist: ["Confirm with your passkey"],
              }),
            ),
          };
        },
      },
    };
  };
  test("the wizard preview step shows its project's values and skips the second workflow read", async () => {
    const { api, calls } = recording();
    const r = await loadSetupPrompts(api, {
      org: "acme",
      project: "web",
      kinds: ["project_setup"],
    });
    expect(calls).toEqual([{ org: "acme", project: "web", preview: false }]);
    const h = renderToStaticMarkup(
      <SetupPromptsView prompts={r.prompts} kinds={["project_setup"]} />,
    );
    expect(h).toContain("org `acme`, project `web`, repo `acme/web`");
    expect(h).not.toContain("setup-prompt-secret_mapping");
  });
  test("the secrets section reads the workflows for the mapping prompt", async () => {
    const { api, calls } = recording();
    const kinds = ["secret_provider", "secret_mapping"] as const;
    const r = await loadSetupPrompts(api, { org: "o2", project: "p2", kinds: [...kinds] });
    expect(calls).toEqual([{ org: "o2", project: "p2" }]);
    const h = renderToStaticMarkup(<SetupPromptsView prompts={r.prompts} kinds={[...kinds]} />);
    expect(h).toContain("org `o2`, project `p2`, repo `o2/p2`");
    expect(h).toContain("setup-prompt-secret_provider");
    expect(h).toContain("setup-prompt-secret_mapping");
  });
});
