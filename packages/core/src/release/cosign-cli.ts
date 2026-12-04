// `turntable release cosign <request-id> --dir <sigs>` (#544): hands the `.sig` files the
// maintainer made offline to a release the lane holds as a draft. A thin REST client of the
// `submit_release_cosignatures` op with the user's own token (read from a file, like `feedback
// send`); the lane alone verifies the signatures. Nothing here is trusted by the lane.
import { createHttpClient, type SafeFetch } from "@turntable/net";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { baseString, parseBaseUrl } from "../channel/api";
import { readTokenFile } from "../mcp/stdio";

export const COSIGN_USAGE = `Usage: turntable release cosign <request-id> --dir <folder> --url <https://host> [--project <slug>] [--token-file <path>] [--allow-insecure]
Sends every <file>.sig in the folder (manifest.json.sig, <binary>.sig) to the held release request.
--project narrows to one project (a project-scoped token needs none). The token file defaults to TURNTABLE_TOKEN_FILE, the url to TURNTABLE_URL. Needs release_operator. --allow-insecure permits plain http to a remote host.`;

const env = (k: string): string | undefined => process.env[k]?.trim() || undefined;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;

/** The `.sig` files of a folder, as op input: regular files only, no links, no sub-folders. */
export function readSignatureDir(dir: string): { asset: string; signature_b64: string }[] {
  const out: { asset: string; signature_b64: string }[] = [];
  for (const name of readdirSync(dir).toSorted()) {
    if (!name.endsWith(".sig")) continue;
    if (!ASSET.test(name)) throw new Error(`${name} is not a usable signature file name`);
    const path = join(dir, name);
    const st = lstatSync(path);
    if (!st.isFile()) throw new Error(`${name} is not a regular file`);
    if (st.size === 0 || st.size > 3000) throw new Error(`${name} is not a DER signature`);
    out.push({ asset: name, signature_b64: readFileSync(path).toString("base64") });
  }
  if (out.length === 0) throw new Error(`no .sig files in ${dir}`);
  if (out.length > 100) throw new Error("more than 100 signature files");
  return out;
}

export async function releaseCosign(args: string[], fetchImpl?: SafeFetch): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        url: { type: "string" },
        project: { type: "string" },
        "token-file": { type: "string" },
        "allow-insecure": { type: "boolean", default: false },
      },
      strict: true,
    });
    const id = positionals[0];
    const url = values.url ?? env("TURNTABLE_URL");
    const tokenFile = values["token-file"] ?? env("TURNTABLE_TOKEN_FILE");
    if (
      positionals.length !== 1 ||
      !id ||
      !/^[A-Za-z0-9]{1,40}$/.test(id) ||
      !values.dir ||
      !url ||
      !tokenFile
    ) {
      console.error(COSIGN_USAGE);
      return 2;
    }
    const signatures = readSignatureDir(values.dir);
    const base = parseBaseUrl(url, values["allow-insecure"]);
    const f = fetchImpl ?? createHttpClient({ allowHosts: [base.hostname] }).fetch;
    const query = values.project ? `?project=${encodeURIComponent(values.project)}` : "";
    const res = await f(
      new URL(`${baseString(base)}/api/v1/release-requests/${id}/cosignatures${query}`),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${readTokenFile(tokenFile)}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({ signatures }),
        redirect: "error",
      },
    );
    const body = (await res.json().catch(() => ({}))) as {
      id?: string;
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
    console.log(
      `sent ${signatures.length} signature(s); request ${body.id}: poll get_release_request until it is signed`,
    );
    return 0;
  } catch (e) {
    console.error(`turntable release cosign: ${e instanceof Error ? e.message : "failed"}`);
    return 1;
  }
}
