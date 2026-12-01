// The agent prompt and the human checklist for a setup page (#658). The text comes from the
// `get_setup_prompts` op, so the web UI and MCP users see the same words. Names only: the server
// never has a value to put in it. Workflow-derived names are untrusted, so they render as text.
import type {
  OnboardingApi,
  SetupPrompt,
  SetupPromptKind,
  SetupPrompts as SetupPromptsResult,
} from "@/api/onboarding";
import { ErrorState } from "@/components/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useAsync } from "@/lib/use-async";
import { getOnboardingApi } from "./api";
import { CopyButton } from "./finish-view";

export function SetupPromptCard({ prompt }: { prompt: SetupPrompt }) {
  return (
    <section
      data-testid={`setup-prompt-${prompt.kind}`}
      className="space-y-2 rounded-lg border border-line p-3"
    >
      <h3 className="text-[13px] font-semibold">{prompt.title}</h3>
      <p className="text-xs text-faint">Paste this into your coding agent.</p>
      <pre className="whitespace-pre-wrap break-words rounded bg-subtle p-2 font-mono text-xs">
        {prompt.agent_prompt}
      </pre>
      <CopyButton text={prompt.agent_prompt} label="Copy prompt" />
      <p className="pt-1 text-xs text-faint">What you do yourself:</p>
      <ol className="list-decimal space-y-0.5 pl-5 text-[13px]">
        {prompt.checklist.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
    </section>
  );
}

export function SetupPromptsView({
  prompts,
  kinds,
}: {
  prompts: SetupPrompt[];
  kinds: SetupPromptKind[];
}) {
  return (
    <div className="space-y-3">
      {prompts
        .filter((p) => kinds.includes(p.kind))
        .map((p) => (
          <SetupPromptCard key={p.kind} prompt={p} />
        ))}
    </div>
  );
}

/**
 * The one request both pages make. Only the mapping prompt needs the secret names from a workflow
 * read, so a page without it asks the server to skip that read (the page already shows a preview).
 */
export function loadSetupPrompts(
  api: Pick<OnboardingApi, "setupPrompts">,
  args: { org: string; project: string; kinds: SetupPromptKind[] },
): Promise<SetupPromptsResult> {
  return api.setupPrompts({
    org: args.org,
    project: args.project,
    ...(args.kinds.includes("secret_mapping") ? {} : { preview: false }),
  });
}

export function SetupPrompts({
  org,
  project,
  kinds,
}: {
  org: string;
  project: string;
  kinds: SetupPromptKind[];
}) {
  const api = getOnboardingApi();
  const q = useAsync(
    () => loadSetupPrompts(api, { org, project, kinds }),
    [api, org, project, kinds.join(",")],
  );
  if (q.error) return <ErrorState message={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton className="h-16 w-full" />;
  return <SetupPromptsView prompts={q.data.prompts} kinds={kinds} />;
}
