import { describe, expect, it } from "vitest";
import {
  OPERATOR_COMMENT_AUTHOR as OperatorCommentAuthorMain,
  describeOperatorCommentAuthor as describeOperatorCommentAuthorMain,
  isOperatorCommentAuthor as isOperatorCommentAuthorMain,
} from "../index.js";
import {
  OPERATOR_COMMENT_AUTHOR as OperatorCommentAuthorGate,
  describeOperatorCommentAuthor as describeOperatorCommentAuthorGate,
  isOperatorCommentAuthor as isOperatorCommentAuthorGate,
} from "../index.gate.js";

/*
FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
The engine-core merge-gate vitest project resolves @fusion/core through index.gate.ts, so a one-barrel
export is a TypeError inside the merge gate that local lint/typecheck/build never see. This parity pin
copies the shape of the agent-text-charset barrel test: both specifiers must resolve to the SAME
function and constant identities.
*/
describe("comment-author barrel parity", () => {
  it("exposes the same functions from BOTH barrels (index + index.gate stay in sync)", () => {
    expect(isOperatorCommentAuthorMain).toBe(isOperatorCommentAuthorGate);
    expect(describeOperatorCommentAuthorMain).toBe(describeOperatorCommentAuthorGate);
    expect(OperatorCommentAuthorMain).toBe(OperatorCommentAuthorGate);
    // Identity over a live call so a re-export wrapper cannot pass while behaving differently.
    expect(isOperatorCommentAuthorMain("user")).toBe(true);
    expect(isOperatorCommentAuthorGate("user")).toBe(true);
    expect(describeOperatorCommentAuthorGate("agent-x")).toBe("agent");
  });
});