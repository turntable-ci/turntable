// Deploy- and publish-shaped secret names (#657). A credential called CLOUDFLARE_API_TOKEN or
// NPM_TOKEN is not a CI secret like the others: in a project that runs next to another CI, or for
// PR-class jobs, it is a credential nobody meant to expose. So a save with such a name is
// scoped narrow by default (protected class, a named environment) and returns a warning, unless
// the caller opts out on purpose. The opt-out is audited and the list marks it.
import { DEFAULT_DEPLOY_NAME_PATTERNS } from "./deploy-patterns";
import type { SecretPolicyInput } from "./vault";
import { VaultInputError } from "./vault";

export { DEFAULT_DEPLOY_NAME_PATTERNS };

/** The only class a deploy-shaped secret gets unless the caller opts out. */
export const DEPLOY_DEFAULT_CLASSES: readonly string[] = ["protected"];

/**
 * Case-insensitive glob match where `*` is any run of characters. A linear segment matcher (no
 * regex), so a pattern with many stars cannot backtrack catastrophically.
 */
export function globMatches(pattern: string, name: string): boolean {
  const segs = pattern
    .toLowerCase()
    .split("*")
    .filter((x, i, all) => x !== "" || i === 0 || i === all.length - 1);
  const n = name.toLowerCase();
  if (segs.length === 1) return n === segs[0];
  const first = segs[0]!;
  const last = segs[segs.length - 1]!;
  if (!n.startsWith(first) || n.length < first.length + last.length || !n.endsWith(last))
    return false;
  let pos = first.length;
  const end = n.length - last.length;
  for (const seg of segs.slice(1, -1)) {
    const at = n.indexOf(seg, pos);
    if (at < 0 || at + seg.length > end) return false;
    pos = at + seg.length;
  }
  return true;
}

/** Whether the name matches any pattern. */
export function isDeployShaped(patterns: readonly string[], name: string): boolean {
  return patterns.some((p) => globMatches(p, name));
}

/** A secret is broadly scoped when it could be used by a class other than protected, or from no environment. */
export function isBroadScope(i: {
  trust_classes: readonly string[];
  environment: string | null;
}): boolean {
  return i.environment === null || i.trust_classes.some((c) => c !== "protected");
}

export interface DeployPolicyResult {
  deployShaped: boolean;
  /** The classes to store (the caller's, or the narrow default). */
  policy: SecretPolicyInput;
  /** True when a deploy-shaped name was saved broadly on the caller's explicit say-so. */
  optedOut: boolean;
  warnings: string[];
}

/**
 * Applies the rule to one save. A deploy-shaped name without `allowBroadScope` gets the protected
 * class only, needs an environment, and is refused when it asks for any other class.
 */
export function applyDeployPolicy(
  patterns: readonly string[],
  i: {
    name: string;
    environment: string | null | undefined;
    trustClasses?: readonly string[] | undefined;
    destinations?: readonly string[] | undefined;
    allowBroadScope?: boolean | undefined;
  },
): DeployPolicyResult {
  const plain: SecretPolicyInput = { trustClasses: i.trustClasses, destinations: i.destinations };
  if (!isDeployShaped(patterns, i.name)) {
    return { deployShaped: false, policy: plain, optedOut: false, warnings: [] };
  }
  const warnings = [
    `${i.name} looks like a deploy or publish credential: it is stored for the protected class only and needs a named environment. Pass allow_broad_scope to widen it (audited).`,
  ];
  if (i.allowBroadScope) {
    const broad =
      i.environment == null ||
      (i.trustClasses ?? ["protected", "release"]).some((c) => c !== "protected");
    return {
      deployShaped: true,
      policy: plain,
      optedOut: broad,
      warnings: broad
        ? [`${i.name} is a deploy-shaped name saved with a broad scope; this opt-out is audited.`]
        : warnings,
    };
  }
  if (i.environment == null) {
    throw new VaultInputError(
      `${i.name} looks like a deploy or publish credential: name an environment, or pass allow_broad_scope to save it without one`,
    );
  }
  const asked = i.trustClasses ?? DEPLOY_DEFAULT_CLASSES;
  if (asked.some((c) => c !== "protected")) {
    throw new VaultInputError(
      `${i.name} looks like a deploy or publish credential: only the protected class is allowed unless allow_broad_scope is passed`,
    );
  }
  return {
    deployShaped: true,
    policy: { trustClasses: DEPLOY_DEFAULT_CLASSES, destinations: i.destinations },
    optedOut: false,
    warnings,
  };
}
