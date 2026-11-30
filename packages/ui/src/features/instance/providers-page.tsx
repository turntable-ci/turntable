import { getInstanceApi, type ProviderInfo } from "@/api/instance";
import { sanitize } from "@/log/parser";
import { useAsync } from "@/lib/use-async";
import { logos } from "./berth-logos.generated";
import { Page, PageHeader, Refusal } from "./parts";
import { ProviderRowsSection } from "./provider-rows";

const when = (ms: number | null): string =>
  ms === null ? "" : new Date(ms).toISOString().replace("T", " ").slice(0, 19);

/** The logo of a provider kind (its berth id); a kind with none gets a neutral box. */
export function ProviderIcon({ kind }: { kind: string }) {
  const f: Partial<Record<"icon-light" | "icon-dark", string>> | undefined = Object.hasOwn(
    logos,
    kind,
  )
    ? logos[kind as keyof typeof logos]
    : undefined;
  const cls = "size-8 rounded-md";
  const img = (src: string, extra = "") => (
    <img src={src} alt="" width={32} height={32} className={`${cls} ${extra}`} data-icon={kind} />
  );
  return f?.["icon-light"] && f["icon-dark"] ? (
    <>
      {img(f["icon-light"], "berth-logo-light")}
      {img(f["icon-dark"], "berth-logo-dark")}
    </>
  ) : f?.["icon-light"] || f?.["icon-dark"] ? (
    img((f["icon-light"] ?? f["icon-dark"])!)
  ) : (
    <svg
      viewBox="0 0 24 24"
      width={32}
      height={32}
      aria-hidden="true"
      className="size-8 text-dim"
      data-icon="fallback"
    >
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M8 12h8M12 8v8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function healthText(h: ProviderInfo["health"]): string {
  if (h.state === "ok") return `ok${h.at ? ` at ${when(h.at)} UTC` : ""}`;
  if (h.state === "error")
    return `error (${sanitize(h.errorClass)})${h.at ? ` at ${when(h.at)} UTC` : ""}`;
  return "unknown (no create or preflight yet)";
}

/** A link from the catalog, shown only when it is a plain https URL. */
function Link({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href && /^https:\/\//.test(href) ? (
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline">
      {children}
    </a>
  ) : null;
}

function Links({ p }: { p: ProviderInfo }) {
  return (
    <p className="mt-1 flex gap-3 text-xs" data-links={p.kind}>
      <Link href={p.website}>Website</Link>
      <Link href={p.docsUrl}>Docs</Link>
      <Link href={p.pricingUrl}>Pricing</Link>
    </p>
  );
}

/** One berth auth method. Each input is only set or missing; a value is never held here. */
function AuthMethod({ m }: { m: ProviderInfo["authMethods"][number] }) {
  return (
    <li data-auth-method={m.id} className="text-[13px]">
      <span className="font-medium">{sanitize(m.label)}</span>
      {m.default ? <span className="text-dim"> (default)</span> : null}{" "}
      <Link href={m.docsUrl}>docs</Link>
      <ul className="mt-0.5">
        {m.fields.map((f) => (
          <li key={f.name} className="flex flex-wrap gap-x-2" data-auth-field={f.name}>
            <span className="font-mono">{sanitize(f.env ?? f.name)}</span>
            <span className="text-dim">
              {f.sensitive ? "secret" : "plain"}, {f.required ? "required" : "optional"}
            </span>
            <span
              data-state={f.state}
              className={f.state === "missing" && f.required ? "font-medium text-st-failure" : ""}
            >
              {f.state}
            </span>
          </li>
        ))}
      </ul>
    </li>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-3 py-1.5 text-sm">
      <dt className="w-32 shrink-0 text-dim">{label}</dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  );
}

/** One provider. Presentational, so a test can render it. */
export function ProviderCard({ p }: { p: ProviderInfo }) {
  return (
    <li
      className="rounded-xl border border-line p-4"
      data-provider={p.kind}
      aria-label={`Provider ${sanitize(p.name)}`}
    >
      <div className="flex items-center gap-3">
        <ProviderIcon kind={p.kind} />
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold">{sanitize(p.name)}</h2>
          <p className="font-mono text-xs text-dim">{sanitize(p.kind)}</p>
        </div>
      </div>
      {p.description ? <p className="mt-3 text-sm text-dim">{sanitize(p.description)}</p> : null}
      <Links p={p} />
      <dl className="mt-3 divide-y divide-line">
        <Row label="Isolation">
          <span className="font-mono text-[13px]">{sanitize(p.isolation)}</span>
        </Row>
        <Row label="Size classes">
          <ul>
            {p.classes.map((c) => (
              <li key={c.class} className="font-mono text-[13px]">
                {sanitize(c.class)}
                {c.snapshot ? ` (snapshot ${sanitize(c.snapshot)})` : ""}
                {c.image ? ` (image ${sanitize(c.image)})` : ""}
              </li>
            ))}
          </ul>
        </Row>
        <Row label="Config source">
          <span className="font-mono text-[13px]">{p.configSource}</span>
          {p.locked ? (
            <p role="note" className="mt-0.5 text-xs text-dim">
              Configured by environment, change it there.
            </p>
          ) : null}
        </Row>
        {p.limits.length > 0 ? (
          <Row label="Limits">
            <ul>
              {p.limits.map((l) => (
                <li key={l.name} className="text-[13px]">
                  <span className="font-mono">{l.name}</span> {l.value}{" "}
                  <span className="text-dim">({l.source}</span>
                  {l.locked ? <span className="text-dim">, locked</span> : null}
                  <span className="text-dim">)</span>{" "}
                  <a
                    href="/-/instance/settings"
                    className="font-mono text-xs underline"
                    title={`Edit ${l.settingKey} in Settings`}
                  >
                    {l.settingKey}
                  </a>
                </li>
              ))}
            </ul>
          </Row>
        ) : null}
        <Row label="Access">
          <span
            data-auth={p.authState}
            className={p.authState === "missing" ? "font-medium text-st-failure" : ""}
          >
            {p.authState}
          </span>
          {!p.authRequired ? <span className="text-dim"> (none needed)</span> : null}
        </Row>
        {p.authMethods.length > 0 ? (
          <Row label="Auth methods">
            <ul className="space-y-2">
              {p.authMethods.map((m) => (
                <AuthMethod key={m.id} m={m} />
              ))}
            </ul>
          </Row>
        ) : null}
        <Row label="Live sandboxes">
          {p.liveSandboxes === null ? <span className="text-dim">unknown</span> : p.liveSandboxes}
        </Row>
        <Row label="Health">
          <span data-health={p.health.state}>{healthText(p.health)}</span>
        </Row>
      </dl>
    </li>
  );
}

/** What to do when no provider is configured here. */
export function NoProviders() {
  return (
    <div data-empty="providers" className="mt-6 rounded-xl border border-dashed border-line p-4">
      <p className="text-sm font-medium">No compute provider on this server.</p>
      <p className="mt-1 text-sm text-dim">
        A server with the worker role runs jobs on one provider, set at boot:{" "}
        <span className="font-mono">TURNTABLE_PROVIDER</span> (
        <span className="font-mono">docker</span> or <span className="font-mono">daytona</span>),
        its options in <span className="font-mono">TURNTABLE_PROVIDER_CONFIG</span> (a file) or{" "}
        <span className="font-mono">TURNTABLE_PROVIDER_CONFIG_JSON</span>, and{" "}
        <span className="font-mono">TURNTABLE_WORKER=1</span>. A web-only process lists none.
        Providers you add below are kept in the database and need no restart.
      </p>
    </div>
  );
}

export function ProvidersView({ providers }: { providers: ProviderInfo[] }) {
  return providers.length === 0 ? (
    <NoProviders />
  ) : (
    <ul className="mt-6 space-y-4" aria-label="Compute providers">
      {providers.map((p) => (
        <ProviderCard key={p.name} p={p} />
      ))}
    </ul>
  );
}

/** Compute providers: `instance_list_providers`, read only. */
export function InstanceProvidersPage() {
  const list = useAsync(() => getInstanceApi().listProviders(), []);
  const rows = useAsync(() => getInstanceApi().listProviderRows(), []);
  return (
    <Page>
      <PageHeader title="Compute providers">
        Where jobs run. The provider set at boot is locked here; the ones you add are managed on
        this page. A credential is shown as set or missing, never its value.
      </PageHeader>
      <Refusal message={list.error ?? rows.error} />
      {list.data ? <ProvidersView providers={list.data} /> : null}
      {rows.data ? <ProviderRowsSection rows={rows.data} reload={rows.reload} /> : null}
    </Page>
  );
}
