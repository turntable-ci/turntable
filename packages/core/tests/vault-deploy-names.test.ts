import { beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chainedAudit, type Db } from "../src/db";
import { dispatch, registry, type DispatchEnv } from "../src/ops";
import { SecretVault } from "../src/secrets/vault";
import { applyDeployPolicy, isDeployShaped } from "../src/secrets/deploy-names";
import { settingsRegistry } from "../src/settings/definitions";
import { mintToken, seedWorld, type Tenant } from "./ops-helpers";
import { within } from "../../../scripts/perf-bound";

let db: Db;
let a: Tenant;
let env: DispatchEnv;
let relop: string;
const VALUE = "v-" + randomBytes(8).toString("hex");

beforeEach(async () => {
  ({ db, a } = await seedWorld());
  env = { registry, db, vault: new SecretVault({ db, masterKey: randomBytes(32) }) };
  // A person's token: secret writes refuse an agent token (#660).
  relop = (await mintToken(db, a.scope, "release_operator", { kind: "person" })).secret;
});

const call = (op: string, input: unknown) =>
  dispatch(env, { kind: "bearer", token: relop }, op, input);
type Out = {
  warnings: string[];
  entry: { trust_classes: string[]; environment: string | null; broad_scope: boolean };
};

test("NPM_TOKEN with no explicit class is stored protected-only, with an environment, and warns", async () => {
  const r = await call("set_secret", {
    name: "NPM_TOKEN",
    value: VALUE,
    environment: "production",
  });
  expect(r.ok).toBe(true);
  const o = (r as { output: Out }).output;
  expect(o.entry.trust_classes).toEqual(["protected"]);
  expect(o.entry.environment).toBe("production");
  expect(o.warnings.length).toBe(1);
  expect(o.entry.broad_scope).toBe(false);
});

test("a deploy-shaped name without an environment, or asking for another class, is refused", async () => {
  const noEnv = await call("set_secret", { name: "NPM_TOKEN", value: VALUE });
  expect(noEnv.ok).toBe(false);
  const wide = await call("set_secret", {
    name: "NPM_TOKEN",
    value: VALUE,
    environment: "production",
    trust_classes: ["protected", "release"],
  });
  expect(wide.ok).toBe(false);
});

test("an opt-out is allowed, audited and marked in the list", async () => {
  const r = await call("set_secret", { name: "NPM_TOKEN", value: VALUE, allow_broad_scope: true });
  expect(r.ok).toBe(true);
  const o = (r as { output: Out }).output;
  expect(o.entry.broad_scope).toBe(true);
  expect(o.entry.trust_classes).toEqual(["protected", "release"]);
  const rows = (await chainedAudit(db, a.orgId, 0, 100)).filter((x) => x.op === "set_secret");
  expect(rows.at(-1)!.input).toContain('"scope_opt_out":true');
  expect(rows.at(-1)!.input).toContain('"allow_broad_scope":true');
  expect(JSON.stringify(rows)).not.toContain(VALUE);
  const list = await call("list_secrets", {});
  const entries = (
    list as { output: { entries: { deploy_shaped: boolean; broad_scope: boolean }[] } }
  ).output.entries;
  expect(entries[0]).toMatchObject({ deploy_shaped: true, broad_scope: true });
});

test("an ordinary name is unchanged and not marked", async () => {
  const r = await call("set_secret", { name: "SIGNING_KEY", value: VALUE });
  const o = (r as { output: Out & { entry: { deploy_shaped: boolean } } }).output;
  expect(o.warnings).toEqual([]);
  expect(o.entry.deploy_shaped).toBe(false);
  expect(o.entry.trust_classes).toEqual(["protected", "release"]);
});

test("the default patterns match the documented shapes and are case-insensitive", () => {
  const def = settingsRegistry.get("deploy_name_patterns")!.default as string[];
  for (const n of [
    "CLOUDFLARE_API_TOKEN",
    "FOO_DEPLOY_KEY",
    "PROD_DATABASE_URL",
    "PROD_MAIN_DATABASE_URL",
    "npm_token",
    "GITHUB_OAUTH_TOKEN",
  ]) {
    expect(isDeployShaped(def, n)).toBe(true);
  }
  expect(isDeployShaped(def, "SIGNING_KEY")).toBe(false);
  expect(applyDeployPolicy([], { name: "NPM_TOKEN", environment: null }).deployShaped).toBe(false);
});

test("the pattern list is a registry setting with an env var and a TOML key", () => {
  const s = settingsRegistry.get("deploy_name_patterns")!;
  expect(s.env).toEqual(["TURNTABLE_DEPLOY_NAME_PATTERNS"]);
  expect(s.toml).toBe("vault.deploy_name_patterns");
  expect(s.envParse!("A_*, B_TOKEN")).toEqual(["A_*", "B_TOKEN"]);
});

test("the glob matcher is linear: a many-star pattern on a long name returns at once", () => {
  const pattern = "*_".repeat(16) + "Z";
  const t = performance.now();
  expect(isDeployShaped([pattern], "A" + "_".repeat(60))).toBe(false);
  within(performance.now() - t, 200);
  expect(isDeployShaped(["*_*_Z"], "a_b_c_z")).toBe(true);
  expect(isDeployShaped(["A*A"], "A")).toBe(false);
  expect(isDeployShaped(["*DEPLOY*"], "my_deploy_key")).toBe(true);
  expect(isDeployShaped(["NPM_TOKEN"], "npm_token")).toBe(true);
  expect(isDeployShaped(["NPM_TOKEN"], "XNPM_TOKEN")).toBe(false);
});

test("removing a pattern is reported as a loosening; adding one is not", () => {
  const s = settingsRegistry.get("deploy_name_patterns")!;
  const loosens = s.loosens as (b: string[], a: string[]) => string[];
  expect(loosens(["NPM_TOKEN", "*_KEY"], ["NPM_TOKEN"])).toEqual([
    "secrets named like *_KEY are no longer narrowed",
  ]);
  expect(loosens(["NPM_TOKEN"], ["NPM_TOKEN", "X"])).toEqual([]);
});

test("the audit rows record the stored classes, for set_secret and rotate_secret", async () => {
  await call("set_secret", { name: "NPM_TOKEN", value: VALUE, environment: "production" });
  await call("rotate_secret", { name: "NPM_TOKEN", value: VALUE + "2", environment: "production" });
  const rows = await chainedAudit(db, a.orgId, 0, 100);
  const set = rows.filter((x) => x.op === "set_secret").at(-1)!;
  expect(set.input).toContain('"stored_trust_classes":["protected"]');
  const rot = rows.filter((x) => x.op === "rotate_secret").at(-1)!;
  expect(rot.input).toContain('"deploy_shaped":true');
  expect(rot.input).toContain('"scope_opt_out":false');
  expect(JSON.stringify(rows)).not.toContain(VALUE);
});

test("rotating a broad legacy deploy-shaped secret is audited as an opt-out", async () => {
  await call("set_secret", { name: "NPM_TOKEN", value: VALUE, allow_broad_scope: true });
  await call("rotate_secret", { name: "NPM_TOKEN", value: VALUE + "2" });
  const rows = await chainedAudit(db, a.orgId, 0, 100);
  expect(rows.filter((x) => x.op === "rotate_secret").at(-1)!.input).toContain(
    '"scope_opt_out":true',
  );
});
