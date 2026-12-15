import { z } from "zod";
import type { Db } from "../../db";
import type { Scope } from "../../db/repos";
import { assertTryRunVisible } from "../try-visibility";
import {
  createReleaseRequest,
  getFreeze,
  getProjectSigning,
  getReleaseRequest,
  getRun,
  listRunReleaseRequestsAfter,
  listEnvironmentRecords,
  type ReleaseRequest,
} from "../../db/repos";
import { MAX_RELEASE_NOTES } from "../../release/notes";
import { releaseStatementSchema } from "../../approvals/statement";
import { iso } from "../common";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { orgRole } from "../principal";
import { roleSatisfies } from "../roles";

const requestView = z.object({
  id: z.string(),
  run_id: z.string(),
  tag: z.string(),
  artifacts: z.array(z.string()),
  status: z
    .enum(["pending", "claimed", "signed", "verified", "refused", "error"])
    .describe(
      "verified: a dry run that passed every check (nothing was signed or published); signed: the lane signed.",
    ),
  dry_run: z.boolean().describe("True for a request made with dry_run: it signs nothing."),
  reason: z.string().nullable().describe("Why the release lane refused, as a short code."),
  created_at: z.int(),
  finished_at: z.int().nullable(),
  notes: z
    .string()
    .nullable()
    .describe("The release notes the request carries (the GitHub release body), or null."),
  key_id: z.string().nullable().describe("The id of the key that signed, when it signed."),
  cosignatures: z
    .array(
      z.object({
        key: z.string().describe("The co-signing key's name."),
        file: z.string().describe("The file this signature is over."),
        status: z
          .enum(["present", "verified", "missing", "invalid", "unexpected"])
          .describe(
            "present: carried, not yet checked by the lane. verified/missing/invalid/unexpected: the lane's verdict.",
          ),
        key_id: z
          .string()
          .optional()
          .describe("Public-key fingerprint of the configured co-signing key. Never key material."),
        reason: z.string().optional(),
      }),
    )
    .describe("Co-signature status of the request: what was carried and what the lane found."),
});

const awaitingEntry = z.object({
  key: z.string().describe("The co-signing key's name."),
  file: z.string().describe("The file the signature is over."),
  asset: z.string().describe("The release asset the signature is published as (the `.sig` name)."),
});

const getView = requestView.extend({
  awaiting_cosignatures: z
    .array(awaitingEntry)
    .describe(
      "For a signed request that holds its GitHub release as a draft: the `.sig` assets still missing, from the lane's own record. Empty when nothing is awaited or the signatures were accepted.",
    ),
  plan: z
    .object({
      targets: z.array(z.record(z.string(), z.unknown())),
      note: z.string().optional(),
    })
    .nullable()
    .describe(
      "For a dry run that passed: the publish plan, the configured targets in publish order with the assets each would publish (or `none configured`). Null otherwise.",
    ),
  provenance: z
    .string()
    .nullable()
    .describe(
      "The lane's signed DSSE envelope (the provenance) as JSON text, for a signed request; null otherwise. Verify it against the pinned public key (release_public_key, `turntable verify --pubkey`); the server's copy is not trusted, the signature is.",
    ),
});

/** The signed envelope the lane recorded in the request's result, as JSON text, or null. */
function provenanceOf(r: ReleaseRequest): string | null {
  if (r.status !== "signed" || r.dryRun || !r.result) return null;
  const envelope = (JSON.parse(r.result) as { envelope?: unknown }).envelope;
  return envelope === undefined || envelope === null ? null : JSON.stringify(envelope);
}

/** The dry run's publish plan the lane recorded in the request's result, or null. */
function planOf(r: ReleaseRequest): z.infer<typeof getView>["plan"] {
  if (!r.dryRun || r.status !== "signed" || !r.result) return null;
  const plan = (JSON.parse(r.result) as { plan?: z.infer<typeof getView>["plan"] }).plan;
  return plan ?? null;
}

type Awaiting = z.infer<typeof awaitingEntry>[];

/** What the lane's result of a held request still waits for, per the lane's record. */
function heldList(r: ReleaseRequest): Awaiting {
  if (r.status !== "signed" || r.dryRun || !r.result) return [];
  const list = (
    JSON.parse(r.result) as {
      awaiting_cosignatures?: { key: string; file: string; outputName: string }[];
    }
  ).awaiting_cosignatures;
  return (list ?? []).map((e) => ({ key: e.key, file: e.file, asset: e.outputName }));
}

/**
 * The `.sig` files still missing for a held request: all of its list until a later request of the
 * same run has signed with the signatures, or while one is still being worked on (nothing new is
 * accepted then).
 */
async function awaitingOf(db: Db, scope: Scope, r: ReleaseRequest): Promise<Awaiting> {
  const held = heldList(r);
  if (held.length === 0) return [];
  const later = await listRunReleaseRequestsAfter(db, scope, r.runId, r.id);
  // A newer request that holds the release again (after a configuration change) took over the wait.
  if (later.some((x) => heldList(x).length > 0)) return [];
  // A signature set the lane accepted but could not publish (a target failed) leaves the wait open.
  const done = later.some((x) => {
    if (x.status !== "signed" || !x.result) return false;
    const published = (JSON.parse(x.result) as { published?: { state: string }[] }).published ?? [];
    return published.every((p) => ["published", "already", "pending"].includes(p.state));
  });
  return done ? [] : held;
}

type CosignView = z.infer<typeof requestView>["cosignatures"];

/** The lane's verdict (written to facts) over what the request carried; read-only, no config. */
function cosignView(r: ReleaseRequest): CosignView {
  const carried = r.cosignatures
    ? (JSON.parse(r.cosignatures) as { key: string; file: string }[]).map((c) => ({
        key: c.key,
        file: c.file,
      }))
    : [];
  let reports: CosignView = [];
  try {
    reports = r.facts
      ? ((JSON.parse(r.facts) as { cosignatures?: CosignView }).cosignatures ?? [])
      : [];
  } catch {
    reports = [];
  }
  if (reports.length > 0) return reports;
  return carried.map((c) => ({ ...c, status: "present" as const }));
}

const view = (r: ReleaseRequest): z.infer<typeof requestView> => ({
  id: r.id,
  run_id: r.runId,
  tag: r.tag,
  artifacts: JSON.parse(r.artifacts) as string[],
  status: (r.dryRun && r.status === "signed" ? "verified" : r.status) as z.infer<
    typeof requestView
  >["status"],
  dry_run: r.dryRun === true,
  reason: r.reason,
  created_at: r.createdAt,
  finished_at: r.finishedAt,
  notes: r.notes,
  cosignatures: cosignView(r),
  key_id: r.result ? ((JSON.parse(r.result) as { keyid?: string }).keyid ?? null) : null,
});

export const requestReleaseOp = defineOp({
  name: "request_release",
  summary: "Ask the release lane to sign the artifacts of a tagged run (or dry-run it).",
  description:
    "Queues a request for the release lane, a separate process that holds the signing keys. The " +
    "request names a run, the tag being released, the artifact names (never an approval environment: that is the project's own setting). It is " +
    "only a request: the release lane re-checks with the forge that the tag points at the run's " +
    "commit and recomputes the artifact digests itself, so nothing here can make it sign " +
    "something it cannot verify. Optional `cosignatures`, one entry per FILE " +
    "(`key`: the co-signing key's name, `file`: `manifest.json` or a `binaries[*].filename` of " +
    "that manifest, `signature_b64`: base64 of the raw DER signature, exactly the `<file>.sig` " +
    "bytes), carry co-signatures made off-instance by a client-pinned key after the approval: " +
    "the set must cover the key's signed file and EVERY binary its manifest lists, with no extra " +
    "and no duplicate; the lane alone verifies each against the exact file bytes under its " +
    "configured public key, refuses to sign or publish when one is missing or bad, and publishes " +
    "`<file>.sig` with exactly the decoded bytes. Poll get_release_request for the outcome. With dry_run: true the lane verifies " +
    "everything (the run is finished, successful and built from the tag, every digest, the " +
    "manifest, the version, the signing key, and every co-signature if `cosignatures` are given; " +
    "with none given the manifest is still checked and the signatures are reported missing, not " +
    "refused) and returns the publish plan, and signs and publishes nothing; it needs no " +
    "approval and spends none. Needs one project and " +
    "release_operator or admin (operator too, for a dry run); audited. Not available over MCP.",
  input: z.object({
    run_id: z.string().min(1).max(40),
    tag: z.string().min(1).max(200),
    artifacts: z.array(z.string().min(1).max(200)).min(1).max(50),
    dry_run: z
      .boolean()
      .optional()
      .describe("Verify and plan only: nothing is signed or published, no approval is spent."),
    await_cosignatures: z
      .boolean()
      .optional()
      .describe(
        "Sign now and keep the GitHub release a draft until the co-signatures arrive through " +
          "submit_release_cosignatures. Needs a configured co-signing key and no `cosignatures`; " +
          "not with dry_run. A real request with no `cosignatures` holds the same way by default " +
          "whenever the project has a pinned key, so a tag-triggered release needs no flag.",
      ),
    notes: z
      .string()
      .max(MAX_RELEASE_NOTES, `notes is at most ${MAX_RELEASE_NOTES} characters`)
      .optional()
      .describe(
        `Release notes (markdown, at most ${MAX_RELEASE_NOTES} characters; refused above that, never cut) for the GitHub release body. Used when the project's release_notes_source is request (default) or changelog; ignored for none. Never written to an audit row.`,
      ),
    cosignatures: z
      .array(
        z.object({
          key: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
            .describe("The co-signing key's name (see release_cosign_key_list)."),
          file: z
            .string()
            .regex(/^[A-Za-z0-9][A-Za-z0-9._/+-]{0,189}$/)
            .describe(
              "The file this signature is over: the key's signed file (`manifest.json`) or a `binaries[*].filename` of that manifest, by its path in the artifact.",
            ),
          signature_b64: z
            .string()
            .min(1)
            .max(4096)
            .describe(
              "Base64 of the raw DER ECDSA signature, exactly the bytes of the `<file>.sig` file.",
            ),
        }),
      )
      .max(100)
      .optional()
      .describe(
        "One entry per FILE: `manifest.json` and EVERY binary its manifest lists, no extra and no " +
          "duplicate. Made off-instance with the key your clients pin, over the exact bytes of each " +
          "file, after the release is approved. The release lane verifies each under that key's " +
          "configured public key and publishes `<file>.sig` with exactly the decoded bytes. With " +
          "`dry_run` they are optional (checked when given).",
      ),
  }),
  output: requestView,
  effect: "write",
  // The notes can be 100,000 characters of free text: the audit row never carries them.
  logOmitFields: ["notes"],
  auth: { type: "token", minRole: "operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/release-requests" },
  mcp: false,
  async handler(ctx, i) {
    // The op is open to an operator for a dry run only: asking the lane to sign needs release_operator.
    if (!i.dry_run && !roleSatisfies(orgRole(ctx.principal), "release_operator")) {
      throw new OpError(
        "forbidden",
        "requesting a release needs release_operator (a dry run needs operator)",
      );
    }
    if ((await getFreeze(ctx.db, ctx.scope)).frozen) {
      throw new OpError("conflict", "this org or project is frozen; releases are paused");
    }
    // A lane this process supervises may be down or restarting: say so by name rather than queue
    // a request nothing is there to claim.
    const lane = ctx.releaseLane?.availability();
    if (lane && !lane.ok) {
      throw new OpError("unavailable", `${lane.code}: ${lane.message}`, {
        code: lane.code,
        state: lane.state,
      });
    }
    if (i.await_cosignatures && (i.dry_run || (i.cosignatures?.length ?? 0) > 0)) {
      throw new OpError(
        "invalid_input",
        "await_cosignatures asks the lane to sign and wait for signatures: not with dry_run or cosignatures",
      );
    }
    const run = await getRun(ctx.db, ctx.scope, i.run_id);
    if (!run) throw new OpError("not_found", "no such run in this project");
    assertTryRunVisible(ctx, run);
    const row = await createReleaseRequest(ctx.db, ctx.scope, {
      runId: i.run_id,
      tag: i.tag,
      artifacts: i.artifacts,
      ...(i.cosignatures ? { cosignatures: i.cosignatures } : {}),
      ...(i.await_cosignatures ? { awaitCosignatures: true } : {}),
      ...(i.dry_run ? { dryRun: true } : {}),
      ...(i.notes ? { notes: i.notes } : {}),
      requestedBy: `${ctx.principal.kind}:${ctx.principal.id}`,
    });
    return view(row);
  },
});

export const getReleaseRequestOp = defineOp({
  name: "get_release_request",
  summary: "The state of a release request: pending, signed, or refused with a reason.",
  description:
    "Returns one release request by id: its status (pending, claimed, signed, refused, error), the " +
    "refusal reason as a short code when the release lane refused it, and the key id when it " +
    "signed, and for a signed request `provenance`: the lane's signed DSSE envelope as JSON text " +
    "(null otherwise), which a consumer verifies against the pinned public key, and the " +
    "co-signature status (present, verified, missing, invalid) with public-key fingerprints " +
    "only. Needs one project and release_operator or admin. Read-only.",
  input: z.object({ id: z.string().min(1).max(40) }),
  output: getView,
  effect: "read",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "GET", path: "/release-requests/{id}" },
  async handler(ctx, i) {
    const r = await getReleaseRequest(ctx.db, ctx.scope, i.id);
    if (!r) throw new OpError("not_found", "no such release request");
    return {
      ...view(r),
      provenance: provenanceOf(r),
      plan: planOf(r),
      awaiting_cosignatures: await awaitingOf(ctx.db, ctx.scope, r),
    };
  },
});

export const getReleaseApprovalOp = defineOp({
  name: "get_release_approval",
  summary:
    "The release approval a run holds: the manifest digest approved and the lane config version.",
  description:
    "Returns what the human approvals of a run's release environment (the project's signing " +
    "environment) bind: `manifest_sha256` (the digest of the artifact set that will be signed, " +
    "release/manifest.ts), `lane_config_version`, `approved_at` and `statement_hash`. A client " +
    "that co-signs reads it AFTER the approval, downloads the files (`get_artifact_file`), checks " +
    "that its own hash of the manifest matches, signs, and only then calls `request_release` with " +
    "the `cosignatures`. `approved` is true while at least one approval is unspent and unexpired; " +
    "then the top-level fields are the newest such approval's (an approval covers one manifest: " +
    "`approvals` lists every approver of that same manifest), otherwise they are null. The " +
    "approval is read from the main database, where it was recorded; the release lane re-checks " +
    "it when it signs. Needs one project and release_operator or admin; the run must be in the " +
    "caller's project. Read-only. Not available over MCP.",
  input: z.object({ run_id: z.string().min(1).max(64) }),
  output: z.object({
    approved: z.boolean().describe("True while an unspent, unexpired release approval exists."),
    environment: z
      .string()
      .describe("The approval environment: the project's signing environment."),
    manifest_sha256: z
      .string()
      .nullable()
      .describe("sha256 hex of the canonical manifest of the artifacts approved."),
    lane_config_version: z
      .int()
      .nullable()
      .describe(
        "The release lane's config version the approver saw; the lane refuses if it moved.",
      ),
    approved_at: z.string().nullable().describe("When the newest of those approvals was recorded."),
    statement_hash: z
      .string()
      .nullable()
      .describe("sha256 hex of that approval's canonical statement."),
    expires_at: z.string().nullable().describe("When that approval stops counting."),
    approvals: z.array(
      z.object({
        person: z.string(),
        statement_hash: z.string(),
        approved_at: z.string(),
      }),
    ),
  }),
  effect: "read",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "GET", path: "/runs/{run_id}/release-approval" },
  mcp: false,
  async handler(ctx, i) {
    const run = await getRun(ctx.db, ctx.scope, i.run_id);
    if (!run) throw new OpError("not_found", "no such run in this project");
    assertTryRunVisible(ctx, run);
    const environment = (await getProjectSigning(ctx.db, ctx.scope)).environment;
    const now = ctx.now();
    const valid: {
      statement: { manifest_sha256: string; lane_config_version: number };
      hash: string;
      at: number;
      expires: number;
      person: string;
    }[] = [];
    for (const r of await listEnvironmentRecords(ctx.db, ctx.scope.orgId, i.run_id, environment)) {
      if (r.spentAt !== null || r.expiresAt <= now) continue;
      let statement;
      try {
        const parsed = releaseStatementSchema.safeParse(JSON.parse(r.statement));
        if (!parsed.success) continue;
        statement = parsed.data;
      } catch {
        continue;
      }
      // Only a statement of this project and this run: nothing else counts for it.
      if (statement.run_id !== i.run_id) continue;
      valid.push({
        statement,
        hash: r.statementHash,
        at: r.createdAt,
        expires: r.expiresAt,
        person: r.person,
      });
    }
    const newest = valid.toSorted((x, y) => y.at - x.at)[0];
    if (!newest) {
      return {
        approved: false,
        environment,
        manifest_sha256: null,
        lane_config_version: null,
        approved_at: null,
        statement_hash: null,
        expires_at: null,
        approvals: [],
      };
    }
    return {
      approved: true,
      environment,
      manifest_sha256: newest.statement.manifest_sha256,
      lane_config_version: newest.statement.lane_config_version,
      approved_at: iso(newest.at)!,
      statement_hash: newest.hash,
      expires_at: iso(newest.expires)!,
      approvals: valid
        .filter((v) => v.statement.manifest_sha256 === newest.statement.manifest_sha256)
        .toSorted((x, y) => x.at - y.at)
        .map((v) => ({ person: v.person, statement_hash: v.hash, approved_at: iso(v.at)! })),
    };
  },
});

export const submitReleaseCosignaturesOp = defineOp({
  name: "submit_release_cosignatures",
  summary: "Hand the release lane the co-signature files of a release it holds as a draft.",
  description:
    "For a release the lane holds for signatures (a request with no `cosignatures` in a project with a pinned key, or with `await_cosignatures`): the lane signed it and keeps the GitHub " +
    "release a draft. The maintainer signs the exact bytes offline with the key the clients pin " +
    "(`openssl dgst -sha256 -sign key.pem -out <file>.sig <file>`) and sends the `.sig` files " +
    "here, one per missing asset in `get_release_request.awaiting_cosignatures`, named by that " +
    "asset (`manifest.json.sig`, `<binary>.sig`) with `signature_b64` the base64 of the file's raw " +
    "DER bytes. An asset the request does not wait for, a repeat, or a missing one is refused at " +
    "once. Otherwise a new request is queued, and the release lane alone verifies every signature " +
    "under the pinned public key over the bytes whose digests it attested, uploads them next to " +
    "their files, re-downloads and hashes every asset, and only then publishes the release. A " +
    "wrong key, wrong bytes or a bad encoding is refused by the lane with a reason; the draft " +
    "stays. Poll get_release_request on the returned id. Needs release_operator; audited. Not " +
    "available over MCP.",
  input: z.object({
    id: z
      .string()
      .min(1)
      .max(40)
      .describe("The held release request (its id from request_release)."),
    signatures: z
      .array(
        z.object({
          asset: z
            .string()
            .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/)
            .describe("The `.sig` asset name, as listed in `awaiting_cosignatures`."),
          signature_b64: z.string().min(1).max(4096),
        }),
      )
      .min(1)
      .max(100),
  }),
  output: requestView,
  effect: "write",
  auth: { type: "token", minRole: "release_operator" },
  untrustedOutput: false,
  scope: "project",
  http: { method: "POST", path: "/release-requests/{id}/cosignatures" },
  mcp: false,
  async handler(ctx, i) {
    if (!roleSatisfies(orgRole(ctx.principal), "release_operator")) {
      throw new OpError("forbidden", "submitting co-signatures needs release_operator");
    }
    if ((await getFreeze(ctx.db, ctx.scope)).frozen) {
      throw new OpError("conflict", "this org or project is frozen; releases are paused");
    }
    const lane = ctx.releaseLane?.availability();
    if (lane && !lane.ok) {
      throw new OpError("unavailable", `${lane.code}: ${lane.message}`, {
        code: lane.code,
        state: lane.state,
      });
    }
    const held = await getReleaseRequest(ctx.db, ctx.scope, i.id);
    if (!held) throw new OpError("not_found", "no such release request");
    const waiting = await awaitingOf(ctx.db, ctx.scope, held);
    if (waiting.length === 0) {
      throw new OpError("conflict", "this release request is not waiting for co-signatures");
    }
    // One at a time: a request for this run still being worked on settles first.
    const busy = (await listRunReleaseRequestsAfter(ctx.db, ctx.scope, held.runId, held.id)).some(
      (x) => x.status === "pending" || x.status === "claimed",
    );
    if (busy) throw new OpError("conflict", "a request for this release is still being processed");
    const byAsset = new Map(waiting.map((w) => [w.asset, w]));
    const seen = new Set<string>();
    const carried: { key: string; file: string; signature_b64: string }[] = [];
    for (const sig of i.signatures) {
      const want = byAsset.get(sig.asset);
      if (!want) {
        throw new OpError(
          "invalid_input",
          `${sig.asset} is not a signature this release waits for`,
          {
            code: "cosign_unknown_asset",
            awaiting: waiting.map((w) => w.asset),
          },
        );
      }
      if (seen.has(sig.asset)) {
        throw new OpError("invalid_input", `${sig.asset} is given twice`, {
          code: "cosign_duplicate",
        });
      }
      seen.add(sig.asset);
      carried.push({ key: want.key, file: want.file, signature_b64: sig.signature_b64 });
    }
    const missing = waiting.map((w) => w.asset).filter((a) => !seen.has(a));
    if (missing.length > 0) {
      throw new OpError("invalid_input", `missing signatures: ${missing.join(", ")}`, {
        code: "cosign_missing",
        missing,
      });
    }
    const row = await createReleaseRequest(ctx.db, ctx.scope, {
      runId: held.runId,
      tag: held.tag,
      artifacts: JSON.parse(held.artifacts) as string[],
      cosignatures: carried,
      ...(held.notes ? { notes: held.notes } : {}),
      requestedBy: `${ctx.principal.kind}:${ctx.principal.id}`,
    });
    return view(row);
  },
});
