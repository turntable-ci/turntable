import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalGatesPanel } from "../src/features/runs/approval-gates-section";
import type { Role } from "../src/lib/roles";

const gates = [
  {
    name: "migration-approval",
    onUnapproved: "wait" as const,
    minRole: "admin" as const,
    approved: null,
  },
];
const approvals = [
  {
    gate: "migration-approval",
    sha: "a".repeat(40),
    approvedBy: "member:u1",
    approvedAt: "2026-11-30T00:00:00.000Z",
    revokedAt: null,
  },
];
const render = (role: Role | null, canDefine: boolean) =>
  renderToStaticMarkup(
    <ApprovalGatesPanel
      gates={gates}
      approvals={approvals}
      canDefine={canDefine}
      role={role}
      busy={false}
      error={null}
      onDefine={() => {}}
      onDelete={() => {}}
      onApprove={() => {}}
    />,
  );

describe("approval gates panel", () => {
  test("an admin sees the approve form, recorded approvals and the add form", () => {
    const html = render("admin", true);
    expect(html).toContain("migration-approval");
    expect(html).toContain("Approve");
    expect(html).toContain("approved by member:u1");
    expect(html).toContain("Add gate");
  });
  test("a member cannot approve an admin gate and cannot define gates", () => {
    const html = render("member", false);
    expect(html).not.toContain("Approve</button>");
    expect(html).not.toContain("Add gate");
    expect(html).toContain("approved by member:u1");
  });
});
