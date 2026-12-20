import { describe, expect, it } from "vitest";
import {
  OPERATOR_COMMENT_ORIGINS,
  TASK_COMMENT_ORIGINS,
  isOperatorAuthenticatedCommentOrigin,
  resolveTaskCommentOrigin,
  type TaskCommentOrigin,
} from "../types/task/task-log.js";

/*
FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
The origin vocabulary is closed and case-sensitive on purpose. A case-folding write could reintroduce the
same string-matching hole that this card removes, so the table pins both acceptance and refusal.
*/

describe("task comment origin vocabulary", () => {
  it("declares the closed origin set and exactly two operator-class values", () => {
    expect(TASK_COMMENT_ORIGINS).toEqual([
      "operator-terminal",
      "board-http",
      "agent-shell",
      "agent-session",
      "external-sync",
      "unknown",
    ]);
    expect(OPERATOR_COMMENT_ORIGINS).toEqual(["operator-terminal", "board-http"]);
  });

  it.each([
    [undefined, "unknown", false],
    ["operator-terminal", "operator-terminal", true],
    ["board-http", "board-http", true],
    ["agent-shell", "agent-shell", false],
    ["agent-session", "agent-session", false],
    ["external-sync", "external-sync", false],
    ["OPERATOR-TERMINAL", "unknown", false],
    [{}, "unknown", false],
    [42, "unknown", false],
    ["", "unknown", false],
  ] as const)("coerces %s to %s and accepts=%s", (input, expectedOrigin, accepted) => {
    const origin = resolveTaskCommentOrigin(input);
    expect(origin).toBe(expectedOrigin);
    expect(isOperatorAuthenticatedCommentOrigin(origin)).toBe(accepted);
  });

  it("does not case-fold or trim a recognized origin", () => {
    expect(resolveTaskCommentOrigin(" board-http ")).toBe("unknown");
    expect(resolveTaskCommentOrigin("Board-Http")).toBe("unknown");
  });

  it("types every declared value as a TaskCommentOrigin", () => {
    const values: TaskCommentOrigin[] = [...TASK_COMMENT_ORIGINS];
    expect(values).toHaveLength(6);
  });
});
