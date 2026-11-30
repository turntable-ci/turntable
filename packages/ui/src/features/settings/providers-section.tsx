import type { OrgProvider } from "@/api/types";
import { getBackend } from "@/api";
import { ProviderIcon } from "@/features/instance/providers-page";
import { useAsync } from "@/lib/use-async";
import { sanitize } from "@/log/parser";

const when = (ms: number | null): string =>
  ms === null ? "" : new Date(ms).toISOString().replace("T", " ").slice(0, 19);

function healthText(h: OrgProvider["health"]): string {
  if (h.state === "ok") return `ok${h.at ? ` at ${when(h.at)} UTC` : ""}`;
  if (h.state === "error")
    return `error (${sanitize(h.errorClass)})${h.at ? ` at ${when(h.at)} UTC` : ""}`;
  return "unknown";
}

/** One inherited provider. Presentational; it never holds a credential, only set or missing. */
export function OrgProviderCard({ p }: { p: OrgProvider }) {
  return (
    <li
      className="rounded-xl border border-line p-4"
      data-provider={p.kind}
      aria-label={`Provider ${sanitize(p.name)}`}
    >
      <div className="flex items-center gap-3">
        <ProviderIcon kind={p.kind} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold">{sanitize(p.name)}</h3>
          <p className="font-mono text-xs text-dim">{sanitize(p.kind)}</p>
        </div>
        <span
          data-inherited="true"
          className="rounded-full border border-line px-2 py-0.5 text-[11px] text-dim"
        >
          Instance default
        </span>
      </div>
      {p.description ? <p className="mt-3 text-sm text-dim">{sanitize(p.description)}</p> : null}
      <dl className="mt-3 space-y-1 text-sm">
        <div className="flex gap-3">
          <dt className="w-28 shrink-0 text-dim">Isolation</dt>
          <dd className="font-mono text-[13px]">{sanitize(p.isolation)}</dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-28 shrink-0 text-dim">Size classes</dt>
          <dd>
            <ul>
              {p.classes.map((c) => (
                <li key={c.class} className="font-mono text-[13px]">
                  {sanitize(c.class)}
                </li>
              ))}
            </ul>
          </dd>
        </div>
        {p.limits.length > 0 ? (
          <div className="flex gap-3">
            <dt className="w-28 shrink-0 text-dim">Limits</dt>
            <dd>
              {p.limits.map((l) => (
                <div key={l.name} className="text-[13px]">
                  <span className="font-mono">{l.name}</span> {l.value}
                </div>
              ))}
            </dd>
          </div>
        ) : null}
        <div className="flex gap-3">
          <dt className="w-28 shrink-0 text-dim">Access</dt>
          <dd data-auth={p.authState}>
            {p.authState}
            {!p.authRequired ? <span className="text-dim"> (none needed)</span> : null}
          </dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-28 shrink-0 text-dim">Health</dt>
          <dd data-health={p.health.state}>{healthText(p.health)}</dd>
        </div>
      </dl>
    </li>
  );
}

export function OrgProvidersView({ providers }: { providers: OrgProvider[] }) {
  return providers.length === 0 ? (
    <p data-empty="providers" className="mt-3 text-sm text-dim">
      No compute provider is configured on this server.
    </p>
  ) : (
    <ul className="mt-3 space-y-3" aria-label="Compute providers">
      {providers.map((p) => (
        <OrgProviderCard key={p.name} p={p} />
      ))}
    </ul>
  );
}

/** The org settings page's read-only view of the providers it inherits from the instance. */
export function ProvidersSection() {
  const { api } = getBackend();
  const providers = useAsync(() => api.listProviders(), []);
  return (
    <section className="mt-8" aria-labelledby="org-providers">
      <h2 id="org-providers" className="text-base font-semibold">
        Compute providers
      </h2>
      <p className="text-sm text-dim">
        Where this org's jobs run. These are the instance's defaults and read-only here; using your
        own account comes with org overrides.
      </p>
      {providers.error ? (
        <p role="alert" className="mt-3 text-sm text-st-failure">
          {providers.error}
        </p>
      ) : providers.data ? (
        <OrgProvidersView providers={providers.data} />
      ) : (
        <p className="mt-3 text-sm text-dim">Loading</p>
      )}
    </section>
  );
}
