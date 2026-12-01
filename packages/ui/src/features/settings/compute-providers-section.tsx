import { useState } from "react";
import { getBackend } from "@/api";
import type {
  OrgInstanceProvider,
  OrgOwnProvider,
  OrgProviderAction,
  OrgProviderKind,
  OrgProviderPut,
  OrgProviders,
  StepUpProof,
} from "@/api/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, Refusal, TextField } from "@/features/instance/parts";
import { ProviderIcon } from "@/features/instance/providers-page";
import { useScope } from "@/features/shell/scope";
import { proofFrom } from "@/lib/api-tokens";
import { useAsync } from "@/lib/use-async";
import { signWithPasskey } from "@/lib/webauthn";
import { sanitize } from "@/log/parser";

const testText = (r: { ok: boolean; errorClass?: string }): string =>
  r.ok ? "Credentials work." : `Test failed: ${sanitize(r.errorClass ?? "error")}.`;

/** The instance providers offered to the org, each with an opt out. Presentational. */
export function InstanceDefaults({
  rows,
  busy,
  onOptOut,
}: {
  rows: OrgInstanceProvider[];
  busy?: boolean | undefined;
  onOptOut?: ((name: string, disabled: boolean) => void) | undefined;
}) {
  return (
    <section aria-label="Instance defaults" data-section="instance-defaults">
      <h3 className="text-sm font-semibold">Instance defaults</h3>
      {rows.length === 0 ? (
        <p className="mt-1 text-sm text-dim">The instance offers this org no provider.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {rows.map((r) => (
            <li
              key={r.name}
              data-instance-provider={r.name}
              data-opted-out={r.optedOut}
              className="flex items-center gap-3 rounded-xl border border-line p-3"
            >
              <ProviderIcon kind={r.kind} />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{sanitize(r.name)}</p>
                <p className="font-mono text-xs text-dim">
                  {sanitize(r.kind)}, {r.state}
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                className="ml-auto"
                disabled={busy}
                onClick={() => onOptOut?.(r.name, !r.optedOut)}
              >
                {r.optedOut ? "Opt back in" : "Opt out"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** One of the org's own providers. The credential is `set` or `missing`; the Test button checks it. */
export function OwnProviderList({
  rows,
  busy,
  results,
  onTest,
  onStop,
  onRemove,
}: {
  rows: OrgOwnProvider[];
  busy?: boolean | undefined;
  results?: Record<string, string> | undefined;
  onTest?: ((name: string) => void) | undefined;
  onStop?: ((name: string, stopped: boolean) => void) | undefined;
  onRemove?: ((name: string) => void) | undefined;
}) {
  return rows.length === 0 ? null : (
    <ul className="mt-2 space-y-3" aria-label="Your providers">
      {rows.map((r) => {
        const stopped = r.state !== "active";
        return (
          <li key={r.name} data-own-provider={r.name} className="rounded-xl border border-line p-4">
            <div className="flex items-center gap-3">
              <ProviderIcon kind={r.kind} />
              <div className="min-w-0">
                <h4 className="truncate text-sm font-semibold">{sanitize(r.name)}</h4>
                <p className="font-mono text-xs text-dim">{sanitize(r.kind)}</p>
              </div>
              <span data-state={r.state} className="ml-auto text-xs font-medium">
                {r.state}
              </span>
            </div>
            <p className="mt-2 text-sm">
              <span className="text-dim">Credential </span>
              <span data-auth={r.authState}>{r.authState}</span>
              <span className="text-dim">, live sandboxes </span>
              {r.liveSandboxes}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => onTest?.(r.name)}
              >
                Test
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => onStop?.(r.name, !stopped)}
              >
                {stopped ? "Resume" : "Stop"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy || !stopped}
                title={stopped ? undefined : "Stop it first"}
                onClick={() => onRemove?.(r.name)}
              >
                Remove
              </Button>
            </div>
            {results?.[r.name] ? (
              <p role="status" data-test-result className="mt-2 text-[13px]">
                {results[r.name]}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** The op input of a form: the berth auth form's secret field is the write-only credential. */
export function buildOrgPut(f: {
  name: string;
  kind: string;
  authMethod: string;
  credential: string;
  target: string;
}): OrgProviderPut {
  return {
    name: f.name.trim(),
    kind: f.kind,
    ...(f.authMethod ? { authMethod: f.authMethod } : {}),
    config: f.target.trim() ? { target: f.target.trim() } : {},
    ...(f.credential ? { credential: f.credential } : {}),
  };
}

/** "Connect your own": the kind picker with berth logos, then the auth form of the kind. */
export function ConnectForm({
  kinds,
  busy,
  error,
  onSubmit,
}: {
  kinds: OrgProviderKind[];
  busy?: boolean | undefined;
  error: string | null;
  onSubmit: (p: OrgProviderPut) => void;
}) {
  const [kind, setKind] = useState(kinds[0]?.kind ?? "");
  const [name, setName] = useState("");
  const [credential, setCredential] = useState("");
  const [target, setTarget] = useState("");
  const k = kinds.find((x) => x.kind === kind);
  const method = k?.authMethods.find((m) => m.default) ?? k?.authMethods[0];
  const secret = method?.fields.find((f) => f.sensitive);
  return (
    <form
      aria-label="Connect your own provider"
      className="mt-3 space-y-4 rounded-xl border border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(buildOrgPut({ name, kind, authMethod: method?.id ?? "", credential, target }));
        setCredential("");
      }}
    >
      <h3 className="text-sm font-semibold">Connect your own</h3>
      <div role="radiogroup" aria-label="Provider kind" className="flex flex-wrap gap-2">
        {kinds.map((x) => (
          <button
            key={x.kind}
            type="button"
            role="radio"
            aria-checked={x.kind === kind}
            data-kind={x.kind}
            onClick={() => setKind(x.kind)}
            className={`flex items-center gap-2 rounded-lg border p-2 text-sm ${
              x.kind === kind ? "border-line-strong" : "border-line"
            }`}
          >
            <ProviderIcon kind={x.kind} />
            {sanitize(x.name)}
          </button>
        ))}
      </div>
      <TextField
        id="org-provider-name"
        label="Name"
        value={name}
        onChange={setName}
        mono
        hint="Lower case letters, digits and hyphens, at most 20."
      />
      {secret ? (
        <Field
          id="org-provider-credential"
          label={sanitize(method?.label ?? "API key")}
          hint={`${sanitize(secret.description)} Write-only: sealed in your org's own scope, never shown again. Jobs cannot read it.`}
        >
          <Input
            id="org-provider-credential"
            type="password"
            value={credential}
            onChange={(e) => setCredential(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      ) : null}
      <TextField
        id="org-provider-target"
        label="Target region"
        value={target}
        onChange={setTarget}
      />
      <Button type="submit" disabled={busy || name.trim() === "" || credential === ""}>
        Connect
      </Button>
      <Refusal message={error} />
    </form>
  );
}

/** The view. Presentational, so a test can render it. */
export function ComputeProvidersView({
  data,
  busy,
  results,
  error,
  handlers,
}: {
  data: OrgProviders;
  busy?: boolean | undefined;
  results?: Record<string, string> | undefined;
  error: string | null;
  handlers: {
    onOptOut?: ((name: string, disabled: boolean) => void) | undefined;
    onTest?: ((name: string) => void) | undefined;
    onStop?: ((name: string, stopped: boolean) => void) | undefined;
    onRemove?: ((name: string) => void) | undefined;
    onConnect?: ((p: OrgProviderPut) => void) | undefined;
  };
}) {
  return (
    <section
      className="mt-8 space-y-4"
      aria-label="Compute providers"
      data-section="compute-providers"
    >
      <h2 className="text-base font-semibold">Compute providers</h2>
      <p className="text-sm text-dim">
        Where this org&apos;s jobs run. Choose one with the{" "}
        <span className="font-mono">org_provider</span> setting, or per project with{" "}
        <span className="font-mono">project_provider</span>. Your own provider bills your own
        account. Each change needs a passkey tap.
      </p>
      <InstanceDefaults rows={data.instance} busy={busy} onOptOut={handlers.onOptOut} />
      <div>
        <h3 className="text-sm font-semibold">Your providers</h3>
        <OwnProviderList
          rows={data.own}
          busy={busy}
          results={results}
          onTest={handlers.onTest}
          onStop={handlers.onStop}
          onRemove={handlers.onRemove}
        />
        {data.kinds.length > 0 ? (
          <ConnectForm
            kinds={data.kinds}
            busy={busy}
            error={error}
            onSubmit={(p) => handlers.onConnect?.(p)}
          />
        ) : null}
      </div>
      {data.kinds.length === 0 ? <Refusal message={error} /> : null}
    </section>
  );
}

/** Org settings, Compute providers: the instance defaults and the org's own providers. */
export function ComputeProvidersSection() {
  const scope = useScope();
  const { api } = getBackend();
  const org = scope.org?.slug ?? null;
  const list = useAsync(() => (org ? api.listOrgProviders() : Promise.resolve(null)), [org]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});

  async function confirm(a: OrgProviderAction): Promise<StepUpProof> {
    const c = await api.stepUpChallenge(a);
    const key = c.passkeys[0];
    if (!key) throw new Error("No passkey of yours is enrolled to confirm this.");
    const sig = await signWithPasskey({
      challenge: c.challenge,
      rpId: c.rpId,
      passkeyId: key.passkeyId,
    });
    return proofFrom(c, sig);
  }

  async function guarded(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The change was not accepted.");
    } finally {
      setBusy(false);
    }
  }

  if (!list.data) return null;
  return (
    <ComputeProvidersView
      data={list.data}
      busy={busy}
      results={results}
      error={error}
      handlers={{
        onOptOut: (name, disabled) =>
          void guarded(async () => {
            const stepUp = await confirm({
              action: "provider_disable",
              input: { name, disabled },
            });
            await api.disableOrgProvider({ name, disabled, stepUp });
            list.reload();
          }),
        onStop: (name, stopped) =>
          void guarded(async () => {
            const stepUp = await confirm({
              action: "provider_disable",
              input: { name, disabled: stopped },
            });
            await api.disableOrgProvider({ name, disabled: stopped, stepUp });
            list.reload();
          }),
        onTest: (name) =>
          void guarded(async () => {
            const stepUp = await confirm({ action: "provider_test", input: { name } });
            const r = await api.testOrgProvider({ name, stepUp });
            setResults((x) => ({ ...x, [name]: testText(r) }));
          }),
        onRemove: (name) =>
          void guarded(async () => {
            const stepUp = await confirm({ action: "provider_remove", input: { name } });
            await api.removeOrgProvider({ name, stepUp });
            list.reload();
          }),
        onConnect: (put) =>
          void guarded(async () => {
            // The input the passkey confirms is exactly what the op is then called with.
            const input: Record<string, unknown> = {
              name: put.name,
              kind: put.kind,
              ...(put.authMethod ? { auth_method: put.authMethod } : {}),
              config: put.config,
              ...(put.credential ? { credential: put.credential } : {}),
            };
            const stepUp = await confirm({ action: "provider_put", input });
            await api.putOrgProvider({ put, stepUp });
            list.reload();
          }),
      }}
    />
  );
}
