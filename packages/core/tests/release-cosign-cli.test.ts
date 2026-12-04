// #544: `turntable release cosign` sends the .sig files of a folder to the submit op.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSignatureDir, releaseCosign } from "../src/release/cosign-cli";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "tt-cosign-cli-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(): { sigs: string; tokenFile: string } {
  const sigs = tmp();
  writeFileSync(join(sigs, "manifest.json.sig"), Buffer.from([1, 2, 3]));
  writeFileSync(join(sigs, "app-linux.sig"), Buffer.from([4, 5]));
  writeFileSync(join(sigs, "notes.txt"), "ignored");
  const tokenFile = join(tmp(), "token");
  writeFileSync(tokenFile, `tti_${"x".repeat(8)}\n`);
  chmodSync(tokenFile, 0o600);
  return { sigs, tokenFile };
}

describe("release cosign", () => {
  test("reads only .sig files, as base64 of the raw bytes", () => {
    const { sigs } = setup();
    expect(readSignatureDir(sigs)).toEqual([
      { asset: "app-linux.sig", signature_b64: "BAU=" },
      { asset: "manifest.json.sig", signature_b64: "AQID" },
    ]);
  });

  test("refuses links, folders and an empty folder", () => {
    const { sigs } = setup();
    symlinkSync(join(sigs, "notes.txt"), join(sigs, "evil.sig"));
    expect(() => readSignatureDir(sigs)).toThrow(/not a regular file/);
    const d = tmp();
    mkdirSync(join(d, "x.sig"));
    expect(() => readSignatureDir(d)).toThrow(/not a regular file/);
    expect(() => readSignatureDir(tmp())).toThrow(/no .sig files/);
  });

  test("posts to the op path with the token and the signatures", async () => {
    const { sigs, tokenFile } = setup();
    let seen: { url: string; auth: string; body: unknown } | undefined;
    const f = (async (u: URL, init: RequestInit) => {
      seen = {
        url: String(u),
        auth: (init.headers as Record<string, string>).authorization!,
        body: JSON.parse(String(init.body)),
      };
      return new Response(JSON.stringify({ id: "REQ2" }), { status: 200 });
    }) as never;
    const code = await releaseCosign(
      ["REQ1", "--dir", sigs, "--url", "https://ci.example.com", "--token-file", tokenFile],
      f,
    );
    expect(code).toBe(0);
    expect(seen!.url).toBe("https://ci.example.com/api/v1/release-requests/REQ1/cosignatures");
    expect(seen!.auth).toBe(`Bearer tti_${"x".repeat(8)}`);
    expect((seen!.body as { signatures: unknown[] }).signatures).toHaveLength(2);
  });

  test("--project narrows the request to one project", async () => {
    const { sigs, tokenFile } = setup();
    let url = "";
    const f = (async (u: URL) => {
      url = String(u);
      return new Response(JSON.stringify({ id: "REQ2" }), { status: 200 });
    }) as never;
    const code = await releaseCosign(
      [
        "REQ1",
        "--dir",
        sigs,
        "--url",
        "https://ci.example.com",
        "--project",
        "web",
        "--token-file",
        tokenFile,
      ],
      f,
    );
    expect(code).toBe(0);
    expect(url).toBe(
      "https://ci.example.com/api/v1/release-requests/REQ1/cosignatures?project=web",
    );
  });

  test("a refusal exits 1 and a missing argument exits 2", async () => {
    const { sigs, tokenFile } = setup();
    const f = (async () =>
      new Response(JSON.stringify({ error: { message: "missing" } }), { status: 400 })) as never;
    expect(
      await releaseCosign(
        ["REQ1", "--dir", sigs, "--url", "https://ci.example.com", "--token-file", tokenFile],
        f,
      ),
    ).toBe(1);
    expect(await releaseCosign(["--dir", sigs], f)).toBe(2);
  });
});
