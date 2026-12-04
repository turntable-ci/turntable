// The release lane on its own database role (#352): the main role enqueues, the release role signs,
// the statement verifies against the lane's key, and the main role can neither take a signature
// nor write one. PGlite (a role per call) and a real server (a role per connection) both run it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSigner, verifyEnvelope } from "@turntable/signer";
import { sql } from "drizzle-orm";
import { getReleaseRequest, type Db } from "../src/db";
import { checkMainSplit } from "../src/doctor/split";
import { readerOf } from "../src/doctor/real";
import type { DoctorInputs } from "../src/doctor/types";
import { FsArtifactStore } from "../src/artifacts/store";
import { dispatch, registry } from "../src/ops";
import { artifactFetchHandler, fetchTokenHash } from "../src/release/artifact-fetch";
import { releaseEnvPresent } from "../src/roles";
import { pinnedApprovalTrust } from "../src/release/approver-trust";
import { AttestationStore } from "../src/release/attest";
import { dirArtifacts } from "../src/release/artifacts";
import { fileKeyVault } from "../src/release/key-vault";
import { ReleaseLane } from "../src/release/lane";
import { keysDir, signingWiring } from "../src/release/serve";
import { builtinKeyRef } from "../src/signing";
import { onPostgres } from "./pg-mode";
import { rawExec, rawRows } from "./ops-helpers";
import { splitDb, type SplitDb } from "./helpers/split-db";
import {
  seedSplitWorld,
  SPLIT_ARTIFACT,
  SPLIT_BYTES,
  SPLIT_SHA,
  SPLIT_TAG,
  type SplitWorld,
} from "./helpers/split-seed";

const MAIN = join(import.meta.dir, "../src/main.ts");
const WORKER = join(import.meta.dir, "helpers/release-lane-worker.ts");
const d = onPostgres ? describe : describe.skip;

d("the split deploy's database roles", () => {
  let split: SplitDb;
  let world: SplitWorld;
  let attest: AttestationStore;
  const tmp = mkdtempSync(join(tmpdir(), "tt-split-"));
  const laneDir = join(tmp, "lane");

  beforeAll(async () => {
    split = await splitDb();
    attest = new AttestationStore(join(laneDir, "attested.db"));
    world = await seedSplitWorld(split.owner, attest);
  });
  afterAll(async () => {
    attest.close();
    await split.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const refused = async (role: "main" | "release", text: string): Promise<string> =>
    split.as(role, async (db) => {
      try {
        // a savepoint-free probe: a failed statement outside a transaction leaves nothing behind
        await rawExec(db.orm, sql.raw(text));
      } catch (e) {
        const cause = (e as { cause?: { message?: string } }).cause?.message ?? String(e);
        return cause;
      }
      return "allowed";
    });

  test("main enqueues, the lane signs, and the statement verifies with the lane's key", async () => {
    // the lane's own key and volume: nothing of it is reachable from the main role or its process
    const masterKey = randomBytes(32);
    const local = new LocalSigner(fileKeyVault(keysDir(laneDir), masterKey));
    const ref = builtinKeyRef(world.orgId, "release");
    await local.ensureKey(ref);
    const publicKeyPem = (await local.publicKey(ref)).publicKeyPem;
    const artifactDir = join(tmp, "artifacts");
    await Bun.write(join(artifactDir, world.runId, SPLIT_ARTIFACT), SPLIT_BYTES);

    // 1. the main role asks, through the same op a pipeline uses
    const requested = await split.as("main", (db) =>
      dispatch(
        { registry, db, releaseConfig: world.laneVersion },
        { kind: "bearer", token: world.releaseToken },
        "request_release",
        {
          run_id: world.runId,
          tag: SPLIT_TAG,
          artifacts: [SPLIT_ARTIFACT],
          project: "web",
        },
      ),
    );
    if (!requested.ok) throw new Error(`request_release: ${requested.error.message}`);
    const id = (requested.output as { id: string }).id;

    // 2. the release role claims it, checks it against the forge and the bytes, signs it
    const processed = await split.as("release", async (db) => {
      const wired = await signingWiring({
        db,
        approvalTrust: pinnedApprovalTrust(attest),
        masterKey,
        dataDir: laneDir,
        builderId: "https://ci.example.test",
      });
      const lane = new ReleaseLane({
        db,
        forge: {
          async tagCommit() {
            return { found: true, sha: SPLIT_SHA };
          },
        },
        bytes: dirArtifacts(artifactDir),
        records: wired.records,
        attest,
        signer: wired.signer,
        owner: "split-lane",
      });
      return lane.processNext();
    });
    expect(processed).toBe(true);

    // 3. the main role reads the outcome and the statement verifies
    const row = await split.as("main", (db) => getReleaseRequest(db, world.scope, id));
    expect(row).toMatchObject({ status: "signed", claimedBy: "split-lane" });
    const result = JSON.parse(row!.result!) as { envelope: unknown; keyid: string };
    expect(verifyEnvelope(result.envelope, publicKeyPem)).toMatchObject({ ok: true });
    // the main process never held the key: it is sealed under a master key it was not given
    expect(JSON.stringify(row)).not.toContain(masterKey.toString("base64"));
  });

  test("the main role cannot write a request's outcome or spend an approval", async () => {
    for (const text of [
      `update release_requests set status = 'signed'`,
      `update release_requests set result = '{}'`,
      `insert into release_requests (id, org_id, project_id, run_id, tag, artifacts, requested_by, status) values ('x', 'o', 'p', 'r', 't', '[]', 'u', 'signed')`,
      `update approval_records set spent_at = 1`,
      `delete from approval_records`,
    ]) {
      expect(await refused("main", text)).toMatch(/permission denied|row-level security/i);
    }
  });

  test("the main role may enqueue and read, nothing else on the request table", async () => {
    const out = await refused(
      "main",
      `insert into release_requests (id, org_id, project_id, run_id, tag, artifacts, requested_by) values ('probe-1', '${world.orgId}', '${world.projectId}', '${world.runId}', 't', '[]', 'u')`,
    );
    expect(out).toBe("allowed");
    expect(await refused("main", `select count(*) from release_requests`)).toBe("allowed");
  });

  test("the release role cannot read the control plane's sessions, tokens, logs or users", async () => {
    for (const t of [
      "web_sessions",
      "api_tokens",
      "users",
      "log_chunks",
      "events",
      "secrets",
      "instance_tokens",
      "oauth_grants",
      "github_installations",
    ]) {
      expect(await refused("release", `select 1 from ${t} limit 1`)).toMatch(/permission denied/i);
    }
  });

  test("the release role cannot rewrite what it checks a request against", async () => {
    for (const text of [
      `update runs set ref = 'refs/tags/v9'`,
      `update artifacts set sha256 = 'x'`,
      `delete from artifacts`,
      `insert into approval_records (id) values ('x')`,
      `update approval_policies set required = 0`,
      `delete from audit_log`,
      `update audit_log set op = 'x'`,
    ]) {
      expect(await refused("release", text)).toMatch(/permission denied/i);
    }
  });

  test("doctor tells the limited roles from an owner", async () => {
    const probe = (db: Db) =>
      checkMainSplit({
        env: { TURNTABLE_PG_MIGRATE: "0" },
        dataDir: join(tmp, "nowhere"),
        fs: { stat: () => undefined, writable: () => false, read: () => undefined },
        db: readerOf(db),
      } as unknown as DoctorInputs);
    const asMain = await split.as("main", probe);
    expect(asMain.find((c) => c.id === "main_db_role")).toMatchObject({ status: "pass" });
    const asRelease = await split.as("release", probe);
    expect(
      asRelease.find((c) => c.id === "release_db_role" || c.id === "main_db_role"),
    ).toMatchObject({ status: "pass" });
    const asOwner = await probe(split.owner);
    expect(asOwner.find((c) => c.id === "main_db_role")).toMatchObject({ status: "warn" });
  });

  test("the release role sees and changes only the vault rows that grant the release class", async () => {
    const ins = (id: string, classes: string, extra = "") =>
      `insert into vault_secrets (id, org_id, name, scope_key, trust_classes, destinations, created_by, created_at, updated_at, current_version) values ('${id}', '${world.orgId}', '${id}', '${id}', '${classes}', '[]', 'test', 1, 1, 1)${extra}`;
    // the owner (the main role's stand-in for what the control plane writes) plants one of each
    await rawExec(split.owner.orm, sql.raw(ins("rls-main", '["protected"]')));
    await rawExec(split.owner.orm, sql.raw(ins("rls-rel", '["release"]')));
    const seen = (await split.as("release", async (db) =>
      rawRows<{ id: string }>(
        db.orm,
        sql.raw(`select id from vault_secrets where id like 'rls-%' order by id`),
      ),
    )) as { id: string }[];
    expect(seen.map((r) => r.id)).toEqual(["rls-rel"]);
    // it cannot rewrite, delete or add a secret of another class
    expect(
      await refused(
        "release",
        `update vault_secrets set destinations = '["evil"]' where id = 'rls-main'`,
      ),
    ).toBe("allowed");
    const [row] = await rawRows<{ destinations: string }>(
      split.owner.orm,
      sql.raw(`select destinations from vault_secrets where id = 'rls-main'`),
    );
    expect(row!.destinations).toBe("[]");
    expect(await refused("release", ins("rls-new", '["protected"]'))).toMatch(
      /row-level security/i,
    );
    // its own class it can write
    expect(await refused("release", ins("rls-rel2", '["release"]'))).toBe("allowed");
    // the main role keeps full access
    const main = (await split.as("main", async (db) =>
      rawRows<{ id: string }>(
        db.orm,
        sql.raw(`select id from vault_secrets where id like 'rls-%'`),
      ),
    )) as { id: string }[];
    expect(main.length).toBe(3);
  });

  test("neither role can create a table, change a grant or become the owner", async () => {
    for (const role of ["main", "release"] as const) {
      expect(await refused(role, `create table sneaky (x int)`)).toMatch(/permission denied/i);
      expect(
        await refused(role, `alter table release_requests disable row level security`),
      ).toMatch(/must be owner|permission denied/i);
      // a grant by a role that holds no grant option changes nothing
      await refused(role, `grant update on approval_records to ${split.roles[role]}`);
    }
    const [first] = await rawRows<{ m: boolean; r: boolean }>(
      split.owner.orm,
      sql.raw(
        `select has_table_privilege('${split.roles.main}', 'approval_records', 'update') as m, has_table_privilege('${split.roles.release}', 'users', 'select') as r`,
      ),
    );
    expect(first).toEqual({ m: false, r: false });
  });
});

// A real server only: the lane is a separate process with its own login, its own volume and its own
// key, and the bytes reach it over HTTP from what stands in for the main service's artifact store.
const server = process.env.TURNTABLE_TEST_DB?.startsWith("postgres") ? describe : describe.skip;

server("the release service as a separate process", () => {
  let split: SplitDb;
  let world: SplitWorld;
  let store: ReturnType<typeof Bun.serve> | undefined;
  let worker: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  const tmp = mkdtempSync(join(tmpdir(), "tt-split-proc-"));
  const laneDir = join(tmp, "lane-volume");
  const mainVolume = join(tmp, "main-volume");
  const token = randomBytes(24).toString("hex");
  const masterKey = randomBytes(32).toString("base64");

  afterAll(async () => {
    worker?.kill();
    await worker?.exited;
    void store?.stop(true);
    await split?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("main enqueues, a separate release process signs, and the statement verifies", async () => {
    split = await splitDb();
    const urls = split.urls!;
    const attest = new AttestationStore(join(laneDir, "attested.db"));
    world = await seedSplitWorld(split.owner, attest);
    attest.close();

    // the main service's volume holds the artifact bytes; the lane's volume has no copy of them
    const blobs = new FsArtifactStore(join(mainVolume, "artifacts"));
    await Bun.write(join(mainVolume, "artifacts", world.runId, SPLIT_ARTIFACT), SPLIT_BYTES);
    store = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) =>
        (await artifactFetchHandler({ tokenSha256: fetchTokenHash(token), blobs }).handle(req)) ??
        new Response("nope", { status: 404 }),
    });

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      TURNTABLE_ALLOW_ROOT: "1",
      TURNTABLE_DATABASE_URL: urls.release,
      TURNTABLE_RELEASE_MASTER_KEY: masterKey,
      TURNTABLE_RELEASE_DATA_DIR: laneDir,
      TURNTABLE_RELEASE_GITHUB_TOKEN: "unused-forge-token",
      TURNTABLE_RELEASE_ARTIFACT_URL: `http://127.0.0.1:${store.port}`,
      TURNTABLE_RELEASE_ARTIFACT_TOKEN: token,
      TURNTABLE_RELEASE_BUILDER_ID: "https://ci.example.test",
      TURNTABLE_RELEASE_POLL_MS: "100",
      TT_STUB_TAG_SHA: SPLIT_SHA,
      TT_LANE_DATA_DIR: laneDir,
    };

    // the key is generated in the release process's own environment, on its own volume
    const init = Bun.spawn(
      [
        "bun",
        "run",
        MAIN,
        "release",
        "init-key",
        "--org",
        world.orgSlug,
        "--name",
        "release",
        "--data-dir",
        laneDir,
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const publicKeyPem = (await new Response(init.stdout).text()).trim();
    const initErr = await new Response(init.stderr).text();
    expect(await init.exited, initErr).toBe(0);
    expect(publicKeyPem).toContain("BEGIN PUBLIC KEY");

    worker = Bun.spawn(["bun", "run", WORKER], { env, stdout: "pipe", stderr: "pipe" });
    const seen = new Response(worker.stdout).text();
    const seenErr = new Response(worker.stderr).text();

    // main, as its own role and with none of the lane's variables, asks for the release
    expect(releaseEnvPresent(process.env)).toEqual([]);
    const requested = await split.as("main", (db) =>
      dispatch(
        { registry, db, releaseConfig: world.laneVersion },
        { kind: "bearer", token: world.releaseToken },
        "request_release",
        {
          run_id: world.runId,
          tag: SPLIT_TAG,
          artifacts: [SPLIT_ARTIFACT],
          project: "web",
        },
      ),
    );
    if (!requested.ok) throw new Error(`request_release: ${requested.error.message}`);
    const id = (requested.output as { id: string }).id;

    let row = await split.as("main", (db) => getReleaseRequest(db, world.scope, id));
    for (let i = 0; i < 150 && (row?.status === "pending" || row?.status === "claimed"); i++) {
      await Bun.sleep(100);
      row = await split.as("main", (db) => getReleaseRequest(db, world.scope, id));
    }
    if (row?.status === "pending") {
      worker.kill();
      await worker.exited;
      throw new Error(`the lane never claimed it: ${await seen} ${await seenErr}`);
    }
    expect(row, `${row?.reason} ${row?.detail}`).toMatchObject({ status: "signed" });
    expect(row!.claimedBy).toMatch(/^release-lane:\d+$/);
    expect(row!.claimedBy).not.toBe(`release-lane:${process.pid}`);
    const result = JSON.parse(row!.result!) as { envelope: unknown };
    expect(verifyEnvelope(result.envelope, publicKeyPem)).toMatchObject({ ok: true });
    // the main side holds no key: the lane's volume has them, the main volume does not
    expect(existsSync(join(laneDir, "keys"))).toBe(true);
    expect(existsSync(join(mainVolume, "keys"))).toBe(false);
  }, 60_000);

  test("the artifact fetch refuses a wrong token and serves nothing else", async () => {
    const blobs = new FsArtifactStore(join(mainVolume, "artifacts"));
    const handler = artifactFetchHandler({ tokenSha256: fetchTokenHash(token), blobs });
    const url = `http://x/_release/artifacts/${world.runId}/${SPLIT_ARTIFACT}`;
    const get = (headers: Record<string, string>, path = url) =>
      handler.handle(new Request(path, { headers }));
    expect((await get({}))!.status).toBe(401);
    expect((await get({ authorization: "Bearer wrong" }))!.status).toBe(401);
    expect((await get({ authorization: `Bearer ${token}` }))!.status).toBe(200);
    expect(
      (await get({ authorization: `Bearer ${token}` }, `${url.replace(SPLIT_ARTIFACT, "..%2Fx")}`))!
        .status,
    ).toBe(404);
    expect(await handler.handle(new Request("http://x/api/v1/orgs"))).toBeUndefined();
  });
});
