// The public run page (#736): reachable without sign-in only for an opted-in project whose bound
// repos are all public, logs redacted, and no private project reachable across tenants.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "bun:test";
import { addLog, seedWorld, type Tenant } from "./ops-helpers";
import {
  bindRepo,
  unbindRepo,
  setBindingRepoPublic,
  setProjectPublicRuns,
  upsertStep,
  type Db,
} from "../src/db";
import * as schema from "../src/db/schema";
import { syncInstallation } from "../src/github/installations";
import { createPublicRuns } from "../src/public-runs";
import { addAll, fakeFacts, inst, repo, setup } from "./github-helpers";

// What GitHub says right now, by forge repo id. A missing id is unknown; `boom` makes it throw.
const live = new Map<string, boolean>();
let boom = false;
const facts = {
  async isRepoPublic(_inst: string, id: string): Promise<boolean> {
    if (boom) throw new Error("github down");
    return live.get(id) ?? false;
  },
};
const get = (db: Db, path: string, peer?: string): Promise<Response | undefined> =>
  createPublicRuns({ db, facts }).handle(new Request(`http://x${path}`), peer);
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
  live.set(`${t.slug}-${n}`, isPublic);
  // The tenant's run is a run of this repo.
  await db.run((h) =>
    h.orm
      .update(schema.runs)
      .set({ repo: `${t.slug}/r${n}`.toLowerCase(), local: false })
      .where(eq(schema.runs.id, t.runId)),
  );
}

beforeEach(() => {
  live.clear();
  boom = false;
});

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

  test("a try run (#737) is never shown on the public page", async () => {
    const { db, a } = await seedWorld();
    await addLog(db, a, "from the unreviewed patch\n");
    await bind(db, a, "1", true);
    await setProjectPublicRuns(db, a.scope, true);
    expect((await get(db, page(a)))!.status).toBe(200);
    const plan = JSON.stringify({ tryPatch: { patch: "p", approvalExempt: true } });
    await db.run((h) => h.orm.update(schema.runs).set({ plan }).where(eq(schema.runs.id, a.runId)));
    const res = (await get(db, page(a)))!;
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("unreviewed patch");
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
    live.set(`${a.slug}-2`, true);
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

  test("a run of a repo no longer bound is not shown, nor a run with no repo or a local run", async () => {
    const { db, a } = await seedWorld();
    await addLog(db, a, "old-private-log-line\n");
    await bind(db, a, "1", false);
    await setProjectPublicRuns(db, a.scope, true);
    const [old] = await db.run((h) => h.orm.select().from(schema.projectRepos));
    await unbindRepo(db, a.scope, old!.id);
    // A public repo is bound afterwards; the old private repo's run must stay hidden.
    await bind(db, a, "2", true);
    await db.run((h) =>
      h.orm
        .update(schema.runs)
        .set({ repo: `${a.slug}/r1` })
        .where(eq(schema.runs.id, a.runId)),
    );
    let res = (await get(db, page(a)))!;
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("old-private-log-line");
    // No repo recorded (a run from before the column).
    await db.run((h) =>
      h.orm.update(schema.runs).set({ repo: null }).where(eq(schema.runs.id, a.runId)),
    );
    expect((await get(db, page(a)))!.status).toBe(404);
    // Matching repo but local.
    await db.run((h) =>
      h.orm
        .update(schema.runs)
        .set({ repo: `${a.slug}/r2`, local: true })
        .where(eq(schema.runs.id, a.runId)),
    );
    expect((await get(db, page(a)))!.status).toBe(404);
    // Control: matching repo, not local.
    await db.run((h) =>
      h.orm.update(schema.runs).set({ local: false }).where(eq(schema.runs.id, a.runId)),
    );
    res = (await get(db, page(a)))!;
    expect(res.status).toBe(200);
  });

  test("fails closed when GitHub says private, errors, or cannot be asked", async () => {
    const { db, a } = await seedWorld();
    await bind(db, a, "1", true);
    await setProjectPublicRuns(db, a.scope, true);
    expect((await get(db, page(a)))!.status).toBe(200);
    // Made private on GitHub, with the stored flag still stale at public: hidden at once once
    // the cached answer expires. A fresh handler (cold cache) sees it immediately.
    live.set(`${a.slug}-1`, false);
    expect((await get(db, page(a)))!.status).toBe(404);
    // An unknown repo id and a GitHub error are both private.
    live.delete(`${a.slug}-1`);
    expect((await get(db, page(a)))!.status).toBe(404);
    live.set(`${a.slug}-1`, true);
    boom = true;
    expect((await get(db, page(a)))!.status).toBe(404);
    boom = false;
    // No facts at all (no GitHub App): nothing is shown.
    const bare = await createPublicRuns({ db }).handle(new Request(`http://x${page(a)}`));
    expect(bare!.status).toBe(404);
  });

  test("a cached public answer expires, then a flip to private hides the page", async () => {
    const { db, a } = await seedWorld();
    await bind(db, a, "1", true);
    await setProjectPublicRuns(db, a.scope, true);
    let t = 1_000_000;
    const h = createPublicRuns({ db, facts, now: () => t });
    const hit = (): Promise<Response | undefined> => h.handle(new Request(`http://x${page(a)}`));
    expect((await hit())!.status).toBe(200);
    live.set(`${a.slug}-1`, false);
    t += 61_000;
    expect((await hit())!.status).toBe(404);
  });

  test("rate limited per client", async () => {
    const { db, a } = await seedWorld();
    const h = createPublicRuns({ db, facts });
    const hit = (peer: string): Promise<Response | undefined> =>
      h.handle(new Request(`http://x${page(a)}`), peer);
    for (let i = 0; i < 60; i += 1) expect((await hit("1.1.1.1"))!.status).toBe(404);
    expect((await hit("1.1.1.1"))!.status).toBe(429);
    expect((await hit("2.2.2.2"))!.status).toBe(404);
  });

  test("the title is escaped once", async () => {
    const { db, a } = await seedWorld();
    await bind(db, a, "1", true);
    await setProjectPublicRuns(db, a.scope, true);
    await db.run((h) =>
      h.orm.update(schema.runs).set({ runName: "A & B" }).where(eq(schema.runs.id, a.runId)),
    );
    const html = await (await get(db, page(a)))!.text();
    expect(html).toContain("A &amp; B");
    expect(html).not.toContain("A &amp;amp; B");
  });

  test("a binding made by add_project is marked public at once", async () => {
    const { db, org } = await setup();
    const f = fakeFacts();
    f.installations.set("100", inst("100"));
    f.repos.set("100", [{ ...repo("1", "open"), private: false }]);
    await syncInstallation(db, f.facts, "100");
    await addAll(db, org.id, f, "100");
    const rows = await db.run((h) => h.orm.select().from(schema.projectRepos));
    expect(rows.map((r) => r.repoPublic)).toEqual([1]);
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

const schemaRepos = () => schema.projectRepos;
