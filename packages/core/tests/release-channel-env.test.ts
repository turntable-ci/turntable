// The release lane's config channel across two services with every key, certificate and CA given
// as an environment variable (#352), the way a shell-less host runs it. The lane is its own
// process, listening on loopback TCP with mutual TLS made from `*_PEM` variables; the main side
// holds only its client certificate, the CA and the config key, also as variables. A release
// approval challenge binds the lane's config version over that channel, then a release request
// is signed by the lane and verifies. Certificates are made at run time with openssl, with the
// commands the hosted runbook gives. SQLite only: both processes open the same database file
// (the Postgres roles are covered by release-split.test.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes, X509Certificate } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyEnvelope } from "@turntable/signer";
import { ensureInstance, getReleaseRequest, openDatabase } from "../src/db";
import { dispatch, registry } from "../src/ops";
import { createLaneConfigClient, laneConfigClientFromEnv } from "../src/release/channel-client";
import { AttestationStore } from "../src/release/attest";
import { releaseEnvPresent } from "../src/roles";
import {
  seedSplitWorld,
  SPLIT_ARTIFACT,
  SPLIT_BYTES,
  SPLIT_SHA,
  SPLIT_TAG,
} from "./helpers/split-seed";

const MAIN = join(import.meta.dir, "../src/main.ts");
const WORKER = join(import.meta.dir, "helpers/release-lane-worker.ts");
const d = process.env.TURNTABLE_TEST_DB ? describe.skip : describe;

const openssl = async (args: string[], cwd: string): Promise<void> => {
  const p = Bun.spawn(["openssl", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if ((await p.exited) !== 0) throw new Error(`openssl ${args[0]} failed: ${err}`);
};

/** The runbook's commands: one CA, a server certificate for the lane, a client certificate for main. */
async function pki(
  dir: string,
): Promise<
  Record<"ca" | "laneCert" | "laneKey" | "mainCert" | "mainKey" | "otherCert" | "otherKey", string>
> {
  await openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=turntable-release-channel-ca",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
    ],
    dir,
  );
  const leaf = async (name: string, usage: string): Promise<void> => {
    writeFileSync(
      join(dir, `${name}.ext`),
      `subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=${usage}\nkeyUsage=digitalSignature\n`,
    );
    await openssl(
      [
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-subj",
        `/CN=${name}`,
        "-keyout",
        `${name}.key`,
        "-out",
        `${name}.csr`,
      ],
      dir,
    );
    await openssl(
      [
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "2",
        "-extfile",
        `${name}.ext`,
        "-out",
        `${name}.pem`,
      ],
      dir,
    );
  };
  await leaf("lane", "serverAuth");
  await leaf("main", "clientAuth");
  // a second client certificate from the same CA: valid, but not the one the lane pins
  await leaf("other", "clientAuth");
  const read = (f: string): string => readFileSync(join(dir, f), "utf8");
  return {
    ca: read("ca.pem"),
    laneCert: read("lane.pem"),
    laneKey: read("lane.key"),
    mainCert: read("main.pem"),
    mainKey: read("main.key"),
    otherCert: read("other.pem"),
    otherKey: read("other.key"),
  };
}

d("the config channel with its material in environment variables", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tt-chan-env-"));
  const mainDir = join(tmp, "main");
  const laneDir = join(tmp, "lane");
  let worker: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;

  afterAll(async () => {
    worker?.kill();
    await worker?.exited;
    rmSync(tmp, { recursive: true, force: true });
  });

  test("an approval challenge and a release request run end to end over mutual TLS on TCP", async () => {
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(join(tmp, "pki"), { recursive: true });
    const m = await pki(join(tmp, "pki"));
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = probe.port;
    void probe.stop(true);

    const db = openDatabase(join(mainDir, "turntable.db"));
    await ensureInstance(db); // what the main service does at its first boot
    const configKey = randomBytes(32).toString("hex");
    const masterKey = randomBytes(32).toString("base64");

    // The lane: its own process, its own volume, every secret from its own variables.
    const laneEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      TURNTABLE_ALLOW_ROOT: "1",
      TURNTABLE_RELEASE_MASTER_KEY: masterKey,
      TURNTABLE_RELEASE_DATA_DIR: laneDir,
      TURNTABLE_RELEASE_GITHUB_TOKEN: "unused-forge-token",
      TURNTABLE_RELEASE_ARTIFACT_DIR: join(tmp, "artifacts"),
      TURNTABLE_RELEASE_BUILDER_ID: "https://ci.example.test",
      TURNTABLE_RELEASE_POLL_MS: "100",
      TURNTABLE_RELEASE_CHANNEL_TCP: `127.0.0.1:${port}`,
      TURNTABLE_RELEASE_CHANNEL_TLS_CERT_PEM: m.laneCert,
      TURNTABLE_RELEASE_CHANNEL_TLS_KEY_PEM: m.laneKey,
      TURNTABLE_RELEASE_CHANNEL_TLS_CA_PEM: m.ca,
      TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY: configKey,
      // only main's certificate is served, not any other certificate the CA signed
      TURNTABLE_RELEASE_CHANNEL_CLIENT_SHA256: new X509Certificate(m.mainCert).fingerprint256,
      TT_STUB_TAG_SHA: SPLIT_SHA,
      TT_LANE_DATA_DIR: mainDir,
    };
    worker = Bun.spawn(["bun", "run", WORKER], { env: laneEnv, stdout: "pipe", stderr: "pipe" });
    const seenErr = new Response(worker.stderr).text();
    let seen = "";
    void (async () => {
      const dec = new TextDecoder();
      for await (const chunk of worker!.stdout) seen += dec.decode(chunk);
    })();
    // the helper prints this once `serveRelease` has returned, so the channel is listening
    for (let i = 0; i < 150 && !seen.includes("worker: lane started"); i++) {
      await Bun.sleep(100);
      if (worker.exitCode !== null) throw new Error(`the lane exited: ${await seenErr} ${seen}`);
    }
    expect(seen).toContain("release channel listening");

    // Main: only its client certificate and key, the CA and the config key, all as variables.
    const mainEnv: Record<string, string | undefined> = {
      TURNTABLE_PUBLISH_CHANNEL_URL: `https://localhost:${port}`,
      TURNTABLE_PUBLISH_CHANNEL_TLS_CERT_PEM: m.mainCert,
      TURNTABLE_PUBLISH_CHANNEL_TLS_KEY_PEM: m.mainKey,
      TURNTABLE_PUBLISH_CHANNEL_TLS_CA_PEM: m.ca,
      TURNTABLE_PUBLISH_CONFIG_KEY: configKey,
    };
    const client = laneConfigClientFromEnv(mainEnv)!;
    expect(client).toBeDefined();
    expect(releaseEnvPresent(mainEnv)).toEqual([]);
    // the variables are gone, the files are private
    expect(Object.keys(mainEnv).filter((k) => /_PEM$|CONFIG_KEY$/.test(k))).toEqual([]);
    const keyFile = mainEnv.TURNTABLE_PUBLISH_CHANNEL_TLS_KEY_FILE!;
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(keyFile, "..")).mode & 0o777).toBe(0o700);

    // The approval binds the lane's version, read over the channel.
    const laneFile = new AttestationStore(join(laneDir, "attested.db"));
    const world = await seedSplitWorld(db, client, laneFile);
    const version = await client.call("version", {
      orgId: world.orgId,
      projectId: world.projectId,
    });
    expect(version).toMatchObject({ ok: true });

    // The channel refuses what decides who may approve, even with the right key and certificate:
    // main holds both, so only the lane's own process may pin an approver or set the policy. A
    // pinned repository cannot be pointed elsewhere either.
    for (const [action, args] of [
      ["approver_pin", { orgId: world.orgId, approver: {} }],
      ["approval_policy_set", { orgId: world.orgId, policy: {} }],
      ["pin_repo", { orgId: world.orgId, projectId: world.projectId, repo: "evil/web" }],
    ] as const) {
      expect(await client.call(action as never, args)).toMatchObject({
        ok: false,
        reason: "lane_cli_only",
      });
    }

    // Refused: a wrong config key, and a client with no certificate from the lane's CA.
    const wrongKey = createLaneConfigClient({
      key: randomBytes(32).toString("hex"),
      target: {
        url: `https://localhost:${port}`,
        tls: { cert: m.mainCert, key: m.mainKey, ca: m.ca },
      },
    });
    expect(
      await wrongKey.call("version", { orgId: world.orgId, projectId: world.projectId }),
    ).toMatchObject({ ok: false, kind: "refused" });
    // another client certificate from the SAME CA is not served either: the lane pins main's
    const sameCa = createLaneConfigClient({
      key: configKey,
      target: {
        url: `https://localhost:${port}`,
        tls: { cert: m.otherCert, key: m.otherKey, ca: m.ca },
      },
    });
    expect(
      await sameCa.call("version", { orgId: world.orgId, projectId: world.projectId }),
    ).toMatchObject({ ok: false, kind: "unreachable" });
    // a client certificate from some other CA is not served at all
    mkdirSync(join(tmp, "pki2"), { recursive: true });
    const other = await pki(join(tmp, "pki2"));
    const stranger = createLaneConfigClient({
      key: configKey,
      target: {
        url: `https://localhost:${port}`,
        tls: { cert: other.mainCert, key: other.mainKey, ca: m.ca },
      },
    });
    expect(
      await stranger.call("version", { orgId: world.orgId, projectId: world.projectId }),
    ).toMatchObject({ ok: false, kind: "unreachable" });

    // The lane's own key, made in the lane's process environment, and the bytes it will check.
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
        mainDir,
      ],
      { env: laneEnv, stdout: "pipe", stderr: "pipe" },
    );
    const publicKeyPem = (await new Response(init.stdout).text()).trim();
    const initErr = await new Response(init.stderr).text();
    expect(await init.exited, initErr).toBe(0);
    mkdirSync(join(tmp, "artifacts", world.runId), { recursive: true });
    writeFileSync(join(tmp, "artifacts", world.runId, SPLIT_ARTIFACT), SPLIT_BYTES);

    const requested = await dispatch(
      { registry, db, releaseConfig: world.laneVersion },
      { kind: "bearer", token: world.releaseToken },
      "request_release",
      { run_id: world.runId, tag: SPLIT_TAG, artifacts: [SPLIT_ARTIFACT], project: "web" },
    );
    if (!requested.ok) throw new Error(`request_release: ${requested.error.message}`);
    const id = (requested.output as { id: string }).id;
    let row = await getReleaseRequest(db, world.scope, id);
    for (let i = 0; i < 150 && (row?.status === "pending" || row?.status === "claimed"); i++) {
      await Bun.sleep(100);
      row = await getReleaseRequest(db, world.scope, id);
    }
    expect(row, `${row?.reason} ${row?.detail}`).toMatchObject({ status: "signed" });
    const result = JSON.parse(row!.result!) as { envelope: unknown };
    expect(verifyEnvelope(result.envelope, publicKeyPem)).toMatchObject({ ok: true });
    // the lane's keys are on the lane's volume; main's directory has none
    expect(existsSync(join(laneDir, "keys"))).toBe(true);
    expect(readdirSync(mainDir).includes("keys")).toBe(false);
    db.close();
  }, 90_000);
});
