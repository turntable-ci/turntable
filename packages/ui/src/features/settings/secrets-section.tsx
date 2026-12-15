// Org settings, Secrets (#660): the vault's secrets with their scope and versions, and the
// write-only form to set, rotate and delete one. Each write asks the person's own passkey to
// confirm exactly that change (the value by its digest); the server enforces it, and refuses an
// agent token for every secret write whatever this page does. A value is never shown or kept:
// the field is cleared as the write starts.
import { useState } from "react";
import { getBackend } from "@/api";
import type { SecretScope, VaultSecret } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, Refusal, TextField } from "@/features/instance/parts";
import { useScope } from "@/features/shell/scope";
import { useWhoami } from "@/lib/directory";
import { formatRelative } from "@/lib/format";
import { meetsRole } from "@/lib/roles";
import { listOf } from "@/lib/release-lane";
import { runSecretWrite, type SecretWrite } from "@/lib/secrets";
import { useAsync } from "@/lib/use-async";
import { signWithPasskey } from "@/lib/webauthn";

type ProjectRef = { id: string; slug: string };

/** The scope a row's write names, or null when its project is not one this page knows. */
export function rowScope(row: VaultSecret, projects: ProjectRef[]): SecretScope | null {
  let project: string | undefined;
  if (row.projectId !== null) {
    project = projects.find((p) => p.id === row.projectId)?.slug;
    if (!project) return null;
  }
  return {
    name: row.name,
    ...(project ? { project } : {}),
    ...(row.environment ? { environment: row.environment } : {}),
    ...(row.refPattern ? { refPattern: row.refPattern } : {}),
  };
}

function scopeText(row: VaultSecret, projects: ProjectRef[]): string {
  const where =
    row.projectId === null
      ? "org-wide"
      : `project ${projects.find((p) => p.id === row.projectId)?.slug ?? row.projectId}`;
  return [
    where,
    row.environment ? `environment ${row.environment}` : null,
    row.refPattern ? `ref ${row.refPattern}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** One secret: its scope and policy, with Rotate (a new value) and Delete (confirmed twice). */
export function SecretRow({
  row,
  projects,
  busy,
  canEdit,
  onRotate,
  onDelete,
}: {
  row: VaultSecret;
  projects: ProjectRef[];
  busy?: boolean | undefined;
  canEdit: boolean;
  onRotate: (scope: SecretScope, value: string, overlapSeconds: number) => void;
  onDelete: (scope: SecretScope) => void;
}) {
  const [rotating, setRotating] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [value, setValue] = useState("");
  const [overlap, setOverlap] = useState("0");
  const scope = rowScope(row, projects);
  const id = `secret-${row.id}`;
  return (
    <li data-secret={row.name} className="px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-[13px] font-medium">{row.name}</span>
        <span className="text-xs text-dim">{scopeText(row, projects)}</span>
        {row.broadScope ? (
          <span data-broad-scope className="text-xs font-medium text-st-failure">
            broad scope
          </span>
        ) : null}
        <span className="ml-auto text-xs text-dim">
          version {row.currentVersion},{" "}
          {row.lastUsedAt === null ? "never used" : `used ${formatRelative(row.lastUsedAt)}`}
        </span>
      </div>
      <p className="mt-1 text-xs text-dim">
        For {row.trustClasses.join(", ") || "no class"}; sent to{" "}
        {row.destinations.length > 0 ? row.destinations.join(", ") : "nowhere yet"}.
      </p>
      {canEdit && scope ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            aria-label={`Rotate ${row.name}`}
            onClick={() => {
              setRotating((r) => !r);
              setConfirming(false);
            }}
          >
            Rotate
          </Button>
          {confirming ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              aria-label={`Confirm delete ${row.name}`}
              onClick={() => {
                setConfirming(false);
                onDelete(scope);
              }}
            >
              Delete every version
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              aria-label={`Delete ${row.name}`}
              onClick={() => {
                setConfirming(true);
                setRotating(false);
              }}
            >
              Delete
            </Button>
          )}
        </div>
      ) : null}
      {canEdit && scope && rotating ? (
        <form
          aria-label={`Rotate ${row.name}`}
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const sent = value;
            // Cleared at once: the value lives in this form only until the call is made.
            setValue("");
            setRotating(false);
            onRotate(scope, sent, Number(overlap) || 0);
          }}
        >
          <Field id={`${id}-value`} label="New value">
            <Input
              id={`${id}-value`}
              type="password"
              className="w-64 font-mono text-[13px]"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field id={`${id}-overlap`} label="Old value works for (seconds)">
            <Input
              id={`${id}-overlap`}
              inputMode="numeric"
              className="w-32"
              value={overlap}
              onChange={(e) => setOverlap(e.target.value)}
            />
          </Field>
          <Button type="submit" size="sm" disabled={busy || value === ""}>
            Rotate
          </Button>
        </form>
      ) : null}
    </li>
  );
}

/** The write-only form for a new secret, or a new value for an existing scope. */
export function SetSecretForm({
  projects,
  busy,
  onSubmit,
}: {
  projects: ProjectRef[];
  busy?: boolean | undefined;
  onSubmit: (w: Extract<SecretWrite, { action: "set_secret" }>) => void;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [project, setProject] = useState("");
  const [environment, setEnvironment] = useState("");
  const [refPattern, setRefPattern] = useState("");
  const [destinations, setDestinations] = useState("");
  return (
    <form
      aria-label="Set a secret"
      className="mt-3 space-y-3 rounded-xl border border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        const sent = value;
        // Cleared at once: the value lives in this form only until the call is made.
        setValue("");
        const dest = listOf(destinations);
        onSubmit({
          action: "set_secret",
          scope: {
            name: name.trim(),
            ...(project ? { project } : {}),
            ...(environment.trim() ? { environment: environment.trim() } : {}),
            ...(refPattern.trim() ? { refPattern: refPattern.trim() } : {}),
          },
          value: sent,
          ...(dest.length > 0 ? { destinations: dest } : {}),
        });
      }}
    >
      <h3 className="text-sm font-semibold">Set a secret</h3>
      <TextField
        id="secret-name"
        label="Name"
        value={name}
        onChange={setName}
        mono
        placeholder="DEPLOY_TOKEN"
        hint="Setting an existing name and scope adds a version and retires the old one at once."
      />
      <Field
        id="secret-value"
        label="Value"
        hint="Write-only: sealed in the vault and never shown again, here or anywhere."
      >
        <Input
          id="secret-value"
          type="password"
          className="font-mono text-[13px]"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <Field id="secret-project" label="Scope">
        <select
          id="secret-project"
          value={project}
          onChange={(e) => setProject(e.target.value)}
          className="h-9 w-full rounded-md border border-line-strong bg-surface px-2 text-sm"
        >
          <option value="">Whole org</option>
          {projects.map((p) => (
            <option key={p.id} value={p.slug}>
              Project {p.slug}
            </option>
          ))}
        </select>
      </Field>
      <TextField
        id="secret-environment"
        label="Environment (optional)"
        value={environment}
        onChange={setEnvironment}
        mono
        placeholder="production"
        hint="A deploy or publish credential needs one."
      />
      <TextField
        id="secret-ref"
        label="Ref pattern (optional)"
        value={refPattern}
        onChange={setRefPattern}
        mono
        placeholder="main"
      />
      <TextField
        id="secret-destinations"
        label="Destination hosts"
        value={destinations}
        onChange={setDestinations}
        mono
        placeholder="api.example.com"
        hint="Comma separated. With none it is stored but sent nowhere."
      />
      <Button type="submit" disabled={busy || name.trim() === "" || value === ""}>
        Set secret
      </Button>
    </form>
  );
}

/** The view. Presentational, so a test can render it. */
export function SecretsView({
  secrets,
  projects,
  canEdit,
  busy,
  error,
  notice,
  onWrite,
}: {
  secrets: VaultSecret[];
  projects: ProjectRef[];
  canEdit: boolean;
  busy?: boolean | undefined;
  error: string | null;
  notice?: string | null | undefined;
  onWrite: (w: SecretWrite) => void;
}) {
  return (
    <section className="mt-8 space-y-3" aria-label="Secrets" data-section="secrets">
      <h2 className="text-base font-semibold">Secrets</h2>
      <p className="text-sm text-dim">
        Values for jobs, delivered by the secrets proxy only to the hosts you name. Setting,
        rotating and deleting a secret needs a passkey tap from an owner or admin, for exactly that
        change. Agent tokens can never change a secret. Values are never shown.
      </p>
      {secrets.length === 0 ? (
        <p className="text-sm text-dim">No secrets yet.</p>
      ) : (
        <ul
          aria-label="Vault secrets"
          className="divide-y divide-line overflow-hidden rounded-xl border border-line"
        >
          {secrets.map((s) => (
            <SecretRow
              key={s.id}
              row={s}
              projects={projects}
              busy={busy}
              canEdit={canEdit}
              onRotate={(scope, value, overlapSeconds) =>
                onWrite({ action: "rotate_secret", scope, value, overlapSeconds })
              }
              onDelete={(scope) => onWrite({ action: "delete_secret", scope })}
            />
          ))}
        </ul>
      )}
      {canEdit ? <SetSecretForm projects={projects} busy={busy} onSubmit={onWrite} /> : null}
      {notice ? (
        <p role="status" className="text-[13px]">
          {notice}
        </p>
      ) : null}
      <Refusal message={error} />
    </section>
  );
}

const done = (w: SecretWrite): string =>
  w.action === "set_secret"
    ? `Stored ${w.scope.name}.`
    : w.action === "rotate_secret"
      ? `Rotated ${w.scope.name}.`
      : `Deleted ${w.scope.name} and every version of it.`;

/** Org settings, Secrets: for an owner or admin, who alone may read the list and write. */
export function SecretsSection() {
  const scope = useScope();
  const who = useWhoami();
  const { api } = getBackend();
  const allowed = who.data ? meetsRole(who.data.role, "admin") : false;
  const list = useAsync(
    () => (allowed ? api.listSecrets() : Promise.resolve(null)),
    [allowed, scope.org?.id],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!allowed || !list.data) return null;
  const projects = (scope.projects ?? []).map((p) => ({ id: p.id, slug: p.slug }));
  return (
    <SecretsView
      secrets={list.data}
      projects={projects}
      canEdit
      busy={busy}
      error={error}
      notice={notice}
      onWrite={(w) => {
        setBusy(true);
        setError(null);
        setNotice(null);
        runSecretWrite(api, signWithPasskey, w)
          .then((r) => {
            setNotice([done(w), ...r.warnings].join(" "));
            list.reload();
          })
          .catch((e: unknown) =>
            setError(e instanceof Error ? e.message : "The change was not accepted."),
          )
          .finally(() => setBusy(false));
      }}
    />
  );
}
