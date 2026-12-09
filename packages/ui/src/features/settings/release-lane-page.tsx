// An org's "Release lane" settings (#541, #1044): visible only to the org's owners, scoped to that org
// (the target org is implied, the project is a picker). Every write
// runs the passkey step-up first (src/lib/release-lane.ts). The secret form is write-only: its
// value is held in this component only until the call is made, then cleared, never shown again.
import { Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { getBackend } from "@/api";
import type { LaneAction, LaneConfig, LaneCosignKey, LaneKey, LaneSecretStatus } from "@/api/types";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useOrgs, useProjects, useWhoami } from "@/lib/directory";
import {
  canConfigureLane,
  cosignKeyInput,
  fingerprintOf,
  runLaneWrite,
  signingInput,
  targetInput,
} from "@/lib/release-lane";
import { signWithPasskey } from "@/lib/webauthn";

export const field = "flex flex-col gap-1 text-xs text-dim";

export function Section({
  title,
  children,
  hint,
}: {
  title: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <section className="mt-6 rounded-lg border border-line p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {hint ? <p className="mt-0.5 text-xs text-dim">{hint}</p> : null}
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </section>
  );
}

export function Text({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className={field}>
      {label}
      <Input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
    </label>
  );
}

export function Outcome({ error, notice }: { error: string | null; notice: string | null }) {
  if (error)
    return (
      <p role="alert" className="text-xs text-st-failure">
        {error}
      </p>
    );
  return notice ? <p className="text-xs text-st-success">{notice}</p> : null;
}

/** Runs a write behind the step-up and reports its outcome as text. */
function useLaneWrite() {
  const { api } = getBackend();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = async (
    action: LaneAction,
    input: Record<string, unknown>,
    done: (out: Record<string, unknown>) => string,
  ): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const out = await runLaneWrite(api, signWithPasskey, action, input);
      setNotice(done(out));
      return out;
    } catch (e) {
      setError(e instanceof Error ? e.message : "The change was refused.");
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, notice, run };
}

const CONFIRM = "Confirm with passkey and apply";

/** The org the page is scoped to (implied) and the project picked above; sections take both. */
type Scope = { org: string; project: string };

/** The project picker: the org's own projects, never free text. */
export function ProjectPicker({
  projects,
  value,
  onChange,
}: {
  projects: { slug: string; name: string }[];
  value: string;
  onChange: (slug: string) => void;
}) {
  return (
    <label className={field}>
      Project
      <select
        className="h-9 rounded-md border border-line-strong bg-surface px-2 text-sm text-foreground"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {projects.length === 0 ? <option value="">No projects</option> : null}
        {projects.map((p) => (
          <option key={p.slug} value={p.slug}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function PinRepo({ org, project }: Scope) {
  const w = useLaneWrite();
  const [repo, setRepo] = useState("");
  return (
    <Section
      title="Pinned repository"
      hint="The one repository a project releases from (owner/name)."
    >
      <Text label="Repository" value={repo} onChange={setRepo} placeholder="owner/name" />
      <div>
        <Button
          size="sm"
          disabled={w.busy || !org || !project || !repo}
          onClick={() =>
            void w.run(
              "release_pin_repo",
              { target_org: org.trim(), target_project: project.trim(), repo: repo.trim() },
              (o) => `Pinned ${String(o.repo)} (lane config version ${String(o.config_version)}).`,
            )
          }
        >
          {CONFIRM}
        </Button>
      </div>
      <Outcome error={w.error} notice={w.notice} />
    </Section>
  );
}

export function KeyView({ k }: { k: LaneKey }) {
  return (
    <dl className="grid gap-1 text-xs">
      <dt className="text-dim">Key id</dt>
      <dd className="break-all font-mono">{k.keyid}</dd>
      <dt className="text-dim">Fingerprint</dt>
      <dd className="break-all font-mono">{fingerprintOf(k.keyid)}</dd>
      <dt className="text-dim">Created</dt>
      <dd>{k.createdAt}</dd>
      <dt className="text-dim">Public key</dt>
      <dd>
        <pre className="overflow-x-auto rounded-md bg-subtle p-2 font-mono">{k.publicKeyPem}</pre>
      </dd>
    </dl>
  );
}

function SigningKey({ org }: Pick<Scope, "org">) {
  const { api } = getBackend();
  const w = useLaneWrite();
  const [name, setName] = useState("release");
  const [key, setKey] = useState<LaneKey | null>(null);
  const [showError, setShowError] = useState<string | null>(null);
  return (
    <Section
      title="Signing key"
      hint="Created inside the lane. Only the public half is shown here. Record the fingerprint somewhere the server cannot edit."
    >
      <Text label="Key name" value={name} onChange={setName} />
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={w.busy || !org || !name}
          onClick={() =>
            void w
              .run(
                "release_init_key",
                { target_org: org.trim(), name: name.trim() },
                () => "Key created. Compare the fingerprint below with the one you record.",
              )
              .then((o) =>
                o
                  ? setKey({
                      keyid: String(o.keyid),
                      publicKeyPem: String(o.public_key_pem),
                      createdAt: String(o.created_at),
                    })
                  : undefined,
              )
          }
        >
          {CONFIRM}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={!org || !name}
          onClick={() => {
            setShowError(null);
            api.laneKey({ targetOrg: org.trim(), name: name.trim() }).then(setKey, (e: unknown) => {
              setKey(null);
              setShowError(e instanceof Error ? e.message : "Could not read the key.");
            });
          }}
        >
          Show existing key
        </Button>
      </div>
      <Outcome error={w.error ?? showError} notice={w.notice} />
      {key ? <KeyView k={key} /> : null}
    </Section>
  );
}

export const KINDS = ["npm", "github-release", "oci-image"] as const;
export const KIND_FIELDS: Record<(typeof KINDS)[number], [string, string][]> = {
  npm: [
    ["package", "Package name"],
    ["artifact", "Artifact holding the tarball (its single .tgz is published)"],
    ["secret", "Lane secret name"],
    ["tag", "dist-tag (default latest)"],
    ["access", "Access (public or restricted)"],
  ],
  "github-release": [
    ["asset_artifacts", "Artifacts whose every file is attached (comma separated)"],
    ["assets", "Individual files to attach (comma separated)"],
    ["provenance_asset", "Provenance asset (or none)"],
  ],
  "oci-image": [
    ["registry", "Registry host"],
    ["repository", "Repository (owner/name)"],
    ["manifest", "Manifest artifact"],
    ["tags", "Tags (comma separated)"],
    ["username", "Registry user"],
    ["secret", "Lane secret name"],
    ["realm_host", "Token host (if not the registry's)"],
  ],
};

function PublishTargets({ org, project }: Scope) {
  const { api } = getBackend();
  const w = useLaneWrite();
  const [cfg, setCfg] = useState<LaneConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [kind, setKind] = useState<(typeof KINDS)[number]>("npm");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [accept, setAccept] = useState(false);
  const load = () => {
    setLoadError(null);
    api
      .laneConfig({ targetOrg: org.trim(), targetProject: project.trim() })
      .then(setCfg, (e: unknown) => {
        setCfg(null);
        setLoadError(e instanceof Error ? e.message : "Could not read the lane's config.");
      });
  };
  return (
    <Section
      title="Publish targets"
      hint="Where a release is published. A target names a lane secret by name, never a value."
    >
      <div>
        <Button size="sm" variant="secondary" disabled={!org || !project} onClick={load}>
          Load targets
        </Button>
      </div>
      <Outcome error={loadError} notice={null} />
      {cfg ? (
        <ul className="text-xs">
          <li>
            Pinned repository: <span className="font-mono">{cfg.pinnedRepo ?? "none"}</span> (config
            version {cfg.configVersion})
          </li>
          {cfg.targets.map((t) => (
            <li key={t.key} className="mt-1 flex items-center gap-2">
              <span className="font-mono">{t.key}</span> {t.kind} ({t.mode}),{" "}
              {t.hasCredential ? "credential set" : "no credential"}
              <Button
                size="xs"
                variant="destructive"
                disabled={w.busy}
                onClick={() =>
                  void w
                    .run(
                      "release_publish_target_delete",
                      { target_org: org.trim(), target_project: project.trim(), key: t.key },
                      () => `Removed ${t.key}.`,
                    )
                    .then(() => load())
                }
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Text label="Target key" value={key} onChange={setKey} placeholder="npm" />
        <label className={field}>
          Kind
          <select
            className="h-9 rounded-md border border-line-strong bg-surface px-2 text-sm text-foreground"
            value={kind}
            onChange={(e) => setKind(e.target.value as (typeof KINDS)[number])}
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        {KIND_FIELDS[kind].map(([k, label]) => (
          <Text
            key={k}
            label={label}
            value={fields[k] ?? ""}
            onChange={(v) => setFields((f) => ({ ...f, [k]: v }))}
          />
        ))}
      </div>
      {kind === "npm" ? (
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} />I
          accept that publishing uses a long-lived registry token
        </label>
      ) : null}
      <div>
        <Button
          size="sm"
          disabled={w.busy || !org || !project || !key}
          onClick={() =>
            void w
              .run(
                "release_publish_target_set",
                targetInput({
                  targetOrg: org,
                  targetProject: project,
                  key,
                  kind,
                  fields,
                  acceptLongLived: accept,
                }),
                (o) => `Saved ${String(o.key)} (lane config version ${String(o.config_version)}).`,
              )
              .then((o) => (o ? load() : undefined))
          }
        >
          {CONFIRM}
        </Button>
      </div>
      <Outcome error={w.error} notice={w.notice} />
    </Section>
  );
}

function CosignKeys({ org, project }: Scope) {
  const { api } = getBackend();
  const w = useLaneWrite();
  const [keys, setKeys] = useState<LaneCosignKey[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [pem, setPem] = useState("");
  const [signs, setSigns] = useState("manifest.json");
  const [outputName, setOutputName] = useState("manifest.json.sig");
  const [manifest, setManifest] = useState(true);
  const load = () => {
    setLoadError(null);
    api.laneCosignKeys({ targetOrg: org.trim(), targetProject: project.trim() }).then(
      (r) => setKeys(r.keys),
      (e: unknown) => {
        setKeys(null);
        setLoadError(e instanceof Error ? e.message : "Could not read the co-signing keys.");
      },
    );
  };
  return (
    <Section
      title="Co-signing keys"
      hint="The public key your clients pin. A release is signed and published only with a valid co-signature by it, made off the instance. Public keys only; any change needs the release approved again."
    >
      <div>
        <Button size="sm" variant="secondary" disabled={!org || !project} onClick={load}>
          Load keys
        </Button>
      </div>
      <Outcome error={loadError} notice={null} />
      {keys ? (
        <ul className="text-xs">
          {keys.length === 0 ? <li>No co-signing key is set.</li> : null}
          {keys.map((k) => (
            <li key={k.name} className="mt-1 flex items-center gap-2">
              <span className="font-mono">{k.name}</span> key id{" "}
              <span className="font-mono">{k.keyId}</span>, signs {k.signs} as {k.outputName}
              {k.manifest ? ", and every binary it lists" : ""}
              <Button
                size="xs"
                variant="destructive"
                disabled={w.busy}
                onClick={() =>
                  void w
                    .run(
                      "release_cosign_key_remove",
                      { target_org: org.trim(), target_project: project.trim(), name: k.name },
                      () => `Removed ${k.name}.`,
                    )
                    .then(() => load())
                }
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Text label="Key name" value={name} onChange={setName} placeholder="pinned" />
        <Text label="File it signs" value={signs} onChange={setSigns} />
        <Text label="Signature asset name" value={outputName} onChange={setOutputName} />
      </div>
      <label className={field}>
        Public key (PEM, ECDSA P-256)
        <textarea
          className="min-h-24 rounded-md border border-line-strong bg-surface p-2 font-mono text-xs text-foreground"
          value={pem}
          onChange={(e) => setPem(e.target.value)}
          spellCheck={false}
        />
      </label>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={manifest} onChange={(e) => setManifest(e.target.checked)} />
        The signed file is a manifest of binaries (each binary is co-signed too)
      </label>
      <div>
        <Button
          size="sm"
          disabled={w.busy || !org || !project || !name || !pem || !signs || !outputName}
          onClick={() =>
            void w
              .run(
                "release_cosign_key_set",
                cosignKeyInput({
                  targetOrg: org,
                  targetProject: project,
                  name,
                  publicKeyPem: pem,
                  signs,
                  outputName,
                  manifestBinaries: manifest,
                }),
                (o) =>
                  `Saved ${String(o.name)}, key id ${String(o.key_id)} (lane config version ${String(o.config_version)}).`,
              )
              .then((o) => (o ? load() : undefined))
          }
        >
          {CONFIRM}
        </Button>
      </div>
      <Outcome error={w.error} notice={w.notice} />
    </Section>
  );
}

function ProjectSigning({ org, project }: Scope) {
  const w = useLaneWrite();
  const [signingKey, setSigningKey] = useState("builtin:release");
  const [environment, setEnvironment] = useState("");
  const [refs, setRefs] = useState("");
  return (
    <Section
      title="Project signing policy"
      hint="The project's release signing key, approval environment and release refs."
    >
      <Text
        label="Signing key"
        value={signingKey}
        onChange={setSigningKey}
        placeholder="builtin:release"
      />
      <Text
        label="Approval environment (default release)"
        value={environment}
        onChange={setEnvironment}
      />
      <Text
        label="Release refs (comma separated, default refs/tags/v*)"
        value={refs}
        onChange={setRefs}
      />
      <div>
        <Button
          size="sm"
          disabled={w.busy || !org || !project || !signingKey}
          onClick={() =>
            void w.run(
              "release_set_project_signing",
              signingInput({
                targetOrg: org,
                targetProject: project,
                signingKey,
                environment,
                refs,
              }),
              (o) =>
                `Saved ${String(o.signing_key)} (lane config version ${String(o.config_version)}).`,
            )
          }
        >
          {CONFIRM}
        </Button>
      </div>
      <Outcome error={w.error} notice={w.notice} />
    </Section>
  );
}

/** The write-only secret form: the value is never echoed, and the status shows no value. */
export function SecretFormView(p: {
  org: string;
  project: string;
  name: string;
  value: string;
  status: LaneSecretStatus | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onName: (v: string) => void;
  onValue: (v: string) => void;
  onStatus: () => void;
  onSubmit: () => void;
}) {
  return (
    <Section
      title="Publish credential"
      hint="Write-only: the value is sealed in the lane and is never shown or returned again."
    >
      <Text label="Secret name" value={p.name} onChange={p.onName} placeholder="NPM_TOKEN" />
      <label className={field}>
        Value
        <Input
          type="password"
          name="lane-secret-value"
          autoComplete="new-password"
          spellCheck={false}
          value={p.value}
          onChange={(e) => p.onValue(e.target.value)}
        />
      </label>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={p.busy || !p.org || !p.project || !p.name || !p.value}
          onClick={p.onSubmit}
        >
          {CONFIRM}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={!p.org || !p.project || !p.name}
          onClick={p.onStatus}
        >
          Check status
        </Button>
      </div>
      {p.status ? (
        <p className="text-xs" data-testid="secret-status">
          {p.status.set
            ? `Set at ${p.status.setAt ?? "an unknown time"} by ${p.status.setBy ?? "unknown"}.`
            : "Not set."}
        </p>
      ) : null}
      <Outcome error={p.error} notice={p.notice} />
    </Section>
  );
}

function Secret({ org, project }: Scope) {
  const { api } = getBackend();
  const w = useLaneWrite();
  const [name, setName] = useState("NPM_TOKEN");
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<LaneSecretStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const refresh = () => {
    setStatusError(null);
    api
      .laneSecretStatus({ targetOrg: org.trim(), targetProject: project.trim(), name: name.trim() })
      .then(setStatus, (e: unknown) => {
        setStatus(null);
        setStatusError(e instanceof Error ? e.message : "Could not read the status.");
      });
  };
  return (
    <SecretFormView
      org={org}
      project={project}
      name={name}
      value={value}
      status={status}
      busy={w.busy}
      error={w.error ?? statusError}
      notice={w.notice}
      onName={setName}
      onValue={setValue}
      onStatus={refresh}
      onSubmit={() => {
        const sent = value;
        // Cleared at once: the value lives in this component only until the call is made.
        setValue("");
        void w
          .run(
            "release_secret_set",
            {
              target_org: org.trim(),
              target_project: project.trim(),
              name: name.trim(),
              value: sent,
            },
            (o) => `Stored ${String(o.name)} (lane config version ${String(o.config_version)}).`,
          )
          .then((o) => (o ? refresh() : undefined));
      }}
    />
  );
}

export function ReleaseLanePage() {
  const who = useWhoami();
  const orgs = useOrgs();
  const org = orgs.data?.find((o) => o.slug === who.data?.org);
  const projects = useProjects(org?.id ?? null);
  const [picked, setPicked] = useState("");
  if (!who.data) return <Skeleton className="mx-auto mt-8 h-40 w-full max-w-3xl" />;
  if (!canConfigureLane(who.data))
    return (
      <EmptyState title="Not available">
        The release lane is configured by the owners of this org.
      </EmptyState>
    );
  const list = projects.data ?? [];
  const project = list.some((p) => p.slug === picked) ? picked : (list[0]?.slug ?? "");
  const scope: Scope = { org: who.data.org, project };
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-16 pt-6 sm:px-5">
      <h1 className="text-xl font-semibold tracking-tight">Release lane</h1>
      <p className="mt-0.5 text-sm text-dim">
        Release signing and publishing for {who.data.org}. Each change asks you to confirm with a
        passkey enrolled as an approver in {who.data.org}, for exactly that change. A confirmation
        works once and lasts five minutes.
      </p>
      <div className="mt-4 max-w-xs">
        <ProjectPicker projects={list} value={project} onChange={setPicked} />
      </div>
      <div className="mt-4 rounded-lg border border-line p-4">
        <h2 className="text-sm font-semibold">First release of a project?</h2>
        <p className="mt-0.5 text-xs text-dim">
          The setup wizard does every step below in order and asks for ONE passkey confirmation for
          the whole reviewed batch.
        </p>
        <Link
          to="/$org/-/release-lane/setup"
          params={{ org: who.data.org }}
          className="mt-2 inline-block text-sm underline"
        >
          Open the release setup wizard
        </Link>
      </div>
      <PinRepo {...scope} />
      <SigningKey org={scope.org} />
      <PublishTargets {...scope} />
      <CosignKeys {...scope} />
      <ProjectSigning {...scope} />
      <Secret {...scope} />
    </div>
  );
}
