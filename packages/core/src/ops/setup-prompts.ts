// The agent prompts and human checklists the setup pages show (#658). Pure: the op and the web UI
// both get them from `get_setup_prompts`, so MCP users see the same text. Inputs are names only
// (org, project, repo, vault and secret names from workflow files); no value or token is ever an
// input, so none can appear in the output.
import { z } from "zod";
import { secretsSummary, type PreviewWorkflowsOutput } from "./onboarding-schemas";

export const SETUP_PROMPT_KINDS = ["project_setup", "secret_provider", "secret_mapping"] as const;
export type SetupPromptKind = (typeof SETUP_PROMPT_KINDS)[number];

export const NEVER_PRINT_SECRETS =
  "Never print or paste secret values into chat; values go only into the Turntable form or the password manager.";

export const setupPromptsInput = z.object({
  vault: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\w .-]+$/)
    .optional()
    .describe("Name of the password-manager vault to scope the service account to."),
  preview: z
    .enum(["yes", "no"])
    .optional()
    .describe(
      "Read the project's workflows (GitHub reads) to list jobs and secret names. Default yes; " +
        "no skips the read and the prompts tell the agent to call `preview_workflows` itself.",
    ),
});

export const setupPromptsOutput = z.object({
  prompts: z.array(
    z.object({
      kind: z.enum(SETUP_PROMPT_KINDS),
      title: z.string(),
      agent_prompt: z.string().describe("Text to paste into the user's coding agent."),
      checklist: z.array(z.string()).describe("Steps only a signed-in person can do (passkey)."),
    }),
  ),
  needed_names: z.array(z.string()).describe("Secret names used by jobs that will run, sorted."),
});
export type SetupPromptsOutput = z.infer<typeof setupPromptsOutput>;

export type SetupPromptContext = {
  org: string;
  project: string;
  /** `owner/repo`, or null when the project has no bound repo. */
  repo: string | null;
  vault?: string | undefined;
  /** Null when the preview was skipped or could not be read. */
  preview: Pick<PreviewWorkflowsOutput, "workflows" | "default_branch"> | null;
};

/** GitHub's job id grammar. A workflow key is free text, so anything else never reaches a prompt. */
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** A name from a workflow file goes on one line, in backticks, with no control characters. */
function safe(s: string): string {
  return s.replace(/[^\x20-\x7e]/g, "?").replace(/`/g, "'");
}

export function buildSetupPrompts(c: SetupPromptContext): SetupPromptsOutput {
  const { needed } = c.preview ? secretsSummary(c.preview.workflows) : { needed: [] as string[] };
  const where = `org \`${safe(c.org)}\`, project \`${safe(c.project)}\`${c.repo ? `, repo \`${safe(c.repo)}\`` : ""}`;
  const vault = c.vault ? `\`${safe(c.vault)}\`` : "the vault I name";
  let dropped = 0;
  const willRun = (c.preview?.workflows ?? []).flatMap((w) =>
    w.jobs
      .filter((j) => j.will_run)
      .flatMap((j) => {
        if (!JOB_ID.test(j.job_id) || /[^\w./-]/.test(w.path)) {
          dropped++;
          return [];
        }
        return [`\`${w.path}:${j.job_id}\``];
      }),
  );
  const jobsLine = !c.preview
    ? "I have not read the workflows for you: call `preview_workflows` to see which jobs will run."
    : willRun.length > 0
      ? `Jobs the preview says will run: ${willRun.join(", ")}.${dropped > 0 ? ` (${dropped} more with unusual ids not listed.)` : ""}`
      : dropped > 0
        ? `${dropped} jobs will run, with unusual ids not listed here.`
        : "The preview lists no jobs that will run yet.";

  const setup = [
    `I am setting up Turntable CI for ${where}.`,
    `Read this repo's .github/workflows files${c.preview ? ` at ${safe(c.preview.default_branch)}` : ""} and report:`,
    "1. Which jobs Turntable will run (the same data as the `preview_workflows` op, which you can call if you have the Turntable MCP).",
    "2. Which `secrets.*` names each of those jobs needs.",
    "3. Which jobs deploy or publish. Those stay off while Turntable runs side by side with GitHub Actions.",
    jobsLine,
    NEVER_PRINT_SECRETS,
  ].join("\n");

  const provider = [
    `I am connecting a secret provider to Turntable for ${where}.`,
    `In my password manager, create a service account scoped to ONE vault, ${vault}, with read-only access.`,
    "Store the service account token in the password manager. Do not print it.",
    "Tell me the vault and item name where the token is stored, nothing else about it.",
    NEVER_PRINT_SECRETS,
  ].join("\n");

  const mapping = [
    `I am mapping secrets for Turntable, ${where}.`,
    !c.preview
      ? "I have not read the workflows for you: call `preview_workflows` for the secret names the jobs need, then create one item per name in the vault I name."
      : needed.length > 0
        ? `In vault ${vault}, create one item per name below, with the field named exactly as the secret:`
        : "The jobs that will run need no secrets, so there is nothing to create.",
    ...needed.map((n) => `- \`${safe(n)}\``),
    "Then give me the reference for each item (for example `op://vault/item/field`), one per line as NAME=reference, so I can paste them into the Turntable mapping form. References only, never values.",
    NEVER_PRINT_SECRETS,
  ].join("\n");

  return {
    needed_names: needed,
    prompts: [
      {
        kind: "project_setup",
        title: "Check what Turntable will run",
        agent_prompt: setup,
        checklist: [
          "Pick the repositories to add and turn CI on.",
          "Review the preview and the jobs that deploy or publish.",
        ],
      },
      {
        kind: "secret_provider",
        title: "Prepare a read-only password-manager service account",
        agent_prompt: provider,
        checklist: [
          "Open Connect provider.",
          "Paste the service account token into the form.",
          "Confirm with your passkey.",
          "Press Test.",
        ],
      },
      {
        kind: "secret_mapping",
        title: "Create the secret items",
        agent_prompt: mapping,
        checklist: [
          "Paste each reference into the mapping form.",
          "Confirm with your passkey.",
          "Press Test on each secret.",
        ],
      },
    ],
  };
}
