import { describe, expect, test } from "bun:test";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import type { Job } from "../src/api/types";
import { JobGraph } from "../src/features/runs/job-graph";
import { skipReasonLabel } from "../src/lib/skip-reason";

const job = (id: string, state: Job["state"], skipReason: Job["skipReason"]): Job =>
  ({
    id,
    jobKey: id,
    name: id,
    state,
    needs: [],
    matrix: null,
    matrixGroup: null,
    shard: null,
    skipReason,
    startedAt: null,
    finishedAt: null,
  }) as unknown as Job;

async function render(jobs: Job[]): Promise<string> {
  const root = createRootRoute();
  const org = createRoute({
    getParentRoute: () => root,
    path: "/$org",
    component: () => (
      <JobGraph jobs={jobs} attempts={[]} orgSlug="acme" projectSlug="app" runId="r1" />
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([org]),
    history: createMemoryHistory({ initialEntries: ["/acme"] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("skip reason on the run page (#669)", () => {
  test("a skipped job shows its reason next to the state", async () => {
    const html = await render([
      job("lint", "skipped", "if_false"),
      job("deploy", "skipped", "needs_failed"),
    ]);
    expect(html).toContain("Skipped: its if: was false");
    expect(html).toContain("Skipped: a needed job failed");
  });

  test("a job that ran shows no reason", async () => {
    expect(await render([job("build", "success", null)])).not.toContain("skip-reason");
    expect(skipReasonLabel({ state: "success", skipReason: null })).toBeNull();
  });
});

describe("new skip reasons (#669)", () => {
  test("if_error and unknown have their own labels", () => {
    expect(skipReasonLabel({ state: "skipped", skipReason: "if_error" })).toBe(
      "its if: could not be evaluated",
    );
    expect(skipReasonLabel({ state: "skipped", skipReason: "unknown" })).toBe(
      "reason not recorded",
    );
  });
});
