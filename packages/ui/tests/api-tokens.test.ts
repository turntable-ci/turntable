import { describe, expect, test } from "bun:test";
import { createHttpApi } from "../src/api/http-adapter";
import type { StepUpProof } from "../src/api/types";
import {
  createInput,
  createToken,
  formProblem,
  isOauthToken,
  sortTokens,
} from "../src/lib/api-tokens";

const proof: StepUpProof = {
  id: "step-up-id-0123456789",
  approver: "a1",
  signature: { credential_id: "c", client_data_json: "d", authenticator_data: "e", signature: "f" },
};
const form = {
  name: "ci",
  role: "reader" as const,
  kind: "agent" as const,
  expiresInDays: 30,
  project: "",
};

describe("API tokens page logic", () => {
  test("creating confirms the exact input with the passkey first, then sends the proof", async () => {
    const order: string[] = [];
    const out = await createToken(
      {
        async createApiToken(a) {
          order.push("create");
          expect(a.stepUp).toEqual(proof);
          expect(a).toMatchObject({ name: "ci", role: "reader", kind: "agent", expiresInDays: 30 });
          return { id: "t1", name: "ci", token: "tt_secret", expiresAt: "2030-01-01T00:00:00Z" };
        },
      },
      form,
      async (input) => {
        order.push("confirm");
        expect(input).toEqual({ name: "ci", role: "reader", kind: "agent", expires_in_days: 30 });
        return proof;
      },
    );
    expect(order).toEqual(["confirm", "create"]);
    expect(out.token).toBe("tt_secret");
  });

  test("a project scope is part of what the passkey confirms", () => {
    expect(createInput({ ...form, project: "app" })).toMatchObject({ project: "app" });
  });

  test("a bad form never reaches the passkey or the server", async () => {
    let touched = false;
    for (const bad of [
      { ...form, name: " " },
      { ...form, expiresInDays: 0 },
      { ...form, expiresInDays: 400 },
    ]) {
      expect(formProblem(bad)).not.toBeNull();
      await expect(
        createToken(
          {
            createApiToken: async () => (
              (touched = true),
              { id: "", name: "", token: "", expiresAt: "" }
            ),
          },
          bad,
          async () => ((touched = true), proof),
        ),
      ).rejects.toThrow();
    }
    expect(touched).toBe(false);
  });

  test("the list never carries a secret, and the adapter maps only the listed fields", async () => {
    const api = createHttpApi({
      org: () => "acme",
      token: () => "tt_x",
      fetch: (async () =>
        Response.json({
          tokens: [
            {
              id: "1",
              name: "mcp",
              role: "operator",
              kind: "agent",
              project_id: null,
              created_at: "2026-01-01T00:00:00Z",
              created_by: "oauth:u1",
              created_by_token_id: null,
              last_used_at: null,
              expires_at: "2026-01-02T00:00:00Z",
              revoked_at: null,
              status: "active",
              token: "tt_must_not_pass",
              token_hash: "h",
            },
          ],
          next_cursor: null,
        })) as unknown as typeof fetch,
    });
    const rows = await api.listApiTokens();
    expect(JSON.stringify(rows)).not.toContain("tt_must_not_pass");
    expect(rows[0] && isOauthToken(rows[0])).toBe(true);
  });

  test("active tokens sort first", () => {
    const row = (id: string, status: "active" | "revoked" | "expired") =>
      ({ id, status, createdBy: "session:x" }) as never;
    expect(
      sortTokens([row("a", "revoked"), row("b", "active")]).map((r: { id: string }) => r.id),
    ).toEqual(["b", "a"]);
  });
});
