// Release notes (#1109): the changelog section match, the 100,000 character limit on a request, the
// notes kept off the audit row, and the compat path's draft (ensureDraft).
import { describe, expect, test } from "bun:test";
import type { SafeFetch } from "@turntable/net";
import { chainedAudit, getReleaseRequest } from "../src/db";
import { dispatch, registry } from "../src/ops";
import { ensureDraft } from "../src/release/publish/github-release";
import { extractChangelogSection, MAX_RELEASE_NOTES, resolveNotes } from "../src/release/notes";
import { releaseNotesSourceSetting, settingsRegistry } from "../src/settings/definitions";
import { mintToken, seedWorld } from "./ops-helpers";

describe("extractChangelogSection", () => {
  const section = (text: string, tag: string) => extractChangelogSection(text, tag);

  test("a heading with a date matches, with or without the v", () => {
    expect(section("## v1.2.3 (2026-12-15)\n\nbody\n", "v1.2.3")).toBe("body");
    expect(section("## 1.2.3 (2026-12-15)\n\nbody\n", "v1.2.3")).toBe("body");
    expect(section("## v1.2.3\nbody", "v1.2.3")).toBe("body");
  });

  test("a longer version token does not match", () => {
    expect(section("## v1.2.30\n\nbody\n", "v1.2.3")).toBeUndefined();
    expect(section("## v1.2.3-beta.1\n\nbody\n", "v1.2.3")).toBeUndefined();
    expect(section("## v1.2.3rc\n\nbody\n", "v1.2.3")).toBeUndefined();
  });

  test("the body leaves out the heading and stops at the next ## heading, keeping ### ones", () => {
    const text = "## v1.2.3\n\n- a\n\n### Fixed\n\n- b\n\n## v1.2.2\n\n- old\n";
    expect(section(text, "v1.2.3")).toBe("- a\n\n### Fixed\n\n- b");
  });

  test("a section at the end of the file, and CRLF line ends", () => {
    expect(section("## v0.1.0\n\nold\n\n## v1.2.3\n\nlast\n", "v1.2.3")).toBe("last");
    expect(section("## v1.2.3\r\n\r\nwin\r\n## v1.2.2\r\n", "v1.2.3")).toBe("win");
  });

  test("a missing or empty section is undefined", () => {
    expect(section("## v2.0.0\n\nx\n", "v1.2.3")).toBeUndefined();
    expect(section("## v1.2.3\n\n## v1.2.2\n\nx", "v1.2.3")).toBeUndefined();
  });
});

describe("resolveNotes", () => {
  const base = { repo: "acme/web", sha: "a".repeat(40), tag: "v1.0.0", token: "t" };
  const changelog =
    (status: number, text = ""): SafeFetch =>
    async () =>
      new Response(text, { status });

  test("an unreadable changelog is no notes, never an error", async () => {
    const r = await resolveNotes({
      ...base,
      source: "changelog",
      requestNotes: null,
      fetch: changelog(500),
    });
    expect(r).toEqual({ body: undefined, fact: "changelog_section_missing" });
    const boom: SafeFetch = async () => {
      throw new Error("down");
    };
    expect(
      (await resolveNotes({ ...base, source: "changelog", requestNotes: null, fetch: boom })).fact,
    ).toBe("changelog_section_missing");
  });

  test("request source never reads the changelog", async () => {
    let calls = 0;
    const f: SafeFetch = async () => {
      calls += 1;
      return new Response("## v1.0.0\n\nx");
    };
    const r = await resolveNotes({ ...base, source: "request", requestNotes: null, fetch: f });
    expect(r).toEqual({ body: undefined, fact: "none" });
    expect(calls).toBe(0);
  });
});

describe("the setting", () => {
  test("release_notes_source is registered, per project, default request", () => {
    expect(settingsRegistry.get?.("release_notes_source") ?? releaseNotesSourceSetting).toBe(
      releaseNotesSourceSetting,
    );
    expect(releaseNotesSourceSetting).toMatchObject({
      key: "release_notes_source",
      scope: "project",
      default: "request",
      toml: "release_notes_source",
    });
  });
});

describe("request_release notes", () => {
  test("over the limit is a 400 and nothing is stored; at the limit it is kept whole, off the audit row", async () => {
    const { db, a } = await seedWorld();
    const relop = (await mintToken(db, a.scope, "release_operator")).secret;
    const call = (notes: string) =>
      dispatch({ registry, db }, { kind: "bearer", token: relop }, "request_release", {
        run_id: a.runId,
        tag: "v1.0.0",
        artifacts: ["x"],
        notes,
      });
    const over = await call("n".repeat(MAX_RELEASE_NOTES + 1));
    expect(over.ok).toBe(false);
    expect(JSON.stringify(over)).toContain("100000");

    const marker = "SECRET-NOTES-MARKER";
    const text = marker + "n".repeat(MAX_RELEASE_NOTES - marker.length);
    const ok = await call(text);
    expect(ok.ok).toBe(true);
    const id = (ok as { output: { id: string } }).output.id;
    expect((await getReleaseRequest(db, a.scope, id))!.notes).toBe(text);
    expect((ok as { output: { notes: string } }).output.notes).toBe(text);
    expect(JSON.stringify(await chainedAudit(db, a.orgId, 0, 500))).not.toContain(marker);
  });
});

describe("ensureDraft (the compat path)", () => {
  type Rel = { id: number; draft: boolean; tag_name: string; body: string | null };
  const harness = (existing?: Rel) => {
    let rel = existing;
    const calls: { method: string; path: string; body: unknown }[] = [];
    const f: SafeFetch = async (input, init) => {
      const u = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: u.pathname, body });
      if (method === "GET" && u.pathname.includes("/releases/tags/"))
        return new Response("{}", { status: 404 });
      if (method === "GET") return Response.json(rel ? [rel] : []);
      if (method === "POST") {
        rel = { id: 9, draft: true, tag_name: body.tag_name, body: body.body ?? null };
        return Response.json(rel, { status: 201 });
      }
      if (method === "PATCH") {
        rel = { ...rel!, body: body.body };
        return Response.json(rel);
      }
      return new Response("{}", { status: 404 });
    };
    return { f, calls, rel: () => rel };
  };
  const opts = (f: SafeFetch) => ({ api: "https://api.gh.test", fetch: f });

  test("a new draft is created with the notes as its body", async () => {
    const h = harness();
    expect(await ensureDraft("acme/web", "v1.0.0", "t", opts(h.f), "the notes")).toEqual({
      ok: true,
      id: 9,
    });
    expect(h.calls.find((c) => c.method === "POST")!.body).toMatchObject({ body: "the notes" });
  });

  test("an earlier draft with an empty body gets them; one with a body is left alone", async () => {
    const empty = harness({ id: 4, draft: true, tag_name: "v1.0.0", body: "" });
    await ensureDraft("acme/web", "v1.0.0", "t", opts(empty.f), "the notes");
    expect(empty.rel()!.body).toBe("the notes");

    const edited = harness({ id: 4, draft: true, tag_name: "v1.0.0", body: "mine" });
    await ensureDraft("acme/web", "v1.0.0", "t", opts(edited.f), "the notes");
    expect(edited.rel()!.body).toBe("mine");
    expect(edited.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("no notes: no body is sent", async () => {
    const h = harness();
    await ensureDraft("acme/web", "v1.0.0", "t", opts(h.f));
    expect("body" in (h.calls.find((c) => c.method === "POST")!.body as object)).toBe(false);
  });
});
