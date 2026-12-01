import { z } from "zod";
import { createSettingsRuntime, resolveSetting } from "../../settings/resolve";
import {
  providerDaytonaCpuLimitSetting,
  providerDaytonaCreateConcurrencySetting,
  providerDaytonaMaxLiveSetting,
  settingsRegistry,
} from "../../settings/definitions";
import { listInstanceProviders } from "../../db/repos";
import { defineOp } from "../define";
import { providerView, viewOfRow } from "./instance-providers";

const limit = z.object({
  name: z.enum(["max_live", "cpu_limit", "create_concurrency"]),
  setting_key: z.string().describe("The instance setting that holds it, editable when not locked."),
  value: z.int(),
  source: z.enum(["env", "toml", "db", "default"]),
  locked: z.boolean(),
});

const health = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), at: z.string() }),
  z.object({
    state: z.literal("error"),
    at: z.string(),
    error_class: z.string().describe("The error's class name only, never its message."),
  }),
  z.object({ state: z.literal("unknown") }),
]);

const authField = z.object({
  name: z.string(),
  env: z.string().nullable().describe("The environment variable the vendor documents, if any."),
  sensitive: z.boolean().describe("Whether the input holds a secret."),
  required: z.boolean(),
  description: z.string(),
  state: z.enum(["set", "missing"]).describe("Only whether it is present, never the value."),
});

const authMethod = z.object({
  id: z.string(),
  kind: z.string(),
  label: z.string(),
  default: z.boolean(),
  docs_url: z.string(),
  fields: z.array(authField),
});

const provider = z.object({
  kind: z.string().describe("The provider kind, which is its berth id: docker or daytona."),
  name: z.string().describe("The provider's name from the berth catalog."),
  website: z.string().nullable(),
  docs_url: z.string().nullable(),
  pricing_url: z.string().nullable(),
  description: z.string().nullable(),
  auth_methods: z
    .array(authMethod)
    .describe("How the provider authenticates (berth), each input only set or missing."),
  isolation: z.string().describe("The isolation class its sandboxes declare."),
  classes: z
    .array(
      z.object({
        class: z.string().describe("A size class it serves, or `default`."),
        snapshot: z.string().nullable(),
        image: z.string().nullable(),
      }),
    )
    .describe("The size classes this provider serves and what each starts from."),
  config_source: z.enum(["env", "toml", "file"]),
  locked: z
    .boolean()
    .describe("True when the environment or TOML sets the config: change it there."),
  limits: z.array(limit),
  auth_required: z.boolean(),
  auth_state: z
    .enum(["set", "missing"])
    .describe(
      "Whether the provider's key is present. The value, a prefix, a length or a hash is never returned.",
    ),
  live_sandboxes: z
    .int()
    .nullable()
    .describe("Sandboxes of this instance's fleet now; null when the provider could not be asked."),
  health,
});

const LIMITS = {
  daytona: [
    { name: "max_live", def: providerDaytonaMaxLiveSetting },
    { name: "cpu_limit", def: providerDaytonaCpuLimitSetting },
    { name: "create_concurrency", def: providerDaytonaCreateConcurrencySetting },
  ],
} as const;

export const instanceListProvidersOp = defineOp({
  name: "instance_list_providers",
  summary:
    "The compute providers this instance runs jobs on, with config source, limits and health.",
  description:
    "Lists each configured sandbox provider (#866): kind, isolation class, the size classes it " +
    "serves and their snapshot or image, whether the environment or TOML locks its config, its " +
    "limits with the setting keys that hold them, its name, links and auth methods from the berth " +
    "catalog (each input is `set` or `missing`, never the value; `auth_state` is the key's), the live sandbox count of this instance's fleet, and the health from the " +
    "last create or preflight (an error shows its class only). Empty on a process with no " +
    "provider (web-only). Only the instance administrator can call it. `rows` lists the runtime provider rows (`instance_provider_put`). Read-only. Not an MCP tool.",
  input: z.object({}),
  output: z.object({
    providers: z.array(provider),
    rows: z
      .array(providerView)
      .describe(
        "The provider rows managed at runtime (#906), with state, lock and credential `set` or `missing`.",
      ),
  }),
  effect: "read",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "GET", path: "/instance/providers" },
  mcp: false,
  async handler(ctx) {
    const facts = (await ctx.providerInventory?.()) ?? [];
    const rt = ctx.settings ?? createSettingsRuntime(settingsRegistry);
    const providers = [];
    for (const f of facts) {
      const limits = [];
      for (const l of LIMITS[f.kind as keyof typeof LIMITS] ?? []) {
        const r = await resolveSetting(rt, ctx.db, l.def.key);
        limits.push({
          name: l.name,
          setting_key: l.def.key,
          value: r.value as number,
          source: r.source,
          locked: r.locked,
        });
      }
      const h = f.health;
      providers.push({
        ...f,
        limits,
        health:
          h.state === "unknown"
            ? h
            : h.state === "ok"
              ? { state: "ok" as const, at: new Date(h.at).toISOString() }
              : { ...h, at: new Date(h.at).toISOString() },
      });
    }
    const rows = [];
    for (const r of await listInstanceProviders(ctx.db)) rows.push(await viewOfRow(ctx, r));
    return { providers, rows };
  },
});
