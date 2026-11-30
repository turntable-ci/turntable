import { describe, expect, test } from "bun:test";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import type { JobAttempt } from "../src/api/types";
import { CancelPanel } from "../src/features/runs/waiting-panel";

const NEWER = "01JABCDEFGHJKMNPQRSTVWXYZ0";

async function render(cancelReason: string | null): Promise<string> {
  const attempt = { cancelReason } as JobAttempt;
  const root = createRootRoute();
  const org = createRoute({
    getParentRoute: () => root,
    path: "/$org",
    component: () => <CancelPanel attempt={attempt} orgSlug="acme" projectSlug="app" />,
  });
  const router = createRouter({
    routeTree: root.addChildren([org]),
    history: createMemoryHistory({ initialEntries: ["/acme"] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("cancel panel (#888)", () => {
  test("shows the reason and links the superseding run", async () => {
    const html = await render(
      `superseded by a newer run ${NEWER} (concurrency group "deploy-prod")`,
    );
    expect(html).toContain("Cancelled: superseded by a newer run");
    expect(html).toContain("deploy-prod");
    expect(html).toContain(`href="/acme/app/runs/${NEWER}"`);
  });

  test("shows a reason with no run id as plain text, and nothing when not cancelled", async () => {
    expect(await render("branch deleted")).toContain("Cancelled: branch deleted");
    expect(await render(null)).not.toContain("Cancelled");
  });
});
