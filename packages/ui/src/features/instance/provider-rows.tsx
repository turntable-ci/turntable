import { useState } from "react";
import { getInstanceApi, type ProviderPut, type ProviderRow } from "@/api/instance";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { sanitize } from "@/log/parser";
import { ProviderIcon } from "./providers-page";
import { Field, Refusal, TextField } from "./parts";
import { useAction } from "./use-action";

/** The kinds this build has an adapter for. No code is loaded at runtime. */
export const ROW_KINDS = ["daytona", "docker"] as const;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** One provider row: state, credential as set or missing, and its actions. Presentational. */
export function ProviderRowItem({
  row,
  busy,
  testResult,
  onEdit,
  onTest,
  onDrain,
  onRemove,
}: {
  row: ProviderRow;
  busy?: boolean;
  testResult?: string | undefined;
  onEdit?: (row: ProviderRow) => void;
  onTest?: (name: string) => void;
  onDrain?: (name: string, resume: boolean) => void;
  onRemove?: (name: string) => void;
}) {
  const draining = row.state === "draining";
  return (
    <li
      className="rounded-xl border border-line p-4"
      data-provider-row={row.name}
      data-locked={row.locked}
      aria-label={`Provider row ${sanitize(row.name)}`}
    >
      <div className="flex items-center gap-3">
        <ProviderIcon kind={row.kind} />
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold">{sanitize(row.name)}</h3>
          <p className="font-mono text-xs text-dim">{sanitize(row.kind)}</p>
        </div>
        <span data-state={row.state} className="ml-auto text-xs font-medium">
          {row.state}
        </span>
      </div>
      <dl className="mt-3 text-sm">
        <div className="flex gap-3 py-1">
          <dt className="w-32 text-dim">Credential</dt>
          <dd
            data-auth={row.authState}
            className={row.authState === "missing" ? "font-medium text-st-failure" : ""}
          >
            {row.authState === "not_needed" ? "none needed" : row.authState}
          </dd>
        </div>
        <div className="flex gap-3 py-1">
          <dt className="w-32 text-dim">Live sandboxes</dt>
          <dd>{row.liveSandboxes}</dd>
        </div>
      </dl>
      {row.locked ? (
        <p role="note" data-locked-note className="mt-2 text-xs text-dim">
          Defined by the environment or turntable.toml: change it there. It can be tested here.
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onTest?.(row.name)}
        >
          Test
        </Button>
        {row.locked ? null : (
          <>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => onEdit?.(row)}>
              Edit
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => onDrain?.(row.name, draining)}
            >
              {draining ? "Resume" : "Drain"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={busy || !draining}
              title={draining ? undefined : "Drain it first"}
              onClick={() => onRemove?.(row.name)}
            >
              Remove
            </Button>
          </>
        )}
      </div>
      {testResult ? (
        <p role="status" data-test-result className="mt-2 text-[13px]">
          {testResult}
        </p>
      ) : null}
    </li>
  );
}

export function ProviderRowList({
  rows,
  ...handlers
}: {
  rows: ProviderRow[];
  busy?: boolean;
  testResults?: Record<string, string>;
  onEdit?: (row: ProviderRow) => void;
  onTest?: (name: string) => void;
  onDrain?: (name: string, resume: boolean) => void;
  onRemove?: (name: string) => void;
}) {
  const { testResults, ...rest } = handlers;
  return rows.length === 0 ? null : (
    <ul className="mt-3 space-y-3" aria-label="Provider rows">
      {rows.map((r) => (
        <ProviderRowItem key={r.name} row={r} testResult={testResults?.[r.name]} {...rest} />
      ))}
    </ul>
  );
}

/**
 * The put an edit form sends. It starts from the row's own config and limits: a field the form
 * does not show (ttlSeconds, quotaMode, a CPU limit set through the API) survives a save.
 */
export function buildProviderPut(
  initial: ProviderRow | undefined,
  f: {
    name: string;
    kind: string;
    credential: string;
    target: string;
    baseUrl: string;
    snapshot: string;
    maxLive: string;
  },
): ProviderPut {
  const config: Record<string, unknown> = { ...initial?.config };
  const limits: { maxLive?: number; cpuLimit?: number } = { ...initial?.limits };
  if (f.kind === "daytona") {
    for (const [k, v] of [
      ["target", f.target],
      ["baseUrl", f.baseUrl],
      ["snapshot", f.snapshot],
    ] as const) {
      if (v.trim()) config[k] = v.trim();
      else delete config[k];
    }
    if (/^\d+$/.test(f.maxLive.trim())) limits.maxLive = Number(f.maxLive);
    else delete limits.maxLive;
  }
  return {
    name: f.name.trim(),
    kind: f.kind,
    config,
    ...(f.credential ? { credential: f.credential } : {}),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
  };
}

/** Add or edit a row. The credential field is write-only: it never shows what is stored. */
export function ProviderForm({
  initial,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  initial?: ProviderRow | undefined;
  busy?: boolean;
  error: string | null;
  onSubmit: (p: ProviderPut) => void;
  onCancel?: () => void;
}) {
  const editing = initial !== undefined;
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState(initial?.kind ?? "daytona");
  const [credential, setCredential] = useState("");
  const [target, setTarget] = useState(str(initial?.config.target));
  const [baseUrl, setBaseUrl] = useState(str(initial?.config.baseUrl));
  const [snapshot, setSnapshot] = useState(str(initial?.config.snapshot));
  const [maxLive, setMaxLive] = useState(
    initial?.limits.maxLive !== undefined ? String(initial.limits.maxLive) : "",
  );
  const daytona = kind === "daytona";
  return (
    <form
      aria-label={editing ? "Edit provider" : "Add provider"}
      className="mt-4 space-y-4 rounded-xl border border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(
          buildProviderPut(initial, { name, kind, credential, target, baseUrl, snapshot, maxLive }),
        );
        setCredential("");
      }}
    >
      <h3 className="text-sm font-semibold">
        {editing ? `Edit ${sanitize(initial.name)}` : "Add a provider"}
      </h3>
      <TextField
        id="provider-name"
        label="Name"
        value={name}
        onChange={setName}
        mono
        hint="Lower case letters, digits and hyphens, at most 20. It becomes the fleet label."
      />
      <Field id="provider-kind" label="Kind">
        <select
          id="provider-kind"
          value={kind}
          disabled={editing}
          onChange={(e) => setKind(e.target.value)}
          className="h-9 rounded-md border border-line bg-transparent px-2 text-sm"
        >
          {ROW_KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
      </Field>
      {daytona ? (
        <>
          <Field
            id="provider-credential"
            label="API key"
            hint={
              editing
                ? "Write-only. Leave blank to keep the stored key; it is never shown."
                : "Write-only: sealed in the vault, never shown again."
            }
          >
            <Input
              id="provider-credential"
              type="password"
              value={credential}
              onChange={(e) => setCredential(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder={editing && initial.authState === "set" ? "set" : ""}
            />
          </Field>
          <TextField
            id="provider-target"
            label="Target region"
            value={target}
            onChange={setTarget}
          />
          <TextField
            id="provider-baseurl"
            label="API URL"
            value={baseUrl}
            onChange={setBaseUrl}
            hint="An https URL. Blank is the vendor's default."
            mono
          />
          <TextField
            id="provider-snapshot"
            label="Snapshot"
            value={snapshot}
            onChange={setSnapshot}
            mono
          />
          <TextField
            id="provider-maxlive"
            label="Most live sandboxes"
            value={maxLive}
            onChange={setMaxLive}
          />
        </>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || name.trim() === ""}>
          {editing ? "Save" : "Add provider"}
        </Button>
        {onCancel ? (
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
      <Refusal message={error} />
    </form>
  );
}

const testText = (r: { ok: boolean; errorClass?: string }): string =>
  r.ok ? "Credentials work." : `Test failed: ${r.errorClass ?? "error"}.`;

/** The runtime provider rows: add, edit, test, drain and remove. */
export function ProviderRowsSection({ rows, reload }: { rows: ProviderRow[]; reload: () => void }) {
  const api = getInstanceApi();
  const [editing, setEditing] = useState<ProviderRow | "new" | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const put = useAction((p: ProviderPut) => api.putProvider(p));
  const act = useAction(async (fn: () => Promise<unknown>) => fn());
  const busy = put.busy || act.busy;
  return (
    <section className="mt-8" aria-label="Provider rows" data-section="provider-rows">
      <div className="flex items-center">
        <h2 className="text-sm font-semibold">Providers you manage</h2>
        <Button
          type="button"
          className="ml-auto"
          variant="secondary"
          onClick={() => setEditing("new")}
          disabled={busy}
        >
          Add provider
        </Button>
      </div>
      <p className="mt-1 text-sm text-dim">
        Changes apply with no restart. Credentials are sealed and never shown. Choose the provider
        new jobs use with the <span className="font-mono">default_provider</span> setting.
      </p>
      <ProviderRowList
        rows={rows}
        busy={busy}
        testResults={results}
        onEdit={(r) => setEditing(r)}
        onTest={(name) => {
          void act
            .run(async () => {
              const r = await api.testProvider(name);
              setResults((x) => ({ ...x, [name]: testText(r) }));
            })
            .then(() => undefined);
        }}
        onDrain={(name, resume) => {
          void act
            .run(() => api.drainProvider({ name, resume }))
            .then((r) => r !== null && reload());
        }}
        onRemove={(name) => {
          void act.run(() => api.removeProvider(name)).then((r) => r !== null && reload());
        }}
      />
      <Refusal message={act.error} />
      {editing !== null ? (
        <ProviderForm
          key={editing === "new" ? "new" : editing.name}
          initial={editing === "new" ? undefined : editing}
          busy={busy}
          error={put.error}
          onCancel={() => setEditing(null)}
          onSubmit={(p) => {
            void put.run(p).then((r) => {
              if (r) {
                setEditing(null);
                reload();
              }
            });
          }}
        />
      ) : null}
    </section>
  );
}
