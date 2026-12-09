// #544: a release the lane signed is held as a draft until the pinned key's co-signatures arrive
// through an authenticated op; the lane verifies them, then publishes. Every key and signature
// here is made at runtime; nothing secret is in the repository.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tarDirectory } from "@turntable/act-runner";
import { eq } from "drizzle-orm";
import type { SafeFetch } from "@turntable/net";
import { clearFreeze, type Db } from "../src/db";
import * as s from "../src/db/schema";
import { dispatch, registry } from "../src/ops";
import { resetFailureThrottle } from "../src/audit/failures";
import { AttestationStore } from "../src/release/attest";
import { cosignKeyId } from "../src/release/cosign";
import { ReleaseLane, type ReleaseSigner } from "../src/release/lane";
import { tagIsOlder } from "../src/release/publish/github-release";
import type { PublishWiring } from "../src/release/publish/types";
import { putStoredSetting } from "../src/db/repos/settings";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";

const SHA = "a".repeat(40);
const sha256 = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const enc = (t: string): Uint8Array => new TextEncoder().encode(t);
const GH_TOKEN = ["gh", "write", "token", "1b7c"].join("_");

interface Pair {
  priv: KeyObject;
  pem: string;
}
const newPair = (): Pair => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { priv: privateKey, pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const sigOf = (p: Pair, bytes: Uint8Array): Uint8Array =>
  new Uint8Array(sign("sha256", bytes, { key: p.priv, dsaEncoding: "der" }));
const b64 = (u: Uint8Array): string => Buffer.from(u).toString("base64");

let db: Db;
let a: Tenant;
let attest: AttestationStore;
let blobs: Map<string, Uint8Array>;
let signed = 0;
let signCalls: { afterCosign?: boolean | undefined; cosignatures: string[] }[] = [];
let pair: Pair;
let lane: ReleaseLane;
let gh: {
  release?: {
    id: number;
    draft: boolean;
    assets: Map<number, { name: string; bytes: Uint8Array }>;
  };
  next: number;
};
let ghCalls = 0;
/** When set, the next GitHub publish call (the PATCH that makes the release public) fails once. */
let failPublishOnce = false;
let clock = 1_800_000_000_000;
/** The tag GitHub serves as "latest" (a newer published release), if any. */
let latestTag: string | undefined;
/** What the fake GitHub saw, in order: uploads, asset reads and the publish. */
let events: string[] = [];
let patchBody: Record<string, unknown> | undefined;
let npmVersions: Map<string, string>;
const tmp = mkdtempSync(join(tmpdir(), "tt-cosign-hold-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** An `npm pack` stand-in. */
async function tarball(): Promise<Uint8Array> {
  const d = mkdtempSync(join(tmp, "pkg-"));
  mkdirSync(join(d, "package"));
  writeFileSync(
    join(d, "package", "package.json"),
    JSON.stringify({ name: "@acme/web", version: "1.0.0" }),
  );
  return tarDirectory(d, ["package"]);
}

const signer: ReleaseSigner = {
  async signRelease(_scope, req) {
    // As the real service: one statement after co-signing per first statement.
    if (req.verified.afterCosign && signCalls.some((c) => c.afterCosign))
      return {
        ok: false,
        reason: "verification_mismatch",
        detail: "this statement was already co-signed",
      };
    signed += 1;
    signCalls.push({
      afterCosign: req.verified.afterCosign,
      cosignatures: (req.verified.cosignatures ?? []).map((c) => c.name),
    });
    return {
      ok: true,
      envelope: {
        payload: req.verified.afterCosign
          ? Buffer.from(
              JSON.stringify({
                subject: [
                  ...req.verified.subjects.map((x) => ({
                    name: x.name,
                    digest: { sha256: x.sha256 },
                  })),
                  ...(req.verified.cosignatures ?? []).map((c) => ({
                    name: c.name,
                    digest: { sha256: c.sha256 },
                    annotations: { cosign_key_id: c.keyId, cosign_key: c.key },
                  })),
                ],
              }),
            ).toString("base64")
          : "eA==",
        signatures: [{ keyid: "k1", sig: "eQ==" }],
      },
      keyid: "k1",
      subjects: req.verified.subjects.map((x) => ({ ...x })),
      ...(req.verified.cosignatures
        ? {
            cosignatures: req.verified.cosignatures.map((c) => ({
              name: c.name,
              sha256: c.sha256,
              annotations: { cosign_key_id: c.keyId, cosign_key: c.key },
            })),
          }
        : {}),
    };
  },
};

/** The kept statement as each outbound call saw it, once the second statement was signed. */
let keptDuringPublish: string[] = [];
const fakeFetch: SafeFetch = async (input, init) => {
  ghCalls += 1;
  if (signCalls.some((c) => c.afterCosign)) {
    const kept = attest.approvedRelease({ ...a.scope, runId: a.runId })?.envelope;
    keptDuringPublish.push(kept ? (JSON.parse(kept) as { payload: string }).payload : "none");
  }
  const u = new URL(String(input));
  const method = init?.method ?? "GET";
  const raw = init?.body;
  const text = typeof raw === "string" ? raw : "";
  const m =
    /^\/repos\/[^/]+\/[^/]+\/releases(?:\/tags\/([^/]+)|\/assets\/(\d+)|\/(\d+)\/assets|\/(\d+))?$/.exec(
      u.pathname,
    );
  const json = (st: number, b: unknown = {}) =>
    st === 204 ? new Response(null, { status: st }) : Response.json(b, { status: st });
  if (u.hostname === "registry.test") {
    if (method === "GET")
      return npmVersions.size === 0
        ? json(404)
        : json(200, {
            versions: Object.fromEntries(
              [...npmVersions].map(([v, i]) => [v, { dist: { integrity: i } }]),
            ),
          });
    if (method === "PUT") {
      const doc = JSON.parse(text) as { versions: Record<string, { dist: { integrity: string } }> };
      for (const [v, x] of Object.entries(doc.versions)) npmVersions.set(v, x.dist.integrity);
      return json(201);
    }
  }
  if (u.pathname.endsWith("/releases/latest") && method === "GET")
    return latestTag ? json(200, { tag_name: latestTag }) : json(404);
  if (!m) return json(404);
  const [, tagName, assetId, uploadFor, relId] = m;
  if (method === "GET" && tagName) {
    if (!gh.release) return json(404);
    return json(200, {
      id: gh.release.id,
      draft: gh.release.draft,
      assets: [...gh.release.assets].map(([id, x]) => ({ id, name: x.name })),
    });
  }
  if (method === "POST" && !tagName && !assetId && !uploadFor && !relId) {
    gh.release = { id: ++gh.next, draft: true, assets: new Map() };
    return json(201, { id: gh.release.id, draft: true, assets: [] });
  }
  if (method === "POST" && uploadFor) {
    events.push(`upload:${u.searchParams.get("name")}`);
    gh.release!.assets.set(++gh.next, {
      name: u.searchParams.get("name")!,
      bytes: raw as Uint8Array,
    });
    return json(201);
  }
  if (method === "GET" && assetId) {
    events.push("read");
    const x = gh.release?.assets.get(Number(assetId));
    return x ? new Response(x.bytes, { status: 200 }) : json(404);
  }
  if (method === "DELETE" && assetId) {
    gh.release?.assets.delete(Number(assetId));
    return json(204);
  }
  if (method === "PATCH" && relId) {
    if (failPublishOnce) {
      failPublishOnce = false;
      return json(500);
    }
    events.push("publish");
    patchBody = JSON.parse(text) as Record<string, unknown>;
    gh.release!.draft = (JSON.parse(text) as { draft: boolean }).draft;
    return json(200);
  }
  return json(404);
};

const wiring: PublishWiring = {
  credentials: {
    secret: async () => ["npm", "publish", "token", "77d1"].join("_"),
    githubToken: async () => GH_TOKEN,
  },
  npmRegistry: "https://registry.test",
  fetch: fakeFetch,
  githubApi: "https://api.gh.test",
  githubUploads: "https://up.gh.test",
};

/** A manifest document (the per-binary manifest check has its own tests, release-cosign-manifest). */
const manifestFor = (p: Pair, bin: Uint8Array): Uint8Array =>
  enc(JSON.stringify({ signing_key_id: cosignKeyId(p.pem), sha256: sha256(bin) }));

const BIN = enc("linux binary");

function configure(p: Pair, manifest = false): void {
  attest.setCosignKey(
    a.orgId,
    a.projectId,
    {
      name: "pinned",
      public_key_pem: p.pem,
      signs: "manifest.json",
      output_name: "manifest.json.sig",
      format: "detached-der-p256-sha256",
      ...(manifest ? { manifest: { shape: "binaries-map" } } : {}),
    },
    0,
  );
}

/** The lane's own `npm_waits_for_cosign` (#1042). The tests below were written for it off. */
const setWaits = (on: boolean): void => attest.setNpmWaitsForCosign(a.orgId, a.projectId, on, 0);

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  resetFailureThrottle();
  pair = newPair();
  blobs = new Map([
    ["cli-linux", BIN],
    ["manifest.json", manifestFor(pair, BIN)],
    ["web-1.0.0.tgz", await tarball()],
  ]);
  npmVersions = new Map();
  signed = 0;
  signCalls = [];
  keptDuringPublish = [];
  ghCalls = 0;
  failPublishOnce = false;
  clock = 1_800_000_000_000;
  latestTag = undefined;
  events = [];
  patchBody = undefined;
  gh = { next: 100 };
  attest = new AttestationStore(":memory:");
  attest.pinRepo(a.orgId, a.projectId, "acme/web", 0);
  setWaits(false);
  attest.setPublishTarget(
    a.orgId,
    a.projectId,
    "gh",
    {
      kind: "github-release",
      mode: "strict",
      assets: ["cli-linux", "manifest.json"],
      provenanceAsset: "provenance.intoto.json",
    },
    0,
  );
  attest.setPublishTarget(
    a.orgId,
    a.projectId,
    "npm",
    {
      kind: "npm",
      mode: "strict",
      package: "@acme/web",
      artifact: "web-1.0.0.tgz",
      tag: "latest",
      access: "public",
      secret: "NPM_TOKEN",
    },
    0,
  );
  lane = new ReleaseLane({
    db,
    forge: { tagCommit: async () => ({ found: true, sha: SHA }) },
    bytes: { read: async (_run, name) => blobs.get(name) },
    records: {
      async recorded(_scope, _run, names) {
        return names.flatMap((n) =>
          blobs.has(n) ? [{ name: n, sha256: sha256(blobs.get(n)!) }] : [],
        );
      },
    },
    attest,
    signer,
    publish: wiring,
    owner: "lane-1",
    now: () => clock,
  });
  await db.orm
    .update(s.runs)
    .set({ repo: "acme/web", ref: "refs/tags/v1.0.0", sha: SHA, status: "success" })
    .where(eq(s.runs.id, a.runId));
});
afterEach(async () => {
  await clearFreeze(db, a.scope).catch(() => {});
  attest.close();
});

const env = () => ({ registry, db });
let tok: string;
beforeEach(async () => {
  tok = (await mintToken(db, a.scope, "release_operator")).secret;
});
const call = (op: string, input: unknown) =>
  dispatch(env(), { kind: "bearer", token: tok }, op, input);

interface View {
  id: string;
  status: string;
  reason: string | null;
  awaiting_cosignatures?: { key: string; file: string; asset: string }[];
}

const idOf = (r: { ok: boolean; output?: unknown }): string => (r.output as { id: string }).id;
const ARTIFACTS = ["cli-linux", "manifest.json", "web-1.0.0.tgz"];

/** Asks the lane to sign and hold for the signatures; the lane runs it. */
async function hold(): Promise<View> {
  const made = await call("request_release", {
    run_id: a.runId,
    tag: "v1.0.0",
    artifacts: ARTIFACTS,
    await_cosignatures: true,
  });
  expect(made.ok).toBe(true);
  expect(await lane.processNext()).toBe(true);
  return status(idOf(made));
}
async function status(id: string): Promise<View> {
  const r = await call("get_release_request", { id });
  expect(r.ok).toBe(true);
  return (r.ok ? r.output : undefined) as View;
}
const asset = (sig: Uint8Array, name = "manifest.json.sig") => ({
  asset: name,
  signature_b64: b64(sig),
});
const submit = (id: string, signatures: { asset: string; signature_b64: string }[]) =>
  call("submit_release_cosignatures", { id, signatures });
const goodSig = (p = pair, bytes = blobs.get("manifest.json")!) => sigOf(p, bytes);
const heldAssets = () => [...(gh.release?.assets.values() ?? [])].map((x) => x.name).toSorted();
/** Submits, lets the lane work, returns the new request. */
async function submitAndRun(held: View, sig: Uint8Array) {
  const r = await submit(held.id, [asset(sig)]);
  expect(r.ok).toBe(true);
  expect(await lane.processNext()).toBe(true);
  return status(idOf(r));
}

describe("the release is held as a draft until the co-signatures arrive", () => {
  test("signed once, the draft carries the files and provenance, no signature, and is not public", async () => {
    configure(pair);
    const held = await hold();
    expect(held.status).toBe("signed");
    expect(signed).toBe(1);
    expect(gh.release?.draft).toBe(true);
    expect(heldAssets()).toEqual(["cli-linux", "manifest.json", "provenance.intoto.json"]);
    // status shows which .sig files are still missing
    expect(held.awaiting_cosignatures).toEqual([
      { key: "pinned", file: "manifest.json", asset: "manifest.json.sig" },
    ]);
  });

  test("npm is not blocked by the missing signatures", async () => {
    configure(pair);
    await hold();
    expect(npmVersions.size).toBe(1);
    expect(gh.release?.draft).toBe(true);
  });

  test("a second request to hold the same release is refused while one waits", async () => {
    configure(pair);
    await hold();
    const again = await call("request_release", {
      run_id: a.runId,
      tag: "v1.0.0",
      artifacts: ARTIFACTS,
      await_cosignatures: true,
    });
    expect(again.ok).toBe(true);
    await lane.processNext();
    const id = idOf(again);
    expect(await status(id)).toMatchObject({ status: "refused", reason: "cosign_hold_open" });
    expect(gh.release?.draft).toBe(true);
  });

  test("a request without signatures and without the flag holds by default when a key is pinned", async () => {
    configure(pair);
    const made = await call("request_release", {
      run_id: a.runId,
      tag: "v1.0.0",
      artifacts: ARTIFACTS,
    });
    expect(made.ok).toBe(true);
    await lane.processNext();
    const held = await status(idOf(made));
    expect(held.status).toBe("signed");
    expect(held.awaiting_cosignatures).toEqual([
      { key: "pinned", file: "manifest.json", asset: "manifest.json.sig" },
    ]);
    expect(gh.release?.draft).toBe(true);
    expect(heldAssets()).not.toContain("manifest.json.sig");
  });
});

describe("the signature upload op", () => {
  test("happy path: verified, uploaded next to its file, assets re-read, then published", async () => {
    configure(pair);
    const held = await hold();
    const sig = goodSig();
    const done = await submitAndRun(held, sig);
    expect(done).toMatchObject({ status: "signed" });
    // the first statement is signed before the signatures exist; the second, after them, binds
    // each accepted .sig as a subject (#593) and spends no approval
    expect(signCalls).toEqual([
      { cosignatures: [] },
      { afterCosign: true, cosignatures: ["manifest.json.sig"] },
    ]);
    expect(gh.release?.draft).toBe(false);
    // the first statement is replaced before anything is published, never visible to a publish
    expect(keptDuringPublish.length).toBeGreaterThan(0);
    expect(keptDuringPublish.every((p) => p !== "eA==" && p !== "none")).toBe(true);
    expect(heldAssets()).toEqual([
      "cli-linux",
      "manifest.json",
      "manifest.json.sig",
      "provenance.intoto.json",
    ]);
    const stored = [...gh.release!.assets.values()].find((x) => x.name === "manifest.json.sig")!;
    expect(Buffer.from(stored.bytes).equals(Buffer.from(sig))).toBe(true);
    // nothing is awaited any more, and npm was not published twice
    expect((await status(held.id)).awaiting_cosignatures).toEqual([]);
    expect(npmVersions.size).toBe(1);
  });

  test("a transient GitHub failure after the second statement is recovered by resubmitting, without a second statement", async () => {
    configure(pair);
    const held = await hold();
    const sig = goodSig();
    failPublishOnce = true;
    const first = await submitAndRun(held, sig);
    expect(first.status).toBe("signed");
    expect(gh.release?.draft).toBe(true);
    expect(signCalls.filter((c) => c.afterCosign)).toHaveLength(1);
    // the wait is not over: the same files again publish, and the signer is not asked again
    const again = await submitAndRun(held, sig);
    expect(again.status).toBe("signed");
    expect(gh.release?.draft).toBe(false);
    expect(signCalls.filter((c) => c.afterCosign)).toHaveLength(1);
    expect(heldAssets()).toContain("manifest.json.sig");
  });

  test("different signature bytes after a failed publish are named cosign_resubmit_mismatch", async () => {
    configure(pair);
    const held = await hold();
    // What a first attempt that verified, then failed to publish, leaves behind.
    const first = goodSig();
    attest.saveVerifiedCosignatures(
      { ...a.scope, runId: a.runId },
      [
        {
          name: "pinned",
          outputName: "manifest.json.sig",
          keyId: "k",
          signs: "manifest.json",
          signature: first,
        },
      ],
      Date.now(),
    );
    let second = goodSig();
    while (Buffer.from(second).equals(Buffer.from(first))) second = goodSig();
    const done = await submitAndRun(held, second);
    expect(done).toMatchObject({ status: "refused", reason: "cosign_resubmit_mismatch" });
    expect(gh.release?.draft).toBe(true);
    // the same bytes still go through
    expect((await submitAndRun(held, first)).status).toBe("signed");
  });

  test("a bad signature (another key) is refused and the draft stays", async () => {
    configure(pair);
    const held = await hold();
    const done = await submitAndRun(held, goodSig(newPair()));
    expect(done).toMatchObject({ status: "refused", reason: "signature_invalid" });
    expect(gh.release?.draft).toBe(true);
    expect(heldAssets()).not.toContain("manifest.json.sig");
    // still waiting, and a good signature can still follow
    expect((await status(held.id)).awaiting_cosignatures).toHaveLength(1);
    const ok = await submitAndRun(held, goodSig());
    expect(ok.status).toBe("signed");
    expect(gh.release?.draft).toBe(false);
  });

  test("a signature over other bytes is refused and the draft stays", async () => {
    configure(pair);
    const held = await hold();
    const done = await submitAndRun(held, goodSig(pair, enc("another manifest")));
    expect(done).toMatchObject({ status: "refused", reason: "signature_invalid" });
    expect(gh.release?.draft).toBe(true);
  });

  test("a non-DER encoding is refused", async () => {
    configure(pair);
    const held = await hold();
    const raw = new Uint8Array(
      sign("sha256", blobs.get("manifest.json")!, { key: pair.priv, dsaEncoding: "ieee-p1363" }),
    );
    const done = await submitAndRun(held, raw);
    expect(done.status).toBe("refused");
    expect(gh.release?.draft).toBe(true);
  });

  test("an unknown asset name is refused by the op and queues nothing", async () => {
    configure(pair);
    const held = await hold();
    const r = await submit(held.id, [asset(goodSig(), "other.sig")]);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.ok ? "" : r.error)).toContain("cosign_unknown_asset");
    expect(await lane.processNext()).toBe(false);
  });

  test("a missing signature keeps the draft: the op names what is missing", async () => {
    configure(pair);
    const held = await hold();
    const r = await call("submit_release_cosignatures", { id: held.id, signatures: [] });
    expect(r.ok).toBe(false);
    expect(await lane.processNext()).toBe(false);
    expect(gh.release?.draft).toBe(true);
    expect((await status(held.id)).awaiting_cosignatures).toHaveLength(1);
  });

  test("a request that was not held (no pinned key) cannot receive signatures", async () => {
    const made = await call("request_release", {
      run_id: a.runId,
      tag: "v1.0.0",
      artifacts: ARTIFACTS,
    });
    const id = idOf(made);
    await lane.processNext();
    const r = await submit(id, [asset(goodSig())]);
    expect(r.ok).toBe(false);
  });

  test("an operator without release_operator cannot submit", async () => {
    configure(pair);
    const held = await hold();
    const weak = (await mintToken(db, a.scope, "operator")).secret;
    const r = await dispatch(
      env(),
      { kind: "bearer", token: weak },
      "submit_release_cosignatures",
      { id: held.id, signatures: [asset(goodSig())] },
    );
    expect(r.ok).toBe(false);
    expect(await lane.processNext()).toBe(false);
  });

  test("a config change while waiting refuses and nothing goes public", async () => {
    configure(pair);
    const held = await hold();
    // the lane's configuration changes while the release waits: the first approval no longer stands
    attest.bumpConfigVersion();
    const done = await submitAndRun(held, goodSig());
    expect(done).toMatchObject({ status: "refused", reason: "config_changed" });
    expect(gh.release?.draft).toBe(true);
    expect(heldAssets()).not.toContain("manifest.json.sig");
  });
});

describe("the approval is judged again when the signatures arrive", () => {
  test("an approval that lapsed while waiting refuses: nothing goes public", async () => {
    configure(pair);
    const held = await hold();
    clock += 7 * 24 * 3_600_000; // the approval lives 6 hours
    const done = await submitAndRun(held, goodSig());
    expect(done).toMatchObject({ status: "refused", reason: "approval_expired" });
    expect(gh.release?.draft).toBe(true);
    expect(heldAssets()).not.toContain("manifest.json.sig");
  });

  test("a newer approved release of the project supersedes the held one: refused", async () => {
    configure(pair);
    const held = await hold();
    attest.approveRelease(
      { orgId: a.orgId, projectId: a.projectId, runId: "run-newer" },
      { repo: "acme/web", tag: "v1.1.0", sha: SHA, artifacts: ["cli-linux"] },
      clock + 1000,
    );
    const done = await submitAndRun(held, goodSig());
    expect(done).toMatchObject({ status: "refused", reason: "superseded" });
    expect(gh.release?.draft).toBe(true);
  });

  test("an older release is never made latest when a newer one is published", async () => {
    configure(pair);
    const held = await hold();
    latestTag = "v1.1.0";
    const done = await submitAndRun(held, goodSig());
    expect(done).toMatchObject({ status: "signed" });
    expect(gh.release?.draft).toBe(false);
    expect(patchBody).toMatchObject({ draft: false, make_latest: "false" });
  });

  test("a stale hold that a newer approval superseded is refused before it signs again", async () => {
    configure(pair);
    await hold();
    attest.bumpConfigVersion();
    attest.approveRelease(
      { orgId: a.orgId, projectId: a.projectId, runId: "run-newer" },
      { repo: "acme/web", tag: "v1.1.0", sha: SHA, artifacts: ["cli-linux"] },
      clock + 1000,
    );
    const before = signed;
    const again = await call("request_release", {
      run_id: a.runId,
      tag: "v1.0.0",
      artifacts: ARTIFACTS,
      await_cosignatures: true,
    });
    expect(await lane.processNext()).toBe(true);
    expect(await status(idOf(again))).toMatchObject({ status: "refused", reason: "superseded" });
    expect(signed).toBe(before);
  });

  test("pre-release tags compare by semver, not as strings", async () => {
    expect(tagIsOlder("v1.0.0-rc.2", "v1.0.0-rc.10")).toBe(true);
    expect(tagIsOlder("v1.0.0-rc.10", "v1.0.0-rc.2")).toBe(false);
    expect(tagIsOlder("v1.0.0-alpha", "v1.0.0-alpha.1")).toBe(true);
    expect(tagIsOlder("v1.0.0-1", "v1.0.0-alpha")).toBe(true);
    expect(tagIsOlder("v1.0.0-rc.1", "v1.0.0")).toBe(true);
    expect(tagIsOlder("v1.0.0", "v1.0.0-rc.1")).toBe(false);
    expect(tagIsOlder("v1.9.0", "v1.10.0")).toBe(true);
    expect(tagIsOlder("nightly", "v1.0.0")).toBe(false);
  });

  test("a tag equal to the latest one keeps GitHub's default for latest", async () => {
    configure(pair);
    const held = await hold();
    latestTag = "v1.0.0";
    await submitAndRun(held, goodSig());
    expect(patchBody).not.toHaveProperty("make_latest");
  });

  test("with no newer release the publish leaves GitHub's default for latest", async () => {
    configure(pair);
    const held = await hold();
    latestTag = "v0.9.0";
    await submitAndRun(held, goodSig());
    expect(gh.release?.draft).toBe(false);
    expect(patchBody).not.toHaveProperty("make_latest");
  });
});

describe("a configuration change while the release waits", () => {
  test("asking again re-approves and holds anew; the signatures then publish", async () => {
    configure(pair);
    const first = await hold();
    attest.bumpConfigVersion();
    // the old hold cannot complete...
    expect(await submitAndRun(first, goodSig())).toMatchObject({ reason: "config_changed" });
    // ...but the same run asks to be held again: re-signed, re-approved, the hold replaced
    const second = await hold();
    expect(second.status).toBe("signed");
    expect(second.awaiting_cosignatures?.map((x) => x.asset)).toEqual(["manifest.json.sig"]);
    expect(gh.release?.draft).toBe(true);
    // the first request no longer owns the wait
    expect((await status(first.id)).awaiting_cosignatures).toEqual([]);
    const done = await submitAndRun(second, goodSig());
    expect(done).toMatchObject({ status: "signed" });
    expect(gh.release?.draft).toBe(false);
    expect(heldAssets()).toContain("manifest.json.sig");
  });

  test("a hold whose approval is still valid is not replaced", async () => {
    configure(pair);
    await hold();
    const again = await call("request_release", {
      run_id: a.runId,
      tag: "v1.0.0",
      artifacts: ARTIFACTS,
      await_cosignatures: true,
    });
    expect(await lane.processNext()).toBe(true);
    expect(await status(idOf(again))).toMatchObject({
      status: "refused",
      reason: "cosign_hold_open",
    });
  });
});

describe("status does not cap at the first 500 requests", () => {
  test("a project with more than 500 earlier requests still shows and clears the wait", async () => {
    configure(pair);
    const made = await db.orm
      .insert(s.releaseRequests)
      .values(
        Array.from({ length: 505 }, (_, n) => ({
          id: `0000${String(n).padStart(6, "0")}`,
          orgId: a.orgId,
          projectId: a.projectId,
          runId: a.runId,
          tag: "v0.0.1",
          artifacts: "[]",
          dryRun: true,
          status: "refused",
          requestedBy: "test:x",
        })),
      )
      .returning({ id: s.releaseRequests.id });
    expect(made.length).toBe(505);
    const held = await hold();
    expect(held.awaiting_cosignatures?.length).toBe(1);
    const done = await submitAndRun(held, goodSig());
    expect(done).toMatchObject({ status: "signed" });
    expect((await status(held.id)).awaiting_cosignatures).toEqual([]);
  });
});

describe("signature names are checked before anything is published", () => {
  test("a signature asset that collides with the provenance is refused before npm and the draft", async () => {
    attest.setCosignKey(
      a.orgId,
      a.projectId,
      {
        name: "pinned",
        public_key_pem: pair.pem,
        signs: "manifest.json",
        output_name: "provenance.intoto.json",
        format: "detached-der-p256-sha256",
      },
      0,
    );
    const made = await call("request_release", {
      run_id: a.runId,
      tag: "v1.0.0",
      artifacts: ARTIFACTS,
      await_cosignatures: true,
    });
    expect(await lane.processNext()).toBe(true);
    expect(await status(idOf(made))).toMatchObject({ status: "refused" });
    expect(npmVersions.size).toBe(0);
    expect(gh.release).toBeUndefined();
    expect(signed).toBe(0);
  });
});

describe("the publish order", () => {
  test("signatures are uploaded, every asset is re-read, and only then the release goes public", async () => {
    configure(pair);
    const held = await hold();
    events = [];
    await submitAndRun(held, goodSig());
    const up = events.indexOf("upload:manifest.json.sig");
    const pub = events.indexOf("publish");
    expect(up).toBeGreaterThanOrEqual(0);
    expect(pub).toBe(events.length - 1);
    // all four assets are read back after the signature went up, before the publish
    const reads = events.slice(up + 1, pub).filter((e) => e === "read");
    expect(reads.length).toBe(4);
    expect(events.slice(up + 1, pub).every((e) => e === "read")).toBe(true);
  });
});

/** What the lane recorded for the npm target of v1.0.0: `state` or `state:reason`. */
const npmOf = async (_id?: string): Promise<string | undefined> => {
  const r = attest.publishState(
    { orgId: a.orgId, projectId: a.projectId, repo: "acme/web", tag: "v1.0.0" },
    "npm",
  );
  return r ? `${r.state}${r.detail ? `:${r.detail}` : ""}` : undefined;
};

describe("npm waits for the co-signatures (npm_waits_for_cosign, #1042)", () => {
  test("on: a held release publishes no npm in stage 1 and records it skipped", async () => {
    await setWaits(true);
    configure(pair);
    const held = await hold();
    expect(npmVersions.size).toBe(0);
    expect(gh.release?.draft).toBe(true);
    expect(await npmOf(held.id)).toBe("skipped:awaiting_cosignatures");
  });

  test("on: stage 2 publishes the GitHub release, then npm once", async () => {
    await setWaits(true);
    configure(pair);
    const held = await hold();
    events = [];
    const done = await submitAndRun(held, goodSig());
    expect(done.status).toBe("signed");
    expect(gh.release?.draft).toBe(false);
    expect(npmVersions.size).toBe(1);
    expect(await npmOf(done.id)).toBe("published");
    expect(npmVersions.size).toBe(1);
  });

  test("on: a failed GitHub publish in stage 2 leaves npm unpublished; the retry publishes it once", async () => {
    await setWaits(true);
    configure(pair);
    const held = await hold();
    const sig = goodSig();
    failPublishOnce = true;
    await submitAndRun(held, sig);
    expect(gh.release?.draft).toBe(true);
    expect(npmVersions.size).toBe(0);
    await submitAndRun(held, sig);
    expect(gh.release?.draft).toBe(false);
    expect(npmVersions.size).toBe(1);
    expect(await npmOf()).toBe("published");
  });

  for (const [name, arrange, reason] of [
    ["a bad key", async (h: View) => submitAndRun(h, goodSig(newPair())), "signature_invalid"],
    [
      "wrong bytes",
      async (h: View) => submitAndRun(h, goodSig(pair, enc("another manifest"))),
      "signature_invalid",
    ],
    [
      "config_changed",
      async (h: View) => {
        attest.bumpConfigVersion();
        return submitAndRun(h, goodSig());
      },
      "config_changed",
    ],
    [
      "approval_expired",
      async (h: View) => {
        clock += 7 * 24 * 3_600_000;
        return submitAndRun(h, goodSig());
      },
      "approval_expired",
    ],
    [
      "superseded",
      async (h: View) => {
        attest.approveRelease(
          { orgId: a.orgId, projectId: a.projectId, runId: "run-newer" },
          { repo: "acme/web", tag: "v1.1.0", sha: SHA, artifacts: ["cli-linux"] },
          clock + 1000,
        );
        return submitAndRun(h, goodSig());
      },
      "superseded",
    ],
  ] as const) {
    test(`on: a refused co-signature (${name}) leaves npm unpublished`, async () => {
      await setWaits(true);
      configure(pair);
      const held = await hold();
      const done = await arrange(held);
      expect(done).toMatchObject({ status: "refused", reason });
      expect(npmVersions.size).toBe(0);
      expect(gh.release?.draft).toBe(true);
    });
  }

  test("off: npm publishes in stage 1 as before", async () => {
    await setWaits(false);
    configure(pair);
    const held = await hold();
    expect(npmVersions.size).toBe(1);
    expect(gh.release?.draft).toBe(true);
    expect(await npmOf(held.id)).toBe("published");
  });

  test("the default is on: a lane that never set it waits", async () => {
    attest = new AttestationStore(":memory:");
    expect(attest.npmWaitsForCosign(a.orgId, a.projectId)).toBe(true);
  });

  test("a write in the main database cannot change what the lane does", async () => {
    // The lane's copy says on; the main database is made to say off in every way a compromised
    // server could (a project, an org and an instance row of the old setting's key).
    setWaits(true);
    const key = "npm_waits_for_cosign";
    await putStoredSetting(
      db,
      { kind: "project", id: a.projectId, orgId: a.orgId },
      key,
      false,
      "evil",
      0,
    );
    await putStoredSetting(db, { kind: "org", id: a.orgId, orgId: a.orgId }, key, false, "evil", 0);
    await putStoredSetting(
      db,
      { kind: "instance", id: "instance", orgId: null },
      key,
      false,
      "evil",
      0,
    );
    configure(pair);
    const held = await hold();
    expect(npmVersions.size).toBe(0);
    expect(await npmOf(held.id)).toBe("skipped:awaiting_cosignatures");
  });

  test("the lane's copy off is what lets npm publish, whatever the main database says", async () => {
    setWaits(false);
    await putStoredSetting(
      db,
      { kind: "project", id: a.projectId, orgId: a.orgId },
      "npm_waits_for_cosign",
      true,
      "x",
      0,
    );
    configure(pair);
    await hold();
    expect(npmVersions.size).toBe(1);
  });

  test("changing it bumps the lane's config version", () => {
    const v = attest.configVersion();
    setWaits(true);
    expect(attest.configVersion()).toBe(v + 1);
  });
});
