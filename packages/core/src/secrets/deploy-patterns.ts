// The shipped deploy-shaped name patterns (#657). No imports, so the settings registry can read it.
/** Glob patterns (`*` matches any run of characters, case-insensitive) that count as deploy-shaped. */
export const DEFAULT_DEPLOY_NAME_PATTERNS: readonly string[] = [
  "CLOUDFLARE_*",
  "*_DEPLOY",
  "*_DEPLOY_*",
  "DEPLOY_*",
  "*_PUBLISH_*",
  "PUBLISH_*",
  "PROD_*DATABASE_URL",
  "PRODUCTION_*DATABASE_URL",
  "NPM_TOKEN",
  "*_OAUTH_TOKEN",
];
