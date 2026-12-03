// Approving a run held for an untrusted author from the run page (#668).
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApproveResult, StepUpProof } from "../src/api/types";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeldRunSummary } from "../src/features/runs/approval";
import {
  approveDisabledReason,
  approveHeldRun,
  forgeDiffUrl,
  trustSummary,
} from "../src/lib/held-run";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const HASH = "b".repeat(64);

describe("the held run summary", () => {
  test("shows the author, the sha, a diff link and the trust summary", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <HeldRunSummary
          run={{
            actor: "mallory",
            sha: SHA,
            prNumber: 7,
            trustClass: "untrusted_pr",
            trust: { reasons: [], workflowHash: HASH, decidedAt: null },
          }}
          repo="acme/api"
        />
      </TooltipProvider>,
    );
    expect(html).toContain("mallory");
    expect(html).toContain(SHA.slice(0, 12));
    expect(html).toContain(`href="https://github.com/acme/api/commit/${SHA}"`);
    expect(html).toContain(`href="https://github.com/acme/api/commit/${SHA}"`);
    expect(html).toContain("View the diff");
    expect(html).toContain("Untrusted PR");
    expect(html).toContain("No secrets.");
    expect(html).toContain("No write token.");
  });

  test("an unknown author and an odd repo render as text, never as a link", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <HeldRunSummary
          run={{ actor: "", sha: SHA, prNumber: null, trustClass: "untrusted_pr", trust: null }}
          repo="javascript:alert(1)"
        />
      </TooltipProvider>,
    );
    expect(html).toContain("unknown");
    expect(html).not.toContain("href=");
    expect(html).toContain(SHA.slice(0, 12));
  });

  test("the diff link is always bound to the sha being approved, never the PR's current head", () => {
    const other = "c".repeat(40);
    expect(forgeDiffUrl("acme/api", SHA)).toBe(`https://github.com/acme/api/commit/${SHA}`);
    expect(forgeDiffUrl("acme/api", other)).toBe(`https://github.com/acme/api/commit/${other}`);
    expect(forgeDiffUrl("acme/api", SHA)).not.toBe(forgeDiffUrl("acme/api", other));
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <HeldRunSummary
          run={{
            actor: "m",
            sha: SHA,
            prNumber: 7,
            trustClass: "untrusted_pr",
            trust: { reasons: [], workflowHash: HASH, decidedAt: null },
          }}
          repo="acme/api"
        />
      </TooltipProvider>,
    );
    expect(html).not.toContain("/pull/");
    expect(html).toContain(`/commit/${SHA}`);
    expect(forgeDiffUrl("acme/api", "not-a-sha")).toBeNull();
    expect(forgeDiffUrl("acme/../x", SHA)).toBeNull();
    expect(forgeDiffUrl(null, SHA)).toBeNull();
  });

  test("the approve button waits for whoami, so a session click always carries a step-up", () => {
    const on = { allowed: true, reason: "", bindable: true, whoamiLoaded: true };
    expect(approveDisabledReason(on)).toBe("");
    expect(approveDisabledReason({ ...on, whoamiLoaded: false })).toBe("Checking who you are.");
    expect(approveDisabledReason({ ...on, allowed: false, reason: "no" })).toBe("no");
    expect(approveDisabledReason({ ...on, bindable: false })).toContain("no recorded sha");
  });

  test("an untrusted run never gets secrets or a write token", () => {
    expect(trustSummary("untrusted_pr").never).toEqual(
      expect.arrayContaining(["No secrets.", "No write token."]),
    );
  });
});

function fakeApi(passkeys = [{ approver: "key-1", passkeyId: "cred-1" }]) {
  const calls: { op: string; args: unknown }[] = [];
  const api = {
    stepUpChallenge: async (args: { action: string; input: Record<string, unknown> }) => {
      calls.push({ op: "stepUpChallenge", args });
      return { id: "step-up-1", challenge: "chal", rpId: "ci.example.test", passkeys };
    },
    approveRun: async (args: {
      runId: string;
      headSha: string;
      workflowHash: string;
      stepUp?: StepUpProof;
    }): Promise<ApproveResult> => {
      calls.push({ op: "approveRun", args });
      return {
        runId: args.runId,
        state: "queued",
        releasedJobs: 2,
        approvedBy: "session:u1",
        headSha: args.headSha,
        workflowHash: args.workflowHash,
      };
    },
  };
  return { api, calls };
}
const signer = async (o: { challenge: string; rpId: string; passkeyId: string }) => ({
  credential_id: o.passkeyId,
  client_data_json: `cd-${o.challenge}`,
  authenticator_data: `ad-${o.rpId}`,
  signature: "sig",
});

describe("approving from the run page", () => {
  test("a session steps up for exactly this run, sha and workflow, then approves with it", async () => {
    const { api, calls } = fakeApi();
    const r = await approveHeldRun(
      api as never,
      { runId: "run-1", headSha: SHA, workflowHash: HASH, session: true },
      signer,
    );
    expect(r).toMatchObject({ state: "queued", releasedJobs: 2 });
    expect(calls).toEqual([
      {
        op: "stepUpChallenge",
        args: {
          action: "approve_run",
          input: { run_id: "run-1", head_sha: SHA, workflow_hash: HASH },
        },
      },
      {
        op: "approveRun",
        args: {
          runId: "run-1",
          headSha: SHA,
          workflowHash: HASH,
          stepUp: {
            id: "step-up-1",
            approver: "key-1",
            signature: {
              credential_id: "cred-1",
              client_data_json: "cd-chal",
              authenticator_data: "ad-ci.example.test",
              signature: "sig",
            },
          },
        },
      },
    ]);
  });

  test("with no passkey of theirs, nothing is approved", async () => {
    const { api, calls } = fakeApi([]);
    await expect(
      approveHeldRun(
        api as never,
        { runId: "run-1", headSha: SHA, workflowHash: HASH, session: true },
        signer,
      ),
    ).rejects.toThrow(/No passkey/);
    expect(calls.map((c) => c.op)).toEqual(["stepUpChallenge"]);
  });

  test("a cancelled passkey prompt approves nothing", async () => {
    const { api, calls } = fakeApi();
    await expect(
      approveHeldRun(
        api as never,
        { runId: "run-1", headSha: SHA, workflowHash: HASH, session: true },
        async () => {
          throw new Error("Signing was cancelled");
        },
      ),
    ).rejects.toThrow(/cancelled/);
    expect(calls.map((c) => c.op)).toEqual(["stepUpChallenge"]);
  });

  test("a token caller approves without a step-up, as before", async () => {
    const { api, calls } = fakeApi();
    await approveHeldRun(
      api as never,
      { runId: "run-1", headSha: SHA, workflowHash: HASH, session: false },
      signer,
    );
    expect(calls).toEqual([
      { op: "approveRun", args: { runId: "run-1", headSha: SHA, workflowHash: HASH } },
    ]);
  });
});
