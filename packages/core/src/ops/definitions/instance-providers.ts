// Compute providers managed at runtime (#906): add or change, test, drain and remove a provider
// row of this instance with no restart. Instance administrator only, never MCP. A credential goes
// into the vault's provider-only scope (see SecretVault.setProviderCredential) and is never
// returned, logged, audited or echoed in an error: the audit carries the provider name and the
// names of the fields that changed. Writes from an administrator's web session need a fresh
// passkey step-up (#902 opens sessions to instance ops; the check is here already).
import { HARD_MAX_LIVE } from "@turntable/provider-daytona";
import { SpecError } from "@turntable/provider-sdk";
import { z } from "zod";
import { systemOrgId } from "../../audit/failures";
import {
  countLiveOnProvider,
  DEFAULT_PROVIDER_NAME,
  deleteSandboxProvider,
  getSandboxProvider,
  providerKey,
  setSandboxProviderState,
  upsertSandboxProvider,
  type SandboxProviderRow,
} from "../../db/repos";
import {
  isRowKind,
  ROW_KINDS,
  ROW_NAME,
  ROW_NAME_MAX,
  rowConfig,
  rowLimits,
  rowProviderFactory,
  testProvider,
  validateRowConfig,
} from "../../scheduler/provider-registry";
import { PROVIDER_NAMES } from "../../scheduler/providers";
import { iso } from "../common";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";

const name = z
  .string()
  .min(1)
  .max(ROW_NAME_MAX)
  .describe("The provider's name: lower case letters, digits and single hyphens, at most 20.");

export const providerView = z.object({
  name: z.string(),
  scope: z.enum(["instance", "org"]).describe("Whose row it is: the instance's, or one org's own."),
  kind: z.string(),
  state: z.enum(["active", "draining", "disabled"]),
  locked: z.boolean().describe("True for the row the environment or TOML defines."),
  auth_state: z
    .enum(["set", "missing", "not_needed"])
    .describe("Only whether one is stored, never the value."),
  config: z.record(z.string(), z.unknown()).describe("Non-secret config only."),
  limits: z.object({ max_live: z.int().optional(), cpu_limit: z.int().optional() }),
  available_to: z.string(),
  live_sandboxes: z.int(),
  updated_at: z.string().nullable(),
});
export type ProviderView = z.infer<typeof providerView>;

/** The row as the ops show it. The credential is `set` or `missing`; nothing else of it exists here. */
export async function viewOfRow(ctx: OpContext, row: SandboxProviderRow): Promise<ProviderView> {
  const hasKey = ctx.vault
    ? await ctx.vault.hasProviderCredential(row.orgId ?? (await systemOrgId(ctx.db)), row.name)
    : row.credentialRef !== null;
  return {
    name: row.name,
    scope: row.orgId ? "org" : "instance",
    kind: row.kind,
    state: row.state as ProviderView["state"],
    locked: row.locked,
    auth_state: hasKey ? "set" : row.kind === "daytona" ? "missing" : "not_needed",
    config: rowConfig(row),
    limits: rowLimits(row),
    available_to: row.availableTo,
    live_sandboxes: await countLiveOnProvider(
      ctx.db,
      providerKey(row),
      row.name === DEFAULT_PROVIDER_NAME && !row.orgId ? row.kind : undefined,
    ),
    updated_at: iso(row.updatedAt),
  };
}

/**
 * A web session writes only with the fresh passkey step-up the dispatcher verified for exactly
 * this input; an instance token (the host CLI's credential) has none. Anything else is refused.
 */
function requireWriter(ctx: OpContext): void {
  const p = ctx.principal as { kind: string; web?: unknown };
  if (p.kind !== "instance") {
    throw new OpError("forbidden", "only the instance administrator may manage providers");
  }
  if (p.web !== undefined && ctx.stepUp?.action === undefined) {
    throw new OpError("forbidden", "a passkey step-up is required (step_up_required)", {
      reason: "step_up_required",
    });
  }
}

async function requireRow(ctx: OpContext, n: string): Promise<SandboxProviderRow> {
  const row = await getSandboxProvider(ctx.db, n);
  if (!row) throw new OpError("not_found", "no such provider");
  return row;
}

function refuseLocked(row: SandboxProviderRow): void {
  if (row.locked) {
    throw new OpError(
      "conflict",
      `provider ${row.name} is defined by the environment or turntable.toml: change it there`,
    );
  }
}

const limitsInput = z
  .object({
    max_live: z.int().min(1).max(HARD_MAX_LIVE).optional(),
    cpu_limit: z.int().min(1).max(10_000).optional(),
  })
  .strict();

export const instanceProviderPutOp = defineOp({
  name: "instance_provider_put",
  summary: "Add or change a compute provider of this instance (instance administrator).",
  description:
    "Creates the provider row `name`, or changes it. `kind` is one this build has an adapter for " +
    `(${ROW_KINDS.join(", ")}); no code is loaded at runtime. \`config\` holds non-secret fields only ` +
    "(files, environment names and fleets are refused). `credential` is sealed in the vault's " +
    "provider-only scope that no job can read, and is never returned or logged: the output shows " +
    "`set` or `missing`. Omit it on a change to keep the stored one. A new row is active and " +
    "available to no org; the instance default is chosen with the `default_provider` setting. " +
    "Each row gets its own fleet label, so the sandbox reaper only touches its own sandboxes. " +
    "The `default` row, defined by the environment or TOML, is locked. Only the instance " +
    "administrator can call it; a web session needs a fresh passkey step-up. Audited by name and " +
    "changed field names, never a value. Not an MCP tool.",
  input: z.object({
    name,
    kind: z.string().min(1).max(32),
    auth_method: z.string().min(1).max(64).optional().describe("The berth auth method id."),
    config: z.record(z.string(), z.unknown()).default({}),
    credential: z
      .string()
      .min(1)
      .max(16_384)
      .optional()
      .describe("The provider's API key. Write-only: sealed, never returned."),
    limits: limitsInput.default({}),
  }),
  output: z.object({
    provider: providerView,
    created: z.boolean(),
    changed_fields: z.array(z.string()),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/providers/put" },
  mcp: false,
  secretInputFields: ["credential"],
  auditDetail: (o) => ({
    provider: o.provider.name,
    created: o.created,
    fields: o.changed_fields,
  }),
  async handler(ctx, i) {
    requireWriter(ctx);
    // A kind's own name is how an attempt recorded before rows existed names its provider: a row
    // called `daytona` would take those over, so every kind name is reserved too.
    if (
      i.name === DEFAULT_PROVIDER_NAME ||
      (PROVIDER_NAMES as readonly string[]).includes(i.name)
    ) {
      throw new OpError(
        "conflict",
        i.name === DEFAULT_PROVIDER_NAME
          ? "the default provider is defined by the environment or turntable.toml: change it there"
          : "that name is a provider kind and is reserved: pick another name",
      );
    }
    if (!ROW_NAME.test(i.name)) {
      throw new OpError("invalid_input", "name: lower case letters, digits and single hyphens");
    }
    if (!isRowKind(i.kind)) {
      throw new OpError("invalid_input", `kind must be one of: ${ROW_KINDS.join(", ")}`);
    }
    try {
      validateRowConfig(i.kind, i.config);
    } catch (e) {
      throw new OpError("invalid_input", e instanceof Error ? e.message : "invalid config");
    }
    const existing = await getSandboxProvider(ctx.db, i.name);
    if (existing) {
      refuseLocked(existing);
      if (existing.kind !== i.kind) {
        throw new OpError(
          "conflict",
          "a provider's kind cannot change: remove it and add it again",
        );
      }
    }
    const sys = await systemOrgId(ctx.db);
    const hadKey = ctx.vault ? await ctx.vault.hasProviderCredential(sys, i.name) : false;
    if (i.credential !== undefined && !ctx.vault) {
      throw new OpError(
        "unavailable",
        "no master key is configured: a credential cannot be sealed",
      );
    }
    if (i.kind === "daytona" && i.credential === undefined && !hadKey) {
      throw new OpError("invalid_input", "this provider needs a credential");
    }
    // A stored key is never sent to a new host: moving `baseUrl` needs a fresh credential.
    if (
      existing &&
      i.credential === undefined &&
      rowConfig(existing).baseUrl !== i.config.baseUrl
    ) {
      throw new OpError(
        "invalid_input",
        "baseUrl changed: send the credential again, a stored key is not sent to a new host",
      );
    }
    let credentialRef = existing?.credentialRef ?? null;
    if (i.credential !== undefined) {
      credentialRef = await ctx.vault!.setProviderCredential(
        sys,
        `instance:${ctx.principal.id}`,
        i.name,
        i.credential,
      );
    }
    const prevLimits = existing ? rowLimits(existing) : {};
    const changed: string[] = [];
    if (!existing) changed.push("name", "kind");
    if (existing && JSON.stringify(rowConfig(existing)) !== JSON.stringify(i.config)) {
      changed.push("config");
    } else if (!existing && Object.keys(i.config).length > 0) changed.push("config");
    if (JSON.stringify(prevLimits) !== JSON.stringify(i.limits)) changed.push("limits");
    if (i.credential !== undefined) changed.push("credential");
    if (i.auth_method !== undefined && i.auth_method !== existing?.authMethod) {
      changed.push("auth_method");
    }
    const { row, created } = await upsertSandboxProvider(
      ctx.db,
      {
        name: i.name,
        kind: i.kind,
        authMethod: i.auth_method ?? existing?.authMethod ?? null,
        config: i.config,
        credentialRef,
        classes: {},
        limits: i.limits,
        availableTo: existing?.availableTo ?? "none",
        state: (existing?.state as "active" | "draining" | "disabled" | undefined) ?? "active",
        locked: false,
        createdBy: `instance:${ctx.principal.id}`,
      },
      ctx.now(),
    );
    return { provider: await viewOfRow(ctx, row), created, changed_fields: changed };
  },
});

export const instanceProviderTestOp = defineOp({
  name: "instance_provider_test",
  summary: "Check a provider's stored credential with a read-only call (instance administrator).",
  description:
    "Builds the provider from its stored config and credential and makes one read-only call " +
    "(its health check: nothing is created, started or deleted), bounded to 10 seconds. Returns " +
    "`ok`, or an error class only (`auth`: the credential was refused or is missing, `network`: " +
    "unreachable or timed out, `config`, `error`). The vendor's reply, the credential, a prefix " +
    "or a length are never returned. For the locked `default` row it reports the last preflight. " +
    "Only the instance administrator can call it. Not an MCP tool.",
  input: z.object({ name }),
  output: z.object({
    name: z.string(),
    ok: z.boolean(),
    error_class: z.enum(["auth", "network", "config", "error"]).optional(),
  }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/providers/test" },
  mcp: false,
  auditDetail: (o) => ({
    provider: o.name,
    ok: o.ok,
    ...(o.error_class ? { error_class: o.error_class } : {}),
  }),
  async handler(ctx, i) {
    if (ctx.principal.kind !== "instance") {
      throw new OpError("forbidden", "only the instance administrator may manage providers");
    }
    const row = await requireRow(ctx, i.name);
    if (row.name === DEFAULT_PROVIDER_NAME) {
      const facts = (await ctx.providerInventory?.()) ?? [];
      const h = facts[0]?.health;
      if (!h || h.state === "unknown") {
        throw new OpError("unavailable", "the default provider's health is not known here");
      }
      return h.state === "ok"
        ? { name: row.name, ok: true }
        : { name: row.name, ok: false, error_class: "error" as const };
    }
    if (!isRowKind(row.kind))
      throw new OpError("conflict", "this build has no adapter for that kind");
    const kind = row.kind;
    const vault = ctx.vault;
    const sys = await systemOrgId(ctx.db);
    const credential =
      kind === "daytona"
        ? async (): Promise<string> => {
            const v = vault ? await vault.readProviderCredential(sys, row.name) : undefined;
            if (!v) throw new SpecError("the credential is missing");
            return v;
          }
        : undefined;
    const r = await testProvider(() =>
      rowProviderFactory.build(row.name, kind, rowConfig(row), credential, rowLimits(row), {
        // Built as the scheduler would build it, so a row a hosted instance refuses is not "ok".
        ...(process.env.TURNTABLE_HOSTED === "1" ? { hosted: true } : {}),
      }),
    );
    return r.ok
      ? { name: row.name, ok: true }
      : { name: row.name, ok: false, error_class: r.error_class };
  },
});

export const instanceProviderDrainOp = defineOp({
  name: "instance_provider_drain",
  summary: "Stop new sandboxes on a provider, or resume it (instance administrator).",
  description:
    "Sets the provider `draining` (the default) or back to `active`. A draining provider creates " +
    "no new sandbox: a job that would route to it fails closed with a clear reason, and sandboxes " +
    "already running finish or hit their TTL. Applies at once, with no restart. Drain first, then " +
    "`instance_provider_remove`. Only the instance administrator can call it; a web session needs " +
    "a fresh passkey step-up. Not an MCP tool.",
  input: z.object({
    name,
    resume: z.boolean().default(false).describe("True: make a draining provider active again."),
  }),
  output: z.object({ provider: providerView }),
  effect: "write",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/providers/drain" },
  mcp: false,
  auditDetail: (o) => ({ provider: o.provider.name, state: o.provider.state }),
  async handler(ctx, i) {
    requireWriter(ctx);
    const row = await requireRow(ctx, i.name);
    await setSandboxProviderState(ctx.db, row.name, i.resume ? "active" : "draining", ctx.now());
    return { provider: await viewOfRow(ctx, await requireRow(ctx, i.name)) };
  },
});

export const instanceProviderRemoveOp = defineOp({
  name: "instance_provider_remove",
  summary: "Delete a drained provider with no live sandboxes (instance administrator).",
  description:
    "Deletes the provider row and its stored credential. Refused (`conflict`) unless the provider " +
    "is draining and no sandbox of it is live (a running attempt, or a recorded sandbox not yet " +
    "confirmed destroyed). The locked `default` row cannot be removed. Only the instance " +
    "administrator can call it; a web session needs a fresh passkey step-up. Not an MCP tool.",
  input: z.object({ name }),
  output: z.object({ name: z.string(), removed: z.boolean() }),
  effect: "destructive",
  auth: { type: "instance", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/instance/providers/remove" },
  mcp: false,
  auditDetail: (o) => ({ provider: o.name }),
  async handler(ctx, i) {
    requireWriter(ctx);
    const row = await requireRow(ctx, i.name);
    refuseLocked(row);
    if (row.state !== "draining" && row.state !== "disabled") {
      throw new OpError("conflict", "drain the provider first (instance_provider_drain)");
    }
    const live = await countLiveOnProvider(ctx.db, row.name);
    if (live > 0) {
      throw new OpError(
        "conflict",
        `provider ${row.name} still has ${live} live sandbox(es): wait for them to finish`,
      );
    }
    if (ctx.vault) await ctx.vault.deleteProviderCredential(await systemOrgId(ctx.db), row.name);
    await deleteSandboxProvider(ctx.db, row.name);
    return { name: row.name, removed: true };
  },
});
