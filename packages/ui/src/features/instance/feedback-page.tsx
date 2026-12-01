import { useState } from "react";
import { type FeedbackEntry, type FeedbackStatus, getInstanceApi } from "@/api/instance";
import { Button } from "@/components/ui/button";
import { useAsync } from "@/lib/use-async";
import { sanitize } from "@/log/parser";
import { Page, PageHeader, Refusal } from "./parts";
import { useAction } from "./use-action";

/** Multi-line untrusted text: `sanitize` keeps only what follows a carriage return, so each line is cleaned alone. */
export const noteText = (text: string): string =>
  text
    .split(/\r\n?|\n/)
    .map(sanitize)
    .join("\n");

const FILTERS: { value: FeedbackStatus | "all"; label: string }[] = [
  { value: "new", label: "New" },
  { value: "triaged", label: "Triaged" },
  { value: "dismissed", label: "Dismissed" },
  { value: "all", label: "All" },
];

function Entry({ e, reload }: { e: FeedbackEntry; reload: () => void }) {
  const api = getInstanceApi();
  const set = useAction((status: FeedbackStatus) => api.triageFeedback({ id: e.id, status }));
  return (
    <li data-feedback={e.id} className="rounded-xl border border-line p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dim">
        <span className="font-mono text-foreground">{sanitize(e.kind)}</span>
        <span>{sanitize(e.org)}</span>
        <span className="font-mono">{sanitize(e.principal)}</span>
        {e.createdAt ? <time>{new Date(e.createdAt).toLocaleString()}</time> : null}
        <span className="ml-auto font-medium">{e.status}</span>
      </div>
      {/* Untrusted text from a token holder: shown as plain text, never as markup. */}
      <p className="mt-2 whitespace-pre-wrap break-words text-sm">{noteText(e.text)}</p>
      {e.runId ? (
        <p className="mt-1 font-mono text-xs text-dim">
          run {sanitize(e.runId)}
          {e.jobId ? ` job ${sanitize(e.jobId)}` : ""}
        </p>
      ) : null}
      <div className="mt-3 flex gap-2">
        {(["triaged", "dismissed", "new"] as const)
          .filter((s) => s !== e.status)
          .map((s) => (
            <Button
              key={s}
              size="sm"
              variant="ghost"
              disabled={set.busy}
              onClick={() => void set.run(s).then((r) => r && reload())}
            >
              Mark {s}
            </Button>
          ))}
      </div>
      <Refusal message={set.error} />
    </li>
  );
}

/** Feedback notes agents and people sent with `feedback_send`: `feedback_list` and `feedback_triage`. */
export function InstanceFeedbackPage() {
  const [filter, setFilter] = useState<FeedbackStatus | "all">("new");
  const list = useAsync(
    () => getInstanceApi().listFeedback(filter === "all" ? {} : { status: filter }),
    [filter],
  );
  return (
    <Page>
      <PageHeader title="Feedback">
        Notes about Turntable from the tokens of every org. The text is untrusted input and is shown
        as plain text.
      </PageHeader>
      <div className="mt-4 flex gap-1" role="group" aria-label="Status filter">
        {FILTERS.map((f) => (
          <Button
            key={f.value}
            size="sm"
            variant="ghost"
            aria-pressed={filter === f.value}
            onClick={() => setFilter(f.value)}
          >
            {f.label}
          </Button>
        ))}
      </div>
      <Refusal message={list.error} />
      {list.data && list.data.length === 0 ? (
        <p className="mt-6 text-sm text-dim">No feedback here.</p>
      ) : null}
      {list.data ? (
        <ul className="mt-4 space-y-3" aria-label="Feedback">
          {list.data.map((e) => (
            <Entry key={e.id} e={e} reload={list.reload} />
          ))}
        </ul>
      ) : null}
    </Page>
  );
}
