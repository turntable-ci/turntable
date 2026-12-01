import { getOrgById, getProject, listRepos } from "../../db/repos";
import { defineOp } from "../define";
import { OpError } from "../errors";
import { setupPromptsInput, setupPromptsOutput, buildSetupPrompts } from "../setup-prompts";
import { buildWorkflowPreview } from "./onboarding-repos";

export const getSetupPrompts = defineOp({
  name: "get_setup_prompts",
  summary: "Agent prompts and human checklists for project setup, the secret provider and mapping.",
  description:
    "Returns, for the project, three copy-ready prompts for the user's coding agent (check what " +
    "Turntable will run, prepare a read-only password-manager service account scoped to one vault, " +
    "create the secret items) each with the short checklist of passkey steps only a person can do. " +
    "Filled in with the real org, project and repo, and `needed_names` from `preview_workflows` " +
    "(secrets of jobs that will run, names only). Takes an optional `vault` name. No secret value " +
    "or token is ever read or returned. Read-only.",
  input: setupPromptsInput,
  output: setupPromptsOutput,
  effect: "read",
  auth: { type: "token", minRole: "reader" },
  // Names come from workflow files.
  untrustedOutput: true,
  scope: "project",
  http: { method: "GET", path: "/setup-prompts" },
  async handler(ctx, i) {
    if (!ctx.scope.projectId) throw new OpError("invalid_input", "a project is required");
    const scope = { orgId: ctx.scope.orgId, projectId: ctx.scope.projectId };
    const org = await getOrgById(ctx.db, scope.orgId);
    const project = await getProject(ctx.db, { orgId: scope.orgId }, scope.projectId);
    if (!org || !project) throw new OpError("not_found", "no such project");
    const repo = (await listRepos(ctx.db, scope)).find((r) => r.forge === "github");
    // The provider prompt needs no preview, so an unreadable one (no binding, no GitHub App, rate
    // limit) must not hide it. The prompts then tell the agent to read the workflows itself.
    const preview =
      i.preview === "no"
        ? null
        : await buildWorkflowPreview(ctx).catch((e: unknown) => {
            if (e instanceof OpError) return null;
            throw e;
          });
    return buildSetupPrompts({
      org: org.slug,
      project: project.slug,
      repo: repo ? `${repo.owner}/${repo.repo}` : null,
      vault: i.vault,
      preview,
    });
  },
});
