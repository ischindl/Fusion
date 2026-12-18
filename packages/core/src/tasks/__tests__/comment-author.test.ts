import { describe, expect, it } from "vitest";
import {
  OPERATOR_COMMENT_AUTHOR,
  describeOperatorCommentAuthor,
  isOperatorCommentAuthor,
} from "../comment-author.js";

/*
FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
The author data-state census from the card's Surface Enumeration: the canonical operator identity, a
whitespace-padded form, undefined/blank/whitespace-only, agent and system identities, a shell username,
and a display name. The predicate maps exactly one class to operator; everything else is non-operator
(the strict direction - the looser taskCommentAuthorType routing vocabulary maps blanks and unknowns
the OPPOSITE way and is deliberately not consulted here).
*/
describe("isOperatorCommentAuthor", () => {
  it("accepts only the canonical operator identity, whitespace-padded", () => {
    expect(OPERATOR_COMMENT_AUTHOR).toBe("user");
    expect(isOperatorCommentAuthor("user")).toBe(true);
    expect(isOperatorCommentAuthor(" user ")).toBe(true);
    expect(isOperatorCommentAuthor(OPERATOR_COMMENT_AUTHOR)).toBe(true);
  });

  it("refuses agent, system, shell-username, and display-name authors", () => {
    expect(isOperatorCommentAuthor("agent")).toBe(false);
    expect(isOperatorCommentAuthor("agent-bfca6568")).toBe(false);
    expect(isOperatorCommentAuthor("system")).toBe(false);
    expect(isOperatorCommentAuthor("schindler")).toBe(false);
    expect(isOperatorCommentAuthor("alex")).toBe(false);
    expect(isOperatorCommentAuthor(" User ")).toBe(false);
  });

  it("refuses blank, whitespace-only, and non-string authors", () => {
    expect(isOperatorCommentAuthor(undefined)).toBe(false);
    expect(isOperatorCommentAuthor("")).toBe(false);
    expect(isOperatorCommentAuthor("   ")).toBe(false);
    expect(isOperatorCommentAuthor(null)).toBe(false);
    expect(isOperatorCommentAuthor(42)).toBe(false);
  });
});

describe("describeOperatorCommentAuthor", () => {
  it("labels the operator class", () => {
    expect(describeOperatorCommentAuthor("user")).toBe("operator");
    expect(describeOperatorCommentAuthor(" user ")).toBe("operator");
  });

  it("labels agent and system identities as the agent class", () => {
    expect(describeOperatorCommentAuthor("agent")).toBe("agent");
    expect(describeOperatorCommentAuthor("agent-bfca6568")).toBe("agent");
    expect(describeOperatorCommentAuthor("system")).toBe("agent");
    expect(describeOperatorCommentAuthor(" System ")).toBe("agent");
  });

  it("labels everything else, including blanks and non-strings, as attribution", () => {
    expect(describeOperatorCommentAuthor("alex")).toBe("attribution");
    expect(describeOperatorCommentAuthor("schindler")).toBe("attribution");
    expect(describeOperatorCommentAuthor("")).toBe("attribution");
    expect(describeOperatorCommentAuthor("   ")).toBe("attribution");
    expect(describeOperatorCommentAuthor(undefined)).toBe("attribution");
    expect(describeOperatorCommentAuthor(null)).toBe("attribution");
  });
});