// An org's compute providers (#907): connect its own provider account, test it, opt out of an
// instance provider, and remove its own. An org owner or admin only, from a person's token or a web
// session with a fresh passkey step-up; an agent token is refused and none of these is an MCP tool.
// The credential is sealed in the org's own provider-only vault scope (no job can name it) and is
// never returned, logged, audited or echoed in an error: the audit carries the provider name and
// the names of the fields that changed. An org never sees or touches another org's rows.
import { SpecError } from "@turntable/provider-sdk";
import { z } from "zod";
import { berthProvider } from "../../berth-catalog";
import { getOrgById } from "../../db/repos/api";
import {
  countLiveOnProvider,
  DEFAULT_PROVIDER_NAME,
  deleteSandboxProvider,
  getSandboxProvider,
  listInstanceProviders,
  listOrgProviders,
  providerKey,
  setSandboxProviderState,
  upsertSandboxProvider,
} from "../../db/repos";
import {
  availableToOrg,
  isRowKind,
  ORG_ROW_KINDS,
  ROW_NAME,
  ROW_NAME_MAX,
  rowConfig,
  rowLimits,
  rowProviderFactory,
  testProvider,
  validateOrgRowConfig,
} from "../../scheduler/provider-registry";
import { HARD_MAX_LIVE } from "@turntable/provider-daytona";
import { PROVIDER_NAMES } from "../../scheduler/providers";
import { defineOp, type OpContext } from "../define";
import { OpError } from "../errors";
import { providerView, viewOfRow } from "./instance-providers";

const name = z
  .string()
  .min(1)
  .max(ROW_NAME_MAX)
  .describe("The provider's name: lower case letters, digits and single hyphens, at most 20.");

const instanceRowView = z.object({
  name: z.string(),
  kind: z.string(),
  state: z.enum(["active", "draining", "disabled"]),
  opted_out: z.boolean().describe("This org has opted out of the row: its jobs never run on it."),
});

const kindView = z.object({
  kind: z.string(),
  name: z.string().describe("The provider's name from the berth catalog."),
  auth_methods: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      default: z.boolean(),
      fields: z.array(
        z.object({
          name: z.string(),
          sensitive: z.boolean().describe("The value is a credential: write-only."),
          required: z.boolean(),
          description: z.string(),
        }),
      ),
    }),
  ),
});

/**
 * A person with the admin role at org level. An agent token is refused, a project-scoped token is
 * refused, and a web session needs the fresh passkey step-up the dispatcher verified for exactly
 * this input.
 */
function requireOrgAdmin(ctx: OpContext, needStepUp: boolean): void {
  const p = ctx.principal;
  if (p.kind === "token") {
    if (p.tokenKind !== "person") {
      throw new OpError("forbidden", "an agent token cannot manage compute providers");
    }
    if (p.projectId || ctx.scope.projectId) {
      throw new OpError("forbidden", "an org-level credential is required");
    }
  } else if (p.kind === "session") {
    if (needStepUp && ctx.stepUp?.action === undefined) {
      throw new OpError("forbidden", "a passkey step-up is required (step_up_required)", {
        reason: "step_up_required",
      });
    }
  } else if (p.kind !== "member") {
    throw new OpError("forbidden", "only an org owner or admin may manage compute providers");
  }
}

async function ownRow(ctx: OpContext, n: string) {
  const row = await getSandboxProvider(ctx.db, n, ctx.scope.orgId);
  if (!row || row.optOut) throw new OpError("not_found", "no such provider");
  return row;
}

const limitsInput = z
  .object({
    max_live: z.int().min(1).max(HARD_MAX_LIVE).optional(),
    cpu_limit: z.int().min(1).max(10_000).optional(),
  })
  .strict();

export const providersListOp = defineOp({
  name: "providers_list",
  summary: "The compute providers this org can use: instance ones available to it, and its own.",
  description:
    "Lists the instance providers made available to this org (with whether the org has opted out " +
    "of each) and the org's own providers, with their credential shown only as `set` or " +
    "`missing`, never a value. `kinds` lists what the org can connect, with the auth form from " +
    "the berth catalog. Another org's providers are never shown. Read-only.",
  input: z.object({}),
  output: z.object({
    instance: z.array(instanceRowView),
    own: z.array(providerView),
    kinds: z.array(kindView),
  }),
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "GET", path: "/providers" },
  async handler(ctx) {
    const org = await getOrgById(ctx.db, ctx.scope.orgId);
    if (!org) throw new OpError("not_found", "no such org");
    const mine = await listOrgProviders(ctx.db, ctx.scope.orgId);
    const optedOut = new Set(mine.filter((r) => r.optOut).map((r) => r.name));
    const instance = (await listInstanceProviders(ctx.db))
      .filter((r) => availableToOrg(r.availableTo, org.slug))
      .map((r) => ({
        name: r.name,
        kind: r.kind,
        state: r.state as "active" | "draining" | "disabled",
        opted_out: optedOut.has(r.name),
      }));
    const own = [];
    for (const r of mine.filter((x) => !x.optOut)) own.push(await viewOfRow(ctx, r));
    const kinds = ORG_ROW_KINDS.flatMap((kind) => {
      const b = berthProvider(kind);
      if (!b) return [];
      return [
        {
          kind,
          name: b.name,
          auth_methods: b.auth.map((m) => ({
            id: m.id,
            label: m.label,
            default: m.default === true,
            // Only the fields this build reads: the key, and no URL (an org's key goes to the
            // provider's own host only).
            fields: m.fields
              .filter((f) => f.secret)
              .map((f) => ({
                name: f.name,
                sensitive: f.secret,
                required: f.required,
                description: f.description,
              })),
          })),
        },
      ];
    });
    return { instance, own, kinds };
  },
});

export const providerPutOp = defineOp({
  name: "provider_put",
  summary: "Connect or change the org's own compute provider (org owner or admin).",
  description:
    "Creates the org's provider `name`, or changes it. `kind` is one this build can connect an org " +
    `to (${ORG_ROW_KINDS.join(", ")}). \`config\` holds non-secret fields only. \`credential\` is ` +
    "sealed in this org's provider-only vault scope, which no job can read, and is never returned or " +
    "logged: the output shows `set` or `missing`. Omit it on a change to keep the stored one. Jobs " +
    "of this org run on it only when the org or a project chooses it; they bill the org's own " +
    "provider account. A name an instance provider already uses is refused. Only a person's token or " +
    "a web session with a fresh passkey step-up can call it; an agent token is refused. Audited by " +
    "name and changed field names, never a value. Not an MCP tool.",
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
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/providers/put" },
  mcp: false,
  secretInputFields: ["credential"],
  auditDetail: (o) => ({ provider: o.provider.name, created: o.created, fields: o.changed_fields }),
  async handler(ctx, i) {
    requireOrgAdmin(ctx, true);
    const orgId = ctx.scope.orgId;
    if (!ROW_NAME.test(i.name)) {
      throw new OpError("invalid_input", "name: lower case letters, digits and single hyphens");
    }
    if (
      i.name === DEFAULT_PROVIDER_NAME ||
      (PROVIDER_NAMES as readonly string[]).includes(i.name)
    ) {
      throw new OpError("conflict", "that name is reserved: pick another name");
    }
    if (!isRowKind(i.kind) || !(ORG_ROW_KINDS as readonly string[]).includes(i.kind)) {
      throw new OpError("invalid_input", `kind must be one of: ${ORG_ROW_KINDS.join(", ")}`);
    }
    try {
      validateOrgRowConfig(i.kind, i.config);
    } catch (e) {
      throw new OpError("invalid_input", e instanceof Error ? e.message : "invalid config");
    }
    if (i.auth_method !== undefined) {
      const methods = berthProvider(i.kind)?.auth.map((m) => m.id) ?? [];
      if (!methods.includes(i.auth_method)) {
        throw new OpError("invalid_input", `auth_method must be one of: ${methods.join(", ")}`);
      }
    }
    // An instance row's name is the org's to opt out of, not to shadow.
    if (await getSandboxProvider(ctx.db, i.name)) {
      throw new OpError("conflict", "an instance provider uses that name: pick another name");
    }
    const existing = await getSandboxProvider(ctx.db, i.name, orgId);
    if (existing?.optOut) throw new OpError("conflict", "that name is an opt-out: pick another");
    if (existing && existing.kind !== i.kind) {
      throw new OpError("conflict", "a provider's kind cannot change: remove it and add it again");
    }
    const hadKey = ctx.vault ? await ctx.vault.hasProviderCredential(orgId, i.name) : false;
    if (i.credential !== undefined && !ctx.vault) {
      throw new OpError(
        "unavailable",
        "no master key is configured: a credential cannot be sealed",
      );
    }
    if (i.credential === undefined && !hadKey) {
      throw new OpError("invalid_input", "this provider needs a credential");
    }
    let credentialRef = existing?.credentialRef ?? null;
    if (i.credential !== undefined) {
      credentialRef = await ctx.vault!.setProviderCredential(
        orgId,
        `${ctx.principal.kind}:${ctx.principal.id}`,
        i.name,
        i.credential,
      );
    }
    const changed: string[] = [];
    if (!existing) changed.push("name", "kind");
    if (
      (existing && JSON.stringify(rowConfig(existing)) !== JSON.stringify(i.config)) ||
      (!existing && Object.keys(i.config).length > 0)
    ) {
      changed.push("config");
    }
    if (JSON.stringify(existing ? rowLimits(existing) : {}) !== JSON.stringify(i.limits)) {
      changed.push("limits");
    }
    if (i.credential !== undefined) changed.push("credential");
    if (i.auth_method !== undefined && i.auth_method !== existing?.authMethod) {
      changed.push("auth_method");
    }
    const { row, created } = await upsertSandboxProvider(
      ctx.db,
      {
        orgId,
        name: i.name,
        kind: i.kind,
        authMethod: i.auth_method ?? existing?.authMethod ?? null,
        config: i.config,
        credentialRef,
        classes: {},
        limits: i.limits,
        // An org's own row is never "available" to anyone else: the field only means something on
        // an instance row.
        availableTo: "none",
        state: (existing?.state as "active" | "draining" | "disabled" | undefined) ?? "active",
        locked: false,
        createdBy: `${ctx.principal.kind}:${ctx.principal.id}`,
      },
      ctx.now(),
    );
    return { provider: await viewOfRow(ctx, row), created, changed_fields: changed };
  },
});

export const providerTestOp = defineOp({
  name: "provider_test",
  summary: "Check the org's own provider credential with a read-only call (org owner or admin).",
  description:
    "Builds the org's provider from its stored config and credential and makes one read-only call " +
    "(its health check: nothing is created, started or deleted), bounded to 10 seconds. Returns " +
    "`ok`, or an error class only (`auth`, `network`, `config`, `error`). The vendor's reply and " +
    "the credential are never returned. Only a person's token or a web session can call it; an " +
    "agent token is refused. Not an MCP tool.",
  input: z.object({ name }),
  output: z.object({
    name: z.string(),
    ok: z.boolean(),
    error_class: z.enum(["auth", "network", "config", "error"]).optional(),
  }),
  effect: "write",
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/providers/test" },
  mcp: false,
  auditDetail: (o) => ({
    provider: o.name,
    ok: o.ok,
    ...(o.error_class ? { error_class: o.error_class } : {}),
  }),
  async handler(ctx, i) {
    // A test sends the stored credential to the provider's host: a session needs the step-up too.
    requireOrgAdmin(ctx, true);
    const row = await ownRow(ctx, i.name);
    if (!isRowKind(row.kind)) {
      throw new OpError("conflict", "this build has no adapter for that kind");
    }
    const kind = row.kind;
    const vault = ctx.vault;
    const orgId = ctx.scope.orgId;
    const credential = async (): Promise<string> => {
      const v = vault ? await vault.readProviderCredential(orgId, row.name) : undefined;
      if (!v) throw new SpecError("the credential is missing");
      return v;
    };
    const r = await testProvider(() =>
      rowProviderFactory.build(providerKey(row), kind, rowConfig(row), credential, rowLimits(row), {
        ...(ctx.hosted === true ? { hosted: true } : {}),
      }),
    );
    return r.ok
      ? { name: row.name, ok: true }
      : { name: row.name, ok: false, error_class: r.error_class };
  },
});

export const providerDisableOp = defineOp({
  name: "provider_disable",
  summary: "Opt the org out of an instance provider, or stop its own (org owner or admin).",
  description:
    "For an instance provider available to this org: `opted_out` true (the default) means the " +
    "org's jobs never run on it, even when a project or the org names it; false undoes that. For " +
    "the org's own provider: true makes it `draining` (no new sandboxes; running ones finish), " +
    "false makes it active again. Takes effect at once. A person's token or a web session with a " +
    "fresh passkey step-up only; an agent token is refused. Not an MCP tool.",
  input: z.object({
    name,
    disabled: z.boolean().default(true).describe("False undoes the opt-out or the drain."),
  }),
  output: z.object({ name: z.string(), disabled: z.boolean(), scope: z.enum(["instance", "org"]) }),
  effect: "write",
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/providers/disable" },
  mcp: false,
  auditDetail: (o) => ({ provider: o.name, provider_scope: o.scope }),
  async handler(ctx, i) {
    requireOrgAdmin(ctx, true);
    const orgId = ctx.scope.orgId;
    const mine = await getSandboxProvider(ctx.db, i.name, orgId);
    if (mine && !mine.optOut) {
      await setSandboxProviderState(
        ctx.db,
        mine.name,
        i.disabled ? "draining" : "active",
        ctx.now(),
        orgId,
      );
      return { name: mine.name, disabled: i.disabled, scope: "org" as const };
    }
    // Undoing an opt-out needs no instance row: one left behind by a removed row must be clearable.
    if (mine?.optOut && !i.disabled) {
      await deleteSandboxProvider(ctx.db, mine.name, orgId);
      return { name: mine.name, disabled: false, scope: "instance" as const };
    }
    const org = await getOrgById(ctx.db, orgId);
    const inst = await getSandboxProvider(ctx.db, i.name);
    // The same answer for a provider that does not exist and one not offered to this org.
    if (!org || !inst || !availableToOrg(inst.availableTo, org.slug)) {
      throw new OpError("not_found", "no such provider");
    }
    if (i.disabled) {
      await upsertSandboxProvider(
        ctx.db,
        {
          orgId,
          optOut: true,
          name: inst.name,
          kind: inst.kind,
          authMethod: null,
          config: {},
          credentialRef: null,
          classes: {},
          limits: {},
          availableTo: "none",
          state: "disabled",
          locked: false,
          createdBy: `${ctx.principal.kind}:${ctx.principal.id}`,
        },
        ctx.now(),
      );
    }
    return { name: inst.name, disabled: i.disabled, scope: "instance" as const };
  },
});

export const providerRemoveOp = defineOp({
  name: "provider_remove",
  summary: "Delete the org's own drained provider with no live sandboxes (org owner or admin).",
  description:
    "Deletes the org's provider and its stored credential. Refused (`conflict`) unless the " +
    "provider is draining (`provider_disable`) and no sandbox of it is live. It cannot remove an " +
    "instance provider. A person's token or a web session with a fresh passkey step-up only; an " +
    "agent token is refused. Not an MCP tool.",
  input: z.object({ name }),
  output: z.object({ name: z.string(), removed: z.boolean() }),
  effect: "destructive",
  auth: { type: "token", minRole: "admin" },
  untrustedOutput: false,
  scope: "org",
  http: { method: "POST", path: "/providers/remove" },
  mcp: false,
  auditDetail: (o) => ({ provider: o.name }),
  async handler(ctx, i) {
    requireOrgAdmin(ctx, true);
    const row = await ownRow(ctx, i.name);
    if (row.state !== "draining" && row.state !== "disabled") {
      throw new OpError("conflict", "stop the provider first (provider_disable)");
    }
    const live = await countLiveOnProvider(ctx.db, providerKey(row));
    if (live > 0) {
      throw new OpError(
        "conflict",
        `provider ${row.name} still has ${live} live sandbox(es): wait for them to finish`,
      );
    }
    if (ctx.vault) await ctx.vault.deleteProviderCredential(ctx.scope.orgId, row.name);
    await deleteSandboxProvider(ctx.db, row.name, ctx.scope.orgId);
    return { name: row.name, removed: true };
  },
});
