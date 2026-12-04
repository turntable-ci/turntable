// The approver trust of the old single-process wiring, for tests that are about something else than
// where trust comes from: keys and policy read from the database. A lane test of its own trust
// (release-approver-trust.test.ts) uses the pinned one.
import type { ApprovalTrust } from "../../src/approvals/verifier";
import { dbKeyStore } from "../../src/approvals/store";
import type { Db } from "../../src/db";
import { getEnvPolicy, getKeyPolicy } from "../../src/db/repos";

export const dbTrust = (db: Db): ApprovalTrust => ({
  keys: (orgId) => dbKeyStore(db, orgId),
  envPolicy: (orgId, env) => getEnvPolicy(db, orgId, env),
  keyPolicy: (orgId) => getKeyPolicy(db, orgId),
});
