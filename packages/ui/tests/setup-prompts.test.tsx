import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SetupPrompt } from "../src/api/onboarding";
import { SetupPromptsView } from "../src/features/onboarding/setup-prompts";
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
