// Key and certificate material from variables (#352): private files, variables removed, no values
// in errors, and a lane with only a config key needs no proxy.
import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { MAIN_CHANNEL_MATERIAL, materializeEnvFiles } from "../src/release/env-material";
import { releaseConfigFromEnv } from "../src/roles";

const SECRET = "-----BEGIN TEST-----\nabc\n-----END TEST-----";

describe("materializeEnvFiles", () => {
  test("writes a 0600 file in a 0700 directory, points the file variable at it and removes the value", () => {
    const env: Record<string, string | undefined> = {
      TURNTABLE_PUBLISH_CONFIG_KEY: "k".repeat(64),
    };
    expect(materializeEnvFiles(env, MAIN_CHANNEL_MATERIAL)).toEqual([
      "TURNTABLE_PUBLISH_CONFIG_KEY",
    ]);
    expect("TURNTABLE_PUBLISH_CONFIG_KEY" in env).toBe(false);
    const file = env.TURNTABLE_PUBLISH_CONFIG_KEY_FILE!;
    expect(readFileSync(file, "utf8").trim()).toBe("k".repeat(64));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  });

  test("restores line breaks of a PEM pasted with literal backslash-n", () => {
    const env: Record<string, string | undefined> = {
      TURNTABLE_PUBLISH_CHANNEL_TLS_CA_PEM: SECRET.replace(/\n/g, "\\n"),
    };
    materializeEnvFiles(env, MAIN_CHANNEL_MATERIAL);
    expect(readFileSync(env.TURNTABLE_PUBLISH_CHANNEL_TLS_CA_FILE!, "utf8")).toBe(`${SECRET}\n`);
  });

  test("refuses a value and a file together, without printing the value", () => {
    const env: Record<string, string | undefined> = {
      TURNTABLE_PUBLISH_CONFIG_KEY: SECRET,
      TURNTABLE_PUBLISH_CONFIG_KEY_FILE: "/some/file",
    };
    let msg = "";
    try {
      materializeEnvFiles(env, MAIN_CHANNEL_MATERIAL);
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toContain("both set");
    expect(msg).not.toContain("BEGIN TEST");
  });

  test("an empty value does nothing", () => {
    const env: Record<string, string | undefined> = { TURNTABLE_PUBLISH_CONFIG_KEY: "  " };
    expect(materializeEnvFiles(env, MAIN_CHANNEL_MATERIAL)).toEqual([]);
    expect(env.TURNTABLE_PUBLISH_CONFIG_KEY_FILE).toBeUndefined();
  });
});

describe("the lane's channel from variables", () => {
  const base = {
    TURNTABLE_RELEASE_MASTER_KEY_FILE: "/k",
    TURNTABLE_RELEASE_DATA_DIR: "/d",
    TURNTABLE_RELEASE_GITHUB_TOKEN: "t",
    TURNTABLE_RELEASE_ARTIFACT_DIR: "/a",
    TURNTABLE_RELEASE_BUILDER_ID: "https://ci.example.com",
  };
  test("a config key alone makes a channel with no proxy; a worker key still needs the proxy", () => {
    const cfg = releaseConfigFromEnv({
      ...base,
      TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY: "c".repeat(64),
    });
    expect(cfg.channel?.configKey).toBe("c".repeat(64));
    expect(cfg).not.toHaveProperty("proxy");
    expect(() =>
      releaseConfigFromEnv({ ...base, TURNTABLE_RELEASE_CHANNEL_KEY: "w".repeat(64) }),
    ).toThrow("release proxy");
  });
  test("TLS PEM variables become the lane's TLS files and are removed", () => {
    const env: Record<string, string | undefined> = {
      ...base,
      TURNTABLE_RELEASE_CHANNEL_CONFIG_KEY: "c".repeat(64),
      TURNTABLE_RELEASE_CHANNEL_TCP: "[::]:7443",
      TURNTABLE_RELEASE_CHANNEL_TLS_CERT_PEM: SECRET,
      TURNTABLE_RELEASE_CHANNEL_TLS_KEY_PEM: SECRET,
      TURNTABLE_RELEASE_CHANNEL_TLS_CA_PEM: SECRET,
    };
    const tcp = releaseConfigFromEnv(env).channel?.tcp;
    expect(tcp).toMatchObject({ host: "::", port: 7443 });
    expect(readFileSync(tcp!.keyFile, "utf8").trim()).toBe(SECRET);
    expect(Object.keys(env).filter((k) => k.endsWith("_PEM"))).toEqual([]);
  });
});
