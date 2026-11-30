import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { getInstanceApi, type InstanceWhoami } from "@/api/instance";
import { Button } from "@/components/ui/button";
import { disconnectInstance, useInstanceAuth } from "@/lib/instance-auth";
import { loadSession, useSession } from "@/lib/session";
import { NetworkStatusBar } from "./network-status";
import { InstanceSignIn } from "./sign-in";
import { RotatedNotice } from "./rotated-notice";

export const INSTANCE_BASE = "/-/instance";

/** Whether a path belongs to the instance area, which has its own shell and its own sign-in. */
export const isInstancePath = (path: string): boolean =>
  path === INSTANCE_BASE || path.startsWith(`${INSTANCE_BASE}/`);

const SECTIONS = [
  { to: "/-/instance/settings", label: "Settings" },
  { to: "/-/instance/providers", label: "Compute providers" },
  { to: "/-/instance/quotas", label: "Orgs and quotas" },
  { to: "/-/instance/projects", label: "Projects" },
  { to: "/-/instance/backups", label: "Backups" },
  { to: "/-/instance/token", label: "Token" },
] as const;

/** The pages a web session opens: settings and providers. The rest take the instance token. */
const SESSION_SECTIONS: ReadonlySet<string> = new Set([
  "/-/instance/settings",
  "/-/instance/providers",
]);

function Who() {
  const [who, setWho] = useState<InstanceWhoami | null>(null);
  useEffect(() => {
    let live = true;
    getInstanceApi()
      .whoami()
      .then((w) => live && setWho(w))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return who ? (
    <span className="truncate text-xs text-dim" title={who.id}>
      {who.name}
    </span>
  ) : null;
}

/** The 403 page for a signed-in session that is not an instance administrator (#902). */
export function InstanceForbidden({ login }: { login: string | null }) {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm" role="alert" data-instance="forbidden">
        <h1 className="text-xl font-semibold tracking-tight">403: not an instance administrator</h1>
        <p className="mt-3 text-sm text-dim">
          {login ? <span className="font-mono">{login}</span> : "This account"} is not on this
          instance's administrator list. Ask an instance administrator to add the login, or use the
          API and CLI with an instance token.
        </p>
        <p className="mt-4 text-sm">
          <a href="/" className="underline">
            Back to your orgs
          </a>
        </p>
      </div>
    </main>
  );
}

/**
 * The instance-administrator area. It renders instead of the org shell, so the org client and the
 * realtime socket are not involved. It opens for a pasted `tti_` token, or (#902) for the
 * signed-in GitHub session of a login on `instance_admin_logins`. A session that is not on the
 * list gets a 403 page, not the token prompt; only a signed-out visitor sees the token prompt.
 */
export function InstanceShell() {
  const auth = useInstanceAuth();
  const session = useSession();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const useToken = Boolean(auth.token);
  useEffect(() => {
    if (!useToken && session.status === "unknown") void loadSession();
  }, [useToken, session.status]);
  if (auth.rotated) return <RotatedNotice secret={auth.rotated} />;
  if (!useToken) {
    if (session.status === "unknown") return <div className="min-h-dvh" aria-busy="true" />;
    if (session.status === "signed-in" && !session.instanceAdmin) {
      return <InstanceForbidden login={session.login} />;
    }
    if (session.status !== "signed-in") return <InstanceSignIn />;
  }
  const viaSession = !useToken;
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-30 flex h-12 items-center gap-3 border-b border-line bg-background/90 px-4 backdrop-blur">
        <span className="rounded-full border border-st-approval/40 bg-st-approval-bg px-2 py-0.5 font-mono text-[11px] text-st-approval">
          instance administrator
        </span>
        <Who />
        <nav aria-label="Instance" className="ml-2 flex flex-wrap gap-1">
          {SECTIONS.filter((s) => !viaSession || SESSION_SECTIONS.has(s.to)).map((s) => (
            <Link
              key={s.to}
              to={s.to}
              aria-current={path === s.to ? "page" : undefined}
              className="rounded-md px-2 py-1 text-[13px] text-dim hover:bg-muted hover:text-foreground aria-[current=page]:bg-muted aria-[current=page]:font-medium aria-[current=page]:text-foreground"
            >
              {s.label}
            </Link>
          ))}
        </nav>
        {viaSession ? (
          <a href="/" className="ml-auto text-[13px] text-dim underline">
            Back to your orgs
          </a>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            onClick={() => disconnectInstance()}
          >
            Sign out
          </Button>
        )}
      </header>
      <NetworkStatusBar />
      <main id="main" className="min-w-0 flex-1">
        <Outlet />
      </main>
    </div>
  );
}
