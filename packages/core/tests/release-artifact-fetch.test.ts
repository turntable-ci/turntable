// Artifact bytes across services (#352): the main side's token-gated endpoint, the lane's HTTP
// source for the same bytes, and the release role's configuration for choosing one or the other.
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsArtifactStore } from "../src/artifacts/store";
import { artifactFetchHandler, fetchTokenHash, httpArtifacts } from "../src/release/artifact-fetch";
import { releaseConfigFromEnv, releaseEnvPresent } from "../src/roles";

const tmp = mkdtempSync(join(tmpdir(), "tt-fetch-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const token = randomBytes(24).toString("hex");
const RUN = "01RUNABC";

mkdirSync(join(tmp, "a", RUN), { recursive: true });
writeFileSync(join(tmp, "a", RUN, "cli-linux"), "binary-bytes");
const blobs = new FsArtifactStore(join(tmp, "a"));
const handler = artifactFetchHandler({ tokenSha256: fetchTokenHash(token), blobs });

const serve = (h: (req: Request) => Promise<Response | undefined> | Response) =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => (await h(req)) ?? new Response("nope", { status: 404 }),
  });

describe("the main service's fetch endpoint", () => {
  test("needs the right token, and only ever reads", async () => {
    const path = `http://x/_release/artifacts/${RUN}/cli-linux`;
    const call = (init: RequestInit) => handler.handle(new Request(path, init));
    expect((await call({}))!.status).toBe(401);
    expect((await call({ headers: { authorization: "Bearer nope" } }))!.status).toBe(401);
    expect((await call({ headers: { authorization: `Basic ${token}` } }))!.status).toBe(401);
    // a bad token is refused the same way whether or not the artifact exists
    const missing = new Request(`http://x/_release/artifacts/${RUN}/none`, {
      headers: { authorization: "Bearer nope" },
    });
    expect((await handler.handle(missing))!.status).toBe(401);
    expect(
      (await call({ method: "POST", headers: { authorization: `Bearer ${token}` } }))!.status,
    ).toBe(405);
    const ok = (await call({ headers: { authorization: `Bearer ${token}` } }))!;
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("binary-bytes");
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });

  test("answers nothing outside its prefix, and refuses a path that is not one run and one name", async () => {
    expect(await handler.handle(new Request("http://x/api/v1/orgs"))).toBeUndefined();
    const auth = { authorization: `Bearer ${token}` };
    for (const p of [`${RUN}/..%2Fx`, `${RUN}/a/b`, `${RUN}`, `..%2F${RUN}/cli-linux`, `${RUN}/`]) {
      const res = await handler.handle(
        new Request(`http://x/_release/artifacts/${p}`, { headers: auth }),
      );
      expect(res!.status, p).toBe(404);
    }
  });

  test("the main service is configured with a hash, not a token", () => {
    expect(() => artifactFetchHandler({ tokenSha256: token, blobs })).toThrow(/64 hex/);
    expect(fetchTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(fetchTokenHash(token)).not.toContain(token);
  });
});

describe("the lane's HTTP source", () => {
  test("reads the bytes the endpoint serves", async () => {
    const s = serve((r) => handler.handle(r));
    try {
      const src = httpArtifacts({ baseUrl: `http://127.0.0.1:${s.port}`, token });
      const got = await src.read(RUN, "cli-linux");
      expect(new TextDecoder().decode(got)).toBe("binary-bytes");
      expect(await src.read(RUN, "missing")).toBeUndefined();
      expect(await src.read(RUN, "../x")).toBeUndefined();
      const wrong = httpArtifacts({ baseUrl: `http://127.0.0.1:${s.port}`, token: "x".repeat(40) });
      expect(await wrong.read(RUN, "cli-linux")).toBeUndefined();
    } finally {
      void s.stop(true);
    }
  });

  test("never follows a redirect, so the token goes only where the URL named", async () => {
    let leaked = false;
    const elsewhere = serve((r) => {
      if (r.headers.get("authorization")) leaked = true;
      return new Response("stolen");
    });
    const s = serve(() => Response.redirect(`http://127.0.0.1:${elsewhere.port}/x`, 302));
    try {
      const src = httpArtifacts({ baseUrl: `http://127.0.0.1:${s.port}`, token });
      expect(await src.read(RUN, "cli-linux")).toBeUndefined();
      expect(leaked).toBe(false);
    } finally {
      void s.stop(true);
      void elsewhere.stop(true);
    }
  });

  test("refuses a body over the cap, declared or not", async () => {
    const s = serve(() => new Response("0123456789"));
    try {
      const src = httpArtifacts({ baseUrl: `http://127.0.0.1:${s.port}`, token, maxBytes: 5 });
      expect(await src.read(RUN, "cli-linux")).toBeUndefined();
    } finally {
      void s.stop(true);
    }
  });

  test("insists on https except on a private network, no credentials in the URL and a long token", () => {
    expect(() => httpArtifacts({ baseUrl: "http://ci.example.com", token })).toThrow(/https/);
    expect(() => httpArtifacts({ baseUrl: "https://u:p@ci.example.com", token })).toThrow(
      /credentials/,
    );
    expect(() => httpArtifacts({ baseUrl: "https://ci.example.com", token: "short" })).toThrow(
      /32/,
    );
    expect(() => httpArtifacts({ baseUrl: "https://ci.example.com", token })).not.toThrow();
    expect(() =>
      httpArtifacts({ baseUrl: "http://main.railway.internal:8080", token }),
    ).not.toThrow();
    expect(() => httpArtifacts({ baseUrl: "http://localhost:8080", token })).not.toThrow();
  });
});

describe("the release role's artifact configuration", () => {
  const base = {
    TURNTABLE_RELEASE_MASTER_KEY_FILE: "/k",
    TURNTABLE_RELEASE_DATA_DIR: "/d",
    TURNTABLE_RELEASE_GITHUB_TOKEN: "t",
    TURNTABLE_RELEASE_BUILDER_ID: "https://ci.example.com",
  };

  test("takes a directory or a URL with a token, never both and never neither", () => {
    expect(releaseConfigFromEnv({ ...base, TURNTABLE_RELEASE_ARTIFACT_DIR: "/a" })).toMatchObject({
      artifactDir: "/a",
    });
    const env: Record<string, string | undefined> = {
      ...base,
      TURNTABLE_RELEASE_ARTIFACT_URL: "https://main.example.com",
      TURNTABLE_RELEASE_ARTIFACT_TOKEN: token,
    };
    const cfg = releaseConfigFromEnv(env);
    expect(cfg).toMatchObject({ artifactUrl: "https://main.example.com", artifactToken: token });
    expect(cfg.artifactDir).toBeUndefined();
    // the token is read once and removed from the environment
    expect(env.TURNTABLE_RELEASE_ARTIFACT_TOKEN).toBeUndefined();

    expect(() => releaseConfigFromEnv({ ...base })).toThrow(
      /ARTIFACT_DIR or TURNTABLE_RELEASE_ARTIFACT_URL/,
    );
    expect(() =>
      releaseConfigFromEnv({
        ...base,
        TURNTABLE_RELEASE_ARTIFACT_DIR: "/a",
        TURNTABLE_RELEASE_ARTIFACT_URL: "https://m",
      }),
    ).toThrow(/both set/);
    expect(() =>
      releaseConfigFromEnv({ ...base, TURNTABLE_RELEASE_ARTIFACT_URL: "https://m" }),
    ).toThrow(/ARTIFACT_TOKEN/);
    expect(() =>
      releaseConfigFromEnv({
        ...base,
        TURNTABLE_RELEASE_ARTIFACT_DIR: "/a",
        TURNTABLE_RELEASE_ARTIFACT_TOKEN: token,
      }),
    ).toThrow(/without TURNTABLE_RELEASE_ARTIFACT_URL/);
  });

  test("the token can come from a file", () => {
    const f = join(tmp, "token");
    writeFileSync(f, `${token}\n`);
    expect(
      releaseConfigFromEnv({
        ...base,
        TURNTABLE_RELEASE_ARTIFACT_URL: "https://m",
        TURNTABLE_RELEASE_ARTIFACT_TOKEN_FILE: f,
      }).artifactToken,
    ).toBe(token);
  });

  test("a main process counts the fetch variables as the lane's and holds none of them", () => {
    expect(
      releaseEnvPresent({
        TURNTABLE_RELEASE_ARTIFACT_URL: "x",
        TURNTABLE_RELEASE_ARTIFACT_TOKEN: "y",
        TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256: "z",
      }),
    ).toEqual(["TURNTABLE_RELEASE_ARTIFACT_URL", "TURNTABLE_RELEASE_ARTIFACT_TOKEN"]);
  });
});
