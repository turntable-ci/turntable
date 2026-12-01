import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrgProviders } from "../src/api/types";
import {
  buildOrgPut,
  ComputeProvidersView,
  ConnectForm,
} from "../src/features/settings/compute-providers-section";

const data: OrgProviders = {
  instance: [
    { name: "default", kind: "daytona", state: "active", optedOut: false },
    { name: "alt", kind: "docker", state: "active", optedOut: true },
  ],
  own: [
    {
      name: "mine",
      kind: "daytona",
      state: "active",
      authState: "set",
      config: {},
      limits: {},
      liveSandboxes: 2,
    },
  ],
  kinds: [
    {
      kind: "daytona",
      name: "Daytona",
      authMethods: [
        {
          id: "api-key",
          label: "Daytona API key",
          default: true,
          fields: [
            { name: "api-key", sensitive: true, required: true, description: "Daytona API key." },
          ],
        },
      ],
    },
  ],
};

describe("org settings, Compute providers", () => {
  test("shows inherited instance defaults with an opt out, and the org's own rows with a Test button", () => {
    const html = renderToStaticMarkup(
      <ComputeProvidersView data={data} error={null} handlers={{}} />,
    );
    expect(html).toContain('data-instance-provider="default"');
    expect(html).toContain("Opt out");
    expect(html).toContain("Opt back in");
    expect(html).toContain('data-own-provider="mine"');
    expect(html).toContain("Test");
    expect(html).toContain('data-auth="set"');
  });

  test("Connect your own has the berth kind picker with logos and a write-only auth form", () => {
    const html = renderToStaticMarkup(
      <ConnectForm kinds={data.kinds} error="refused by the server" onSubmit={() => {}} />,
    );
    expect(html).toContain("Connect your own");
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('data-kind="daytona"');
    expect(html).toContain("data-icon=");
    expect(html).toContain('type="password"');
    expect(html).toContain("Daytona API key");
    expect(html).toContain("refused by the server");
  });

  test("the op input carries the credential once and no value is held in the list", () => {
    const put = buildOrgPut({
      name: " mine ",
      kind: "daytona",
      authMethod: "api-key",
      credential: "x",
      target: "eu",
    });
    expect(put).toEqual({
      name: "mine",
      kind: "daytona",
      authMethod: "api-key",
      config: { target: "eu" },
      credential: "x",
    });
    expect(JSON.stringify(data)).not.toContain('credential":');
  });
});
