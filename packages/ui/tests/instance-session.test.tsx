// Instance administration from a GitHub web session (#902), the page side: a session that is not an
// administrator gets a 403 page and never the token prompt, the client sends the cookie and no
// token and confirms each write with a passkey, and an org sees its inherited providers with no
// credential.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstanceApi } from "../src/api/instance";
import type { OrgProvider } from "../src/api/types";
import { InstanceForbidden } from "../src/features/instance/instance-shell";
import { OrgProvidersView } from "../src/features/settings/providers-section";
import { parseSession } from "../src/lib/session";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("instance area for a session", () => {
  test("a non-administrator session gets a 403 page, not the token prompt", () => {
    const html = renderToStaticMarkup(<InstanceForbidden login="bob" />);
    expect(html).toContain("403");
    expect(html).toContain("bob");
    expect(html).not.toContain("instance-token");
    expect(html).not.toContain("tti_");
  });

  test("the session says whether the login administers the instance", () => {
    const base = { signed_in: true, github_login: "a", orgs: [], csrf: "c" };
    expect(parseSession({ ...base, instance_admin: true }).instanceAdmin).toBe(true);
    expect(parseSession(base).instanceAdmin).toBe(false);
    expect(parseSession({ ...base, instance_admin: "yes" }).instanceAdmin).toBe(false);
  });

  test("with no token the client sends the cookie and confirms a write with a passkey", async () => {
    const calls: { path: string; init: RequestInit; body: Record<string, unknown> | undefined }[] =
      [];
    const api = createInstanceApi({
      token: () => null,
      session: () => true,
      passkeyOrgs: () => ["no-key-org", "has-key-org"],
      sign: async () => ({
        kind: "webauthn" as const,
        credential_id: "cred",
        client_data_json: "cd",
        authenticator_data: "ad",
        signature: "sig",
      }),
      fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const path = new URL(String(input), "http://localhost").pathname;
        const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, init, body });
        if (path.endsWith("/step-up")) {
          if (body.passkey_org === "no-key-org") {
            return json({ error: { code: "conflict", message: "no passkey" } }, 409);
          }
          return json({
            step_up_id: "su1",
            challenge: "ch",
            rp_id: "localhost",
            passkeys: [{ approver: "ap1", passkey_id: "pk1" }],
          });
        }
        return json({
          key: "backup_keep",
          scope: "instance",
          value: 5,
          default: 3,
          source: "db",
          locked: false,
          description: "",
          type: "number",
        });
      }) as typeof fetch,
    });
    await api.setSetting({ key: "backup_keep", value: 5 });
    for (const c of calls) {
      const h = new Headers(c.init.headers);
      expect(h.has("authorization")).toBe(false);
      expect(c.init.credentials).toBe("same-origin");
    }
    const write = calls.at(-1)!;
    expect(write.path.endsWith("/instance/settings")).toBe(true);
    expect(write.body).toMatchObject({
      key: "backup_keep",
      value: 5,
      step_up: { id: "su1", approver: "ap1" },
    });
    // the challenge named exactly the input the write carries
    const challenge = calls.find((c) => c.body?.passkey_org === "has-key-org")!;
    expect(challenge.body).toMatchObject({
      action: "instance_set_setting",
      input: { key: "backup_keep", value: 5 },
    });
  });
});

describe("org compute providers", () => {
  const p: OrgProvider = {
    kind: "daytona",
    name: "Daytona",
    website: null,
    docsUrl: null,
    pricingUrl: null,
    description: null,
    isolation: "vm",
    classes: [{ class: "default", snapshot: "snap", image: null }],
    limits: [{ name: "max_live", value: 10 }],
    authRequired: true,
    authState: "set",
    health: { state: "ok", at: 1_700_000_000_000 },
    inherited: true,
  };

  test("shows each provider as an instance default with only set or missing", () => {
    const html = renderToStaticMarkup(<OrgProvidersView providers={[p]} />);
    expect(html).toContain("Instance default");
    expect(html).toContain("Daytona");
    expect(html).toContain('data-auth="set"');
    expect(html).toContain("max_live");
    expect(html).not.toContain("Live sandboxes");
  });

  test("an instance with no provider says so", () => {
    expect(renderToStaticMarkup(<OrgProvidersView providers={[]} />)).toContain(
      "No compute provider",
    );
  });
});
