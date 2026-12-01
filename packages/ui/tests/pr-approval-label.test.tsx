import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PrApprovalLabel } from "../src/api/client";
import { labelProblem, PrApprovalLabelPanel } from "../src/features/runs/pr-approval-label-section";

const cur = (over: Partial<PrApprovalLabel> = {}): PrApprovalLabel => ({
  label: "ci:approved",
  source: "db",
  locked: false,
  lockedBy: null,
  ...over,
});
const html = (current: PrApprovalLabel, canEdit: boolean) =>
  renderToStaticMarkup(
    <PrApprovalLabelPanel
      current={current}
      canEdit={canEdit}
      busy={false}
      error={null}
      onSave={() => {}}
    />,
  );

describe("pr approval label panel", () => {
  test("an owner sees the value, its source and an input", () => {
    const h = html(cur(), true);
    expect(h).toContain("ci:approved");
    expect(h).toContain("set by this page");
    expect(h).toContain("<input");
  });
  test("a lock is read-only and names where it is set", () => {
    const h = html(
      cur({ source: "env", locked: true, lockedBy: "TURNTABLE_PR_APPROVAL_LABEL" }),
      true,
    );
    expect(h).toContain("Read-only");
    expect(h).toContain("TURNTABLE_PR_APPROVAL_LABEL");
    expect(h).not.toContain("<input");
  });
  test("a non-owner gets no form", () => {
    expect(html(cur(), false)).not.toContain("<input");
  });
  test("off shows as off", () => {
    expect(html(cur({ label: "", source: "default" }), true)).toContain("off");
  });
  test("the value check mirrors the server", () => {
    expect(labelProblem("ci:approved")).toBeNull();
    expect(labelProblem("")).toBeNull();
    expect(labelProblem(" x")).not.toBeNull();
    expect(labelProblem("a,b")).not.toBeNull();
    expect(labelProblem("x".repeat(51))).not.toBeNull();
  });
});
