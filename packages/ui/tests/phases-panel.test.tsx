import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { JobAttempt } from "../src/api/types";
import { PhasesPanel } from "../src/features/runs/waiting-panel";

const attempt = (phases: JobAttempt["phases"]): JobAttempt => ({ phases }) as JobAttempt;

describe("PhasesPanel", () => {
  test("shows each measured phase apart", () => {
    const html = renderToStaticMarkup(
      <PhasesPanel
        attempt={attempt({ checkout: 212_000, resolve: 900, provider_create: 2400, upload: null })}
      />,
    );
    expect(html).toContain("checkout 3m 32s");
    expect(html).toContain("provider create 2s");
    expect(html).not.toContain("upload");
  });
  test("renders nothing when no phase was measured", () => {
    expect(renderToStaticMarkup(<PhasesPanel attempt={attempt({ checkout: null })} />)).toBe("");
    expect(renderToStaticMarkup(<PhasesPanel attempt={null} />)).toBe("");
  });
});
