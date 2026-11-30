// The image digest a Docker sandbox ran (#873), against a fake docker CLI.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxSpec } from "@turntable/provider-sdk";
import { DockerProvider } from "../src/docker-provider";

const CID = "c".repeat(64);
const IMAGE_ID = `sha256:${"1".repeat(64)}`;
const REPO_DIGEST = `registry.example/app@sha256:${"2".repeat(64)}`;

// The mode file (the provider scrubs env) picks what image inspect answers: digest, id (no RepoDigests) or fail.
const FAKE = (dir: string): string => `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(dir + "/mode")}, "utf8");
if (args[0] === "run") console.log(${JSON.stringify(CID)});
else if (args[0] === "inspect") {
  if (mode === "fail") { console.error("boom"); process.exit(1); }
  console.log(${JSON.stringify(IMAGE_ID)});
} else if (args[0] === "image" && args[1] === "inspect") {
  if (mode === "digest") console.log(${JSON.stringify(REPO_DIGEST)});
}
`;

let dir = "";
let bin = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-docker-identity-"));
  bin = join(dir, "docker");
  writeFileSync(bin, FAKE(dir));
  chmodSync(bin, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const spec = (): SandboxSpec => ({
  name: "job-1",
  labels: {},
  image: "registry.example/app:latest",
  ttlSeconds: 600,
  network: { egress: "none" },
});

describe("docker image identity", () => {
  const run = async (mode: string) => {
    writeFileSync(join(dir, "mode"), mode);
    return await new DockerProvider({ docker: bin }).create(spec());
  };

  test("the registry digest of the image that ran", async () => {
    expect((await run("digest")).imageIdentity).toBe(REPO_DIGEST);
  });
  test("the image id when it has no registry digest (a local build)", async () => {
    expect((await run("id")).imageIdentity).toBe(IMAGE_ID);
  });
  test("an unreadable image leaves it empty, never the tag", async () => {
    const h = await run("fail");
    expect(h.imageIdentity).toBeUndefined();
    expect(h.id).toBe(CID);
  });
});
