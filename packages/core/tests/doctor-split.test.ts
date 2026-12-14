// `turntable doctor` on each side of the split deploy (#352): the main service must hold nothing of
// the release lane, the release service must hold what the lane needs, on its own volume.
import { describe, expect, test } from "bun:test";
import { checkMainSplit } from "../src/doctor/split";
import { checkLaneApprovers, checkReleaseSplit } from "../src/release/doctor";
import { runDoctor } from "../src/doctor/checks";
import type { DoctorFs, DoctorInputs, FileFacts } from "../src/doctor/types";

type Files = Record<string, Partial<FileFacts> & { writable?: boolean }>;

function fakeFs(files: Files): DoctorFs {
  return {
    stat(p) {
      const f = files[p];
      return f
        ? { uid: 1, gid: 1, mode: f.mode ?? 0o600, size: 1, isDirectory: f.isDirectory ?? false }
        : undefined;
    },
    writable: (p) => files[p]?.writable ?? true,
    read: () => undefined,
    list: (dir) =>
      Object.keys(files)
        .filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
        .map((p) => p.slice(dir.length + 1)),
  };
}

const inputs = (o: {
  env?: Record<string, string>;
  files?: Files;
  role?: "main" | "release";
  dataDir?: string;
  releaseLane?: DoctorInputs["releaseLane"];
}): DoctorInputs =>
  ({
    env: o.env ?? {},
    role: o.role,
    dataDir: o.dataDir ?? "/srv/main",
    hosted: true,
    fs: fakeFs(o.files ?? {}),
    proc: { uid: 1, gid: 1 },
    db: undefined,
    openError: "missing",
    expectedMigrations: [],
    masterKey: () => undefined,
    providerChecks: async () => [],
    channel: undefined,
    releaseLane: o.releaseLane,
    now: () => 0,
  }) as unknown as DoctorInputs;

const status = (c: { id: string; status: string }[], id: string) =>
  c.find((x) => x.id === id)?.status;

describe("the main service", () => {
  test("passes when it holds no release variable and no signing key", async () => {
    const c = await checkMainSplit(
      inputs({ env: { TURNTABLE_MASTER_KEY: "x", TURNTABLE_ARTIFACT_FETCH_TOKEN_SHA256: "h" } }),
    );
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ id: "release_split", status: "pass" });
  });

  test("fails, naming the variables, when it holds the lane's (never their values)", async () => {
    const c = await checkMainSplit(
      inputs({
        env: {
          TURNTABLE_RELEASE_MASTER_KEY: "super-secret-value",
          LONGSHORE_RELEASE_DATA_DIR: "/x", // rename-keep: the pre-rename spelling
        },
      }),
    );
    const f = c.find((x) => x.id === "release_split")!;
    expect(f.status).toBe("fail");
    expect(f.summary).toContain("TURNTABLE_RELEASE_MASTER_KEY");
    expect(f.summary).toContain("LONGSHORE_RELEASE_DATA_DIR"); // rename-keep
    expect(JSON.stringify(c)).not.toContain("super-secret-value");
  });

  test("fails when signing key files sit in its data directory", async () => {
    const c = await checkMainSplit(
      inputs({
        files: { "/srv/main/keys": { isDirectory: true }, "/srv/main/keys/signing_abc": {} },
      }),
    );
    expect(status(c, "release_split_keys")).toBe("fail");
  });

  test("warns that a lane run as its own child is not the split", async () => {
    const c = await checkMainSplit(
      inputs({ env: { TURNTABLE_LANE_SUPERVISED: "1", TURNTABLE_RELEASE_DATA_DIR: "/x" } }),
    );
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ id: "release_split", status: "warn" });
    const word = await checkMainSplit(inputs({ env: { TURNTABLE_LANE_SUPERVISED: "true" } }));
    expect(word[0]).toMatchObject({ id: "release_split", status: "warn" });
    const live = await checkMainSplit(inputs({ releaseLane: () => ({}) as never }));
    expect(live[0]).toMatchObject({ status: "warn" });
  });

  test("runs as part of the whole report", async () => {
    const r = await runDoctor(inputs({}));
    expect(r.checks.some((c) => c.id === "release_split")).toBe(true);
  });
});

describe("the release service", () => {
  const good: Record<string, string> = {
    TURNTABLE_RELEASE_MASTER_KEY: "k",
    TURNTABLE_RELEASE_DATA_DIR: "/srv/release",
    TURNTABLE_RELEASE_ARTIFACT_URL: "https://main.example.com",
    TURNTABLE_RELEASE_ARTIFACT_TOKEN: "t",
    TURNTABLE_RELEASE_SECRET_NPM_TOKEN: "s",
    TURNTABLE_RELEASE_SECRET_NPM_TOKEN_HOSTS: "registry.npmjs.org",
    TURNTABLE_RELEASE_SECRET_NPM_TOKEN_SCOPE: "acme",
  };
  const volume: Files = {
    "/srv/release": { isDirectory: true },
    "/srv/release/keys": { isDirectory: true },
    "/srv/release/keys/signing_abc": {},
  };

  test("warns, by name only, when no publish secret comes from its own variables", async () => {
    const bare = Object.fromEntries(
      Object.entries(good).filter(([k]) => !k.startsWith("TURNTABLE_RELEASE_SECRET_")),
    );
    const c = await checkReleaseSplit(inputs({ role: "release", env: bare, files: volume }));
    expect(c.find((x) => x.id === "release_secrets_env")?.status).toBe("warn");
  });

  test("passes with its key, its own volume holding a signing key, and a fetch token", async () => {
    const c = await checkReleaseSplit(inputs({ role: "release", env: good, files: volume }));
    expect(c.map((x) => x.status)).toEqual(["pass", "pass", "pass", "pass", "pass"]);
  });

  test("fails without the release master key, or when it holds the main service's key", async () => {
    const { TURNTABLE_RELEASE_MASTER_KEY: _k, ...noKey } = good;
    expect(
      status(await checkReleaseSplit(inputs({ env: noKey, files: volume })), "release_master_key"),
    ).toBe("fail");
    const both = await checkReleaseSplit(
      inputs({ env: { ...good, TURNTABLE_MASTER_KEY: "m" }, files: volume }),
    );
    expect(status(both, "release_holds_main_key")).toBe("fail");
  });

  test("fails without a writable data directory, warns while it has no key yet", async () => {
    expect(
      status(await checkReleaseSplit(inputs({ env: good, files: {} })), "release_data_dir"),
    ).toBe("fail");
    expect(
      status(
        await checkReleaseSplit(
          inputs({ env: good, files: { "/srv/release": { isDirectory: true, writable: false } } }),
        ),
        "release_data_dir",
      ),
    ).toBe("fail");
    expect(
      status(
        await checkReleaseSplit(
          inputs({ env: good, files: { "/srv/release": { isDirectory: true } } }),
        ),
        "release_data_dir",
      ),
    ).toBe("warn");
  });

  test("fails with a URL and no token, warns on a shared directory, fails with no source", async () => {
    const { TURNTABLE_RELEASE_ARTIFACT_TOKEN: _t, ...noToken } = good;
    expect(
      status(await checkReleaseSplit(inputs({ env: noToken, files: volume })), "release_artifacts"),
    ).toBe("fail");
    const {
      TURNTABLE_RELEASE_ARTIFACT_URL: _u,
      TURNTABLE_RELEASE_ARTIFACT_TOKEN: _t2,
      ...rest
    } = good;
    expect(
      status(
        await checkReleaseSplit(
          inputs({ env: { ...rest, TURNTABLE_RELEASE_ARTIFACT_DIR: "/a" }, files: volume }),
        ),
        "release_artifacts",
      ),
    ).toBe("warn");
    expect(
      status(await checkReleaseSplit(inputs({ env: rest, files: volume })), "release_artifacts"),
    ).toBe("fail");
  });

  test("the release report runs its own checks, not the main service's", async () => {
    const r = await runDoctor(inputs({ role: "release", env: good, files: volume }));
    const ids = r.checks.map((c) => c.id);
    expect(ids).toContain("release_master_key");
    expect(ids).not.toContain("master_key");
    expect(ids).not.toContain("github_app");
  });
});

describe("release_lane_approvers (#1067)", () => {
  const key = "/srv/release/keys/01ORG.release.sealed";
  const volume: Files = { "/srv/release": { isDirectory: true }, [key]: {} };
  const entry = {
    id: "alice",
    name: "alice",
    kind: "webauthn",
    public_key: "AAAA",
    public_key_sha256: new Bun.CryptoHasher("sha256").update("AAAA").digest("hex"),
    credential_id: "cred",
  };

  test("warns for an org with a signing key and no pinned approver", async () => {
    const c = await checkLaneApprovers(inputs({ role: "release", files: volume }), "/srv/release");
    expect(c.status).toBe("warn");
    expect(c.summary).toContain("01ORG");
    expect(c.fix).toContain("--from-assertions");
  });

  test("passes with a pinned approver from the variables, and with no signing key at all", async () => {
    const env = { TURNTABLE_RELEASE_APPROVERS: JSON.stringify([entry]) };
    expect(
      (await checkLaneApprovers(inputs({ role: "release", env, files: volume }), "/srv/release"))
        .status,
    ).toBe("pass");
    const none: Files = { "/srv/release": { isDirectory: true } };
    expect(
      (await checkLaneApprovers(inputs({ role: "release", files: none }), "/srv/release")).status,
    ).toBe("pass");
  });

  test("is part of the release doctor once the volume holds a key", async () => {
    const c = await checkReleaseSplit(
      inputs({
        role: "release",
        env: { TURNTABLE_RELEASE_DATA_DIR: "/srv/release" },
        files: volume,
      }),
    );
    expect(c.find((x) => x.id === "release_lane_approvers")?.status).toBe("warn");
  });
});
