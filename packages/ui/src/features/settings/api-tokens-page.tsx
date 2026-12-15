import { Copy, KeyRound } from "lucide-react";
import { useState } from "react";
import { getBackend } from "@/api";
import type { CreatedApiToken } from "@/api/types";
import { EmptyState, ErrorState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useScope } from "@/features/shell/scope";
import {
  createToken,
  isOauthToken,
  type NewTokenForm,
  proofFrom,
  roleOptions,
  statement,
  type TokenRole,
  sortTokens,
} from "@/lib/api-tokens";
import { useWhoami } from "@/lib/directory";
import { useAsync } from "@/lib/use-async";
import { signWithPasskey } from "@/lib/webauthn";

const EMPTY: NewTokenForm = {
  name: "",
  role: "reader",
  kind: "agent",
  expiresInDays: 90,
  project: "",
};

/**
 * API tokens (#795): list, create, copy once and revoke. Creating needs a passkey tap for
 * exactly the form shown (the server refuses a web session without it). The secret is held in
 * component state only until the person dismisses it, and is never read back from the server.
 */
export function ApiTokensPage() {
  const scope = useScope();
  const { api } = getBackend();
  const org = scope.org?.slug ?? null;
  const tokens = useAsync(() => (org ? api.listApiTokens() : Promise.resolve([])), [org]);
  const who = useWhoami();
  const [form, setForm] = useState<NewTokenForm>(EMPTY);
  const roles = roleOptions(form.kind, who.data?.role ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [copied, setCopied] = useState(false);

  if (scope.orgs && scope.org === null) {
    return <EmptyState title="Org not found">Pick an org from the switcher.</EmptyState>;
  }

  async function confirm(input: Record<string, unknown>) {
    const c = await api.stepUpChallenge({ action: "create_api_token", input });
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

  const create = () =>
    guarded(async () => {
      const t = await createToken(api, form, confirm);
      setCreated(t);
      setCopied(false);
      setForm(EMPTY);
      tokens.reload();
    });

  const revoke = (id: string, name: string) =>
    guarded(async () => {
      if (!window.confirm(`Revoke "${name}"? Anything using it stops working at once.`)) return;
      await api.revokeApiToken({ tokenId: id, reason: "revoked from the API tokens page" });
      tokens.reload();
    });

  async function copy(secret: string) {
    await navigator.clipboard.writeText(secret);
    setCopied(true);
  }

  const rows = sortTokens(tokens.data ?? []);
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-16 pt-6 sm:px-5">
      <h1 className="text-xl font-semibold tracking-tight">API tokens</h1>
      <p className="mt-0.5 text-sm text-dim">
        For CI and scripts. An agent such as Claude Code does not need one: it connects with OAuth
        and gets its own token, which is listed here too and can be revoked here.
      </p>

      {created ? (
        <div role="status" className="mt-6 rounded-xl border border-line-strong p-4 text-sm">
          <p className="font-medium">Copy the token for &quot;{created.name}&quot; now.</p>
          <p className="mt-1 text-dim">It is shown once. Only its hash is stored.</p>
          <code
            data-testid="new-token"
            className="mt-3 block break-all rounded-md bg-subtle p-2 font-mono text-xs"
          >
            {created.token}
          </code>
          <div className="mt-3 flex gap-2">
            <Button size="sm" variant="secondary" onClick={() => void copy(created.token)}>
              <Copy /> {copied ? "Copied" : "Copy"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
              Done, I have stored it
            </Button>
          </div>
        </div>
      ) : null}

      <section className="mt-6 space-y-3 rounded-xl border border-line p-4">
        <h2 className="text-base font-semibold">Create a token</h2>
        <label htmlFor="tok-name" className="block text-sm">
          Name
        </label>
        <Input
          id="tok-name"
          value={form.name}
          maxLength={80}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="tok-role" className="block text-sm">
              Role
            </label>
            <select
              id="tok-role"
              className="mt-1 h-9 w-full rounded-md border border-line-strong bg-surface px-2 text-sm"
              value={form.role}
              onChange={(e) =>
                setForm({
                  ...form,
                  role: roles.find((r) => r === e.target.value) ?? "reader",
                })
              }
            >
              <option value="reader">reader: read only</option>
              <option value="operator">operator: also cancel and rerun</option>
              {roles.includes("release_operator") ? (
                <option value="release_operator">release_operator: also request releases</option>
              ) : null}
            </select>
          </div>
          <div>
            <label htmlFor="tok-kind" className="block text-sm">
              Kind
            </label>
            <select
              id="tok-kind"
              className="mt-1 h-9 w-full rounded-md border border-line-strong bg-surface px-2 text-sm"
              value={form.kind}
              onChange={(e) => {
                const kind = e.target.value === "person" ? "person" : "agent";
                // An agent token is capped at operator, so drop a release_operator pick.
                const role: TokenRole =
                  kind === "agent" && form.role === "release_operator" ? "operator" : form.role;
                setForm({ ...form, kind, role });
              }}
            >
              <option value="agent">agent: an MCP client or script</option>
              <option value="person">person: a human&apos;s own</option>
            </select>
          </div>
          <div>
            <label htmlFor="tok-project" className="block text-sm">
              Project (optional)
            </label>
            <Input
              id="tok-project"
              placeholder="whole org"
              value={form.project}
              onChange={(e) => setForm({ ...form, project: e.target.value.trim() })}
            />
          </div>
          <div>
            <label htmlFor="tok-days" className="block text-sm">
              Expires in days (1 to 365)
            </label>
            <Input
              id="tok-days"
              inputMode="numeric"
              value={String(form.expiresInDays)}
              onChange={(e) => setForm({ ...form, expiresInDays: Number(e.target.value) })}
            />
          </div>
        </div>
        <p data-testid="step-up-statement" className="text-sm font-medium">
          Your passkey will confirm: {statement(form)}
        </p>
        <p className="text-sm text-dim">
          The role is at most your own, and creating a token needs a passkey tap.
        </p>
        <Button disabled={busy} onClick={() => void create()}>
          <KeyRound /> {busy ? "Working" : "Create token"}
        </Button>
        {error ? (
          <p role="alert" className="text-sm text-st-failed">
            {error}
          </p>
        ) : null}
      </section>

      <section className="mt-8">
        <h2 className="text-base font-semibold">Tokens</h2>
        {tokens.loading && !tokens.data ? (
          <Skeleton className="mt-3 h-24 w-full" />
        ) : tokens.error ? (
          <ErrorState message={tokens.error} onRetry={tokens.reload} />
        ) : rows.length === 0 ? (
          <p className="mt-3 text-sm text-dim">No tokens yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-line rounded-xl border border-line">
            {rows.map((t) => (
              <li
                key={t.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm"
              >
                <span className="font-medium">{t.name}</span>
                <span className="text-dim">
                  {t.role}, {t.kind}
                  {t.projectId ? ", one project" : ", whole org"}
                  {isOauthToken(t) ? ", OAuth" : ""}
                </span>
                <span className="tabular ml-auto text-dim">
                  {t.status === "active"
                    ? `expires ${t.expiresAt ? new Date(t.expiresAt).toLocaleDateString() : "never"}`
                    : t.status}
                  {t.lastUsedAt ? `, used ${new Date(t.lastUsedAt).toLocaleDateString()}` : ""}
                </span>
                {t.status === "active" ? (
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => void revoke(t.id, t.name)}
                  >
                    Revoke
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
