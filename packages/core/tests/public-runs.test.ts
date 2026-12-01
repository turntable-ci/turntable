// The public run page (#736): reachable without sign-in only for an opted-in project whose bound
// repos are all public, logs redacted, and no private project reachable across tenants.
import { describe, expect, test } from "bun:test";
import { addLog, seedWorld, type Tenant } from "./ops-helpers";
import {
  bindRepo,
  setBindingRepoPublic,
  setProjectPublicRuns,
  upsertStep,
  type Db,
} from "../src/db";
import { syncInstallation } from "../src/github/installations";
import { createPublicRuns } from "../src/public-runs";
import { addAll, fakeFacts, inst, repo, setup } from "./github-helpers";

const get = (db: Db, path: string): Promise<Response | undefined> =>
  createPublicRuns({ db }).handle(new Request(`http://x${path}`));
const page = (t: Tenant, runId = t.runId): string =>
  `/public/${t.slug}/${t.projectSlug}/runs/${runId}`;

async function bind(db: Db, t: Tenant, n: string, isPublic: boolean): Promise<void> {
  await bindRepo(db, t.scope, {
    forge: "github",
    owner: t.slug,
    repo: `r${n}`,
    installationId: "9",
    forgeRepoId: `${t.slug}-${n}`,
  });
  await setBindingRepoPublic(db, t.orgId, "9", `${t.slug}-${n}`, isPublic);
}

describe("public run page", () => {
  test("opt-in plus public repo shows jobs, steps and a redacted log", async () => {
    const { db, a } = await seedWorld();
    // Built at runtime: a secret-shaped fixture is never a literal.
    const secret = `ghp_${"a1B2".repeat(9)}`;
    await addLog(db, a, `building\nTOKEN=${secret}\n<script>x</script>\ndone\n`);
    await upsertStep(db, a.scope, {
      attemptId: a.attemptId,
      stepKey: "s1",
      stage: "main",
      index: 0,
      name: "Run tests",
      result: "failure",
    });
    await bind(db, a, "1", true);
    await setProjectPublicRuns(db, a.scope, true);
    const res = (await get(db, page(a)))!;
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("build");
    expect(html).toContain("Run tests");
    expect(html).toContain("building");
    expect(html).not.toContain(secret);
    expect(html).not.toContain("<script>x");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  test("not reachable without the opt-in, with a private repo, or with no repo", async () => {
    const { db, a } = await seedWorld();
    // No opt-in, public repo.
    await bind(db, a, "1", true);
    expect((await get(db, page(a)))!.status).toBe(404);
    // Opt-in, one repo turns private.
    await setProjectPublicRuns(db, a.scope, true);
    expect((await get(db, page(a)))!.status).toBe(200);
    await bind(db, a, "2", false);
    expect((await get(db, page(a)))!.status).toBe(404);
    await setBindingRepoPublic(db, a.orgId, "9", `${a.slug}-2`, true);
    expect((await get(db, page(a)))!.status).toBe(200);
    // Opt out again.
    await setProjectPublicRuns(db, a.scope, false);
    expect((await get(db, page(a)))!.status).toBe(404);
  });

  test("opt-in with no bound repo is not public", async () => {
    const { db, a } = await seedWorld();
    await setProjectPublicRuns(db, a.scope, true);
    expect((await get(db, page(a)))!.status).toBe(404);
  });

  test("cross-tenant: a private project is unreachable, by its own path or another's", async () => {
    const { db, a, b } = await seedWorld();
    await addLog(db, b, "b-private-log-line\n");
    await bind(db, a, "1", true);
    await setProjectPublicRuns(db, a.scope, true);
    // B: opted in but its repo is private.
    await bind(db, b, "1", false);
    await setProjectPublicRuns(db, b.scope, true);
    const paths = [
      page(b), // its own path
      page(a, b.runId), // B's run under A's public path
      page(b, a.runId), // A's run under B's path
      `/public/${a.slug}/${b.projectSlug}/runs/${b.runId}`,
      `/public/nope/${a.projectSlug}/runs/${a.runId}`,
      `/public/${a.slug}/nope/runs/${a.runId}`,
      `/public/${a.slug}/${a.projectSlug}/runs/nope`,
    ];
    const bodies = new Set<string>();
    for (const p of paths) {
      const res = (await get(db, p))!;
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).not.toContain("b-private-log-line");
      bodies.add(body);
    }
    // Every refusal is the same body: nothing says what exists.
    expect(bodies.size).toBe(1);
    // Control: A's own run is readable, and shows none of B's data.
    const ok = await (await get(db, page(a)))!.text();
    expect(ok).not.toContain("b-private-log-line");
  });

  test("an org with a private-repo project is never listed, and other paths fall through", async () => {
    const { db } = await seedWorld();
    expect(await get(db, "/elsewhere")).toBeUndefined();
    expect((await get(db, "/public/"))!.status).toBe(404);
    expect((await get(db, "/public/o/p/runs"))!.status).toBe(404);
  });

  test("installation sync records visibility; unknown counts as private", async () => {
    const { db, org } = await setup();
    const f = fakeFacts();
    f.installations.set("100", inst("100"));
    f.repos.set("100", [
      { ...repo("1", "open"), private: false },
      { ...repo("2", "closed"), private: true },
      repo("3", "unknown"),
    ]);
    await syncInstallation(db, f.facts, "100");
    await addAll(db, org.id, f, "100");
    await syncInstallation(db, f.facts, "100");
    const rows = await db.run((h) => h.orm.select().from(schemaRepos()));
    const byRepo = Object.fromEntries(rows.map((r) => [r.repo, r.repoPublic]));
    expect(byRepo).toMatchObject({ open: 1, closed: 0, unknown: 0 });
  });
});

import * as schema from "../src/db/schema";
const schemaRepos = () => schema.projectRepos;
