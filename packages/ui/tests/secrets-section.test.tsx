// Org settings, Secrets (#660): the write-only form and its passkey step-up. The value never goes
// into the challenge (its digest does), the write carries exactly the input the challenge bound,
// and the adapter sends each write to its route.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { TurntableApi } from "../src/api/client";
import { createHttpApi } from "../src/api/http-adapter";
import type { StepUpChallenge, VaultSecret } from "../src/api/types";
import { rowScope, SecretsView } from "../src/features/settings/secrets-section";
import { secretDigest } from "../src/lib/release-lane";
import {
  runSecretWrite,
  secretChallengeInput,
  secretOpInput,
  type SecretWrite,
} from "../src/lib/secrets";

// Built at runtime: a secret-looking literal never goes in a file.
const MARKER = `marker-${crypto.randomUUID()}`;
const projects = [{ id: "P1", slug: "web" }];
const row = (over: Partial<VaultSecret> = {}): VaultSecret => ({
  id: "S1",
  name: "DEPLOY_TOKEN",
  projectId: null,
  environment: "production",
  refPattern: null,
  trustClasses: ["protected", "release"],
  destinations: ["api.example.com"],
  currentVersion: 2,
  updatedAt: 0,
  lastUsedAt: null,
  deployShaped: true,
  broadScope: false,
  ...over,
});
const sig = {
  credential_id: "c",
  client_data_json: "d",
  authenticator_data: "a",
  signature: "s",
};
/** What the passkey ceremony returns; the proof carries the signature without `kind`. */
const signed = { kind: "webauthn" as const, ...sig };

function fakeApi(o: { refuse?: string } = {}) {
  const log: { step: string; arg: unknown }[] = [];
  const challenge: StepUpChallenge = {
    id: "su1",
    challenge: "ch",
    rpId: "ci.example.test",
    passkeys: [{ approver: "ap1", passkeyId: "pk1" }],
  };
  const api = {
    stepUpChallenge: async (arg: unknown) => {
      log.push({ step: "challenge", arg });
      return challenge;
    },
    setSecret: async (arg: unknown) => {
      log.push({ step: "set", arg });
      if (o.refuse) throw new Error(o.refuse);
      return { created: true, warnings: [] };
    },
    rotateSecret: async (arg: unknown) => {
      log.push({ step: "rotate", arg });
    },
    deleteSecret: async (arg: unknown) => {
      log.push({ step: "delete", arg });
    },
  } as unknown as TurntableApi;
  return { api, log };
}

describe("org settings, Secrets", () => {
  test("lists names, scope and policy with Rotate and Delete, and a write-only form", () => {
    const html = renderToStaticMarkup(
      <SecretsView
        secrets={[row(), row({ id: "S2", name: "SENTRY_DSN", projectId: "P1", environment: null })]}
        projects={projects}
        canEdit
        error="refused by the server"
        onWrite={() => {}}
      />,
    );
    expect(html).toContain('data-secret="DEPLOY_TOKEN"');
    expect(html).toContain("org-wide, environment production");
    expect(html).toContain("project web");
    expect(html).toContain('aria-label="Rotate DEPLOY_TOKEN"');
    expect(html).toContain('aria-label="Delete SENTRY_DSN"');
    expect(html).toContain("Set a secret");
    expect(html).toContain('type="password"');
    expect(html).toContain("Agent tokens can never change a secret");
    expect(html).toContain("refused by the server");
  });

  test("without the role there is no form and no write button", () => {
    const html = renderToStaticMarkup(
      <SecretsView
        secrets={[row()]}
        projects={projects}
        canEdit={false}
        error={null}
        onWrite={() => {}}
      />,
    );
    expect(html).toContain('data-secret="DEPLOY_TOKEN"');
    expect(html).not.toContain("Set a secret");
    expect(html).not.toContain("Rotate DEPLOY_TOKEN");
  });

  test("a row's scope names its project by slug; an unknown project gets no write", () => {
    expect(rowScope(row({ projectId: "P1", refPattern: "main" }), projects)).toEqual({
      name: "DEPLOY_TOKEN",
      project: "web",
      environment: "production",
      refPattern: "main",
    });
    expect(rowScope(row({ projectId: "P9" }), projects)).toBeNull();
  });
});

describe("the step-up for a secret write", () => {
  const set: SecretWrite = {
    action: "set_secret",
    scope: { name: "DEPLOY_TOKEN", project: "web", environment: "production" },
    value: MARKER,
    destinations: ["api.example.com"],
  };

  test("the challenge binds the op input with the value replaced by its digest", async () => {
    const op = secretOpInput(set);
    expect(op).toEqual({
      name: "DEPLOY_TOKEN",
      project: "web",
      environment: "production",
      value: MARKER,
      destinations: ["api.example.com"],
    });
    const asked = await secretChallengeInput(set);
    expect(JSON.stringify(asked)).not.toContain(MARKER);
    const { value: _v, ...rest } = op;
    expect(asked).toEqual({ ...rest, value_sha256: await secretDigest("value", MARKER) });
    // A delete has no value: the challenge is the op input itself.
    const del: SecretWrite = { action: "delete_secret", scope: { name: "K" } };
    expect(await secretChallengeInput(del)).toEqual({ name: "K" });
    const rot: SecretWrite = {
      action: "rotate_secret",
      scope: { name: "K" },
      value: MARKER,
      overlapSeconds: 60,
    };
    expect(await secretChallengeInput(rot)).toEqual({
      name: "K",
      overlap_seconds: 60,
      value_sha256: await secretDigest("value", MARKER),
    });
  });

  test("set, rotate and delete each run challenge, sign, then the write with the proof", async () => {
    const { api, log } = fakeApi();
    await runSecretWrite(api, async () => signed, set);
    await runSecretWrite(api, async () => signed, {
      action: "rotate_secret",
      scope: { name: "K" },
      value: MARKER,
      overlapSeconds: 0,
    });
    await runSecretWrite(api, async () => signed, {
      action: "delete_secret",
      scope: { name: "K" },
    });
    expect(log.map((l) => l.step)).toEqual([
      "challenge",
      "set",
      "challenge",
      "rotate",
      "challenge",
      "delete",
    ]);
    expect(log[0]!.arg).toMatchObject({ action: "set_secret" });
    expect(log[2]!.arg).toMatchObject({ action: "rotate_secret" });
    expect(log[4]!.arg).toMatchObject({ action: "delete_secret", input: { name: "K" } });
    for (const i of [0, 2, 4]) expect(JSON.stringify(log[i]!.arg)).not.toContain(MARKER);
    expect(log[1]!.arg).toMatchObject({
      name: "DEPLOY_TOKEN",
      project: "web",
      value: MARKER,
      stepUp: { id: "su1", approver: "ap1", signature: sig },
    });
  });

  test("a cancelled ceremony sends no write; a refusal reaches the person", async () => {
    const cancelled = fakeApi();
    await expect(
      runSecretWrite(
        cancelled.api,
        async () => {
          throw new Error("cancelled");
        },
        set,
      ),
    ).rejects.toThrow("cancelled");
    expect(cancelled.log.map((l) => l.step)).toEqual(["challenge"]);
    const refused = fakeApi({ refuse: "set_secret needs a fresh passkey step-up" });
    await expect(runSecretWrite(refused.api, async () => signed, set)).rejects.toThrow("step-up");
  });
});

describe("the http adapter", () => {
  test("each write goes to its route with the op input and the step-up", async () => {
    const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    const api = createHttpApi({
      org: () => "acme",
      token: () => "tt_secret",
      fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input), "http://localhost");
        calls.push({
          method: init.method ?? "GET",
          path: url.pathname,
          body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        });
        return new Response(JSON.stringify({ created: true, warnings: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    const stepUp = { id: "su1", approver: "ap1", signature: sig };
    await api.setSecret({ name: "K", project: "web", value: MARKER, stepUp });
    await api.rotateSecret({ name: "K", value: MARKER, overlapSeconds: 30, stepUp });
    await api.deleteSecret({ name: "K", environment: "production", stepUp });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/v1/secrets",
      "POST /api/v1/secrets/rotate",
      "DELETE /api/v1/secrets",
    ]);
    expect(calls[0]!.body).toEqual({
      org: "acme",
      name: "K",
      project: "web",
      value: MARKER,
      step_up: stepUp,
    });
    expect(calls[1]!.body).toMatchObject({ overlap_seconds: 30, value: MARKER });
    expect(calls[2]!.body).toEqual({
      org: "acme",
      name: "K",
      environment: "production",
      step_up: stepUp,
    });
  });
});
