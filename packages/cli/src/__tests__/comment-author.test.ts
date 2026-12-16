/*
FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
Unit tier for the CLI author resolver: pure env in, verdict out. Every row passes an EXPLICIT env object,
never the ambient process env - the test runner itself runs inside an agent shell (PI_SESSION_ID is set in
the executor's own environment), so an unpinned row would be green on CI and red for Fusion's own agents.
*/
import { describe, expect, it } from "vitest";
import {
  COMMENT_AUTHOR_UNPROVEN,
  FUSION_AGENT_SESSION_MARKER,
  resolveCommentAuthor,
} from "../comment-author.js";

const PI_AGENT_ENV: NodeJS.ProcessEnv = { PI_SESSION_ID: "sess-abc" };
const OPERATOR_ENV: NodeJS.ProcessEnv = { USER: "schindler", LOGNAME: "schindler" };

describe("operator-cli arm keeps today's contract", () => {
  it("comment resolves the explicit author when given", () => {
    const r = resolveCommentAuthor({ kind: "comment", explicit: "alice", env: OPERATOR_ENV });
    expect(r).toEqual({ ok: true, author: "alice", callerKind: "operator-cli" });
  });

  it("comment falls back to USER when no author is given", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: OPERATOR_ENV });
    expect(r).toEqual({ ok: true, author: "schindler", callerKind: "operator-cli" });
  });

  it("comment falls back to LOGNAME when USER is absent", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: { LOGNAME: "logname-user" } });
    expect(r).toEqual({ ok: true, author: "logname-user", callerKind: "operator-cli" });
  });

  it("comment falls back to the literal user when neither USER nor LOGNAME exists", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: {} });
    expect(r).toEqual({ ok: true, author: "user", callerKind: "operator-cli" });
  });

  it("steer resolves the literal user with no explicit author", () => {
    const r = resolveCommentAuthor({ kind: "steer", env: OPERATOR_ENV });
    expect(r).toEqual({ ok: true, author: "user", callerKind: "operator-cli" });
  });

  it("steer never refuses on the operator arm, even for a human-named explicit author", () => {
    const r = resolveCommentAuthor({ kind: "steer", explicit: "alex", env: OPERATOR_ENV });
    expect(r).toEqual({ ok: true, author: "alex", callerKind: "operator-cli" });
  });

  it("a CI environment without any session marker is still the operator terminal", () => {
    const env: NodeJS.ProcessEnv = { CI: "true", GITHUB_ACTIONS: "true", USER: "schindler" };
    const r = resolveCommentAuthor({ kind: "comment", env });
    expect(r).toEqual({ ok: true, author: "schindler", callerKind: "operator-cli" });
  });
});

describe("agent-cli arm refuses the operator's identity", () => {
  it("refuses a comment with no explicit author", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: PI_AGENT_ENV });
    expect(r).toEqual({ ok: false, code: COMMENT_AUTHOR_UNPROVEN, callerKind: "agent-cli" });
  });

  it("refuses a steer with no explicit author", () => {
    const r = resolveCommentAuthor({ kind: "steer", env: PI_AGENT_ENV });
    expect(r).toEqual({ ok: false, code: COMMENT_AUTHOR_UNPROVEN, callerKind: "agent-cli" });
  });

  it("refuses an empty or blank explicit author", () => {
    for (const explicit of ["", "   "]) {
      const r = resolveCommentAuthor({ kind: "comment", explicit, env: PI_AGENT_ENV });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe(COMMENT_AUTHOR_UNPROVEN);
    }
  });

  it.each(["user", "cli", "operator", "pi", "alex", "schindler"])(
    "refuses the human-class author %s even when named explicitly",
    (explicit) => {
      const r = resolveCommentAuthor({ kind: "comment", explicit, env: PI_AGENT_ENV });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe(COMMENT_AUTHOR_UNPROVEN);
    },
  );

  it("accepts the bare agent author", () => {
    const r = resolveCommentAuthor({ kind: "comment", explicit: "agent", env: PI_AGENT_ENV });
    expect(r).toEqual({ ok: true, author: "agent", callerKind: "agent-cli" });
  });

  it("accepts an agent-id author", () => {
    const r = resolveCommentAuthor({ kind: "comment", explicit: "agent-bfca6568", env: PI_AGENT_ENV });
    expect(r).toEqual({ ok: true, author: "agent-bfca6568", callerKind: "agent-cli" });
  });

  it("accepts the system author", () => {
    const r = resolveCommentAuthor({ kind: "steer", explicit: "system", env: PI_AGENT_ENV });
    expect(r).toEqual({ ok: true, author: "system", callerKind: "agent-cli" });
  });
});

describe("the agent-shell class predicate reads every marker", () => {
  it("classifies a shell carrying PI_SESSION_FILE alone as agent", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: { PI_SESSION_FILE: "/tmp/sess.jsonl" } });
    expect(r.ok).toBe(false);
  });

  it("classifies a shell carrying both pi markers as agent", () => {
    const r = resolveCommentAuthor({
      kind: "comment",
      env: { PI_SESSION_ID: "sess-1", PI_SESSION_FILE: "/tmp/sess.jsonl" },
    });
    expect(r.ok).toBe(false);
  });

  it("classifies a shell carrying FUSION_AGENT_SESSION alone as agent", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: { [FUSION_AGENT_SESSION_MARKER]: "1" } });
    expect(r.ok).toBe(false);
  });

  it("a blank FUSION_AGENT_SESSION does not flip the class", () => {
    const r = resolveCommentAuthor({ kind: "comment", env: { [FUSION_AGENT_SESSION_MARKER]: " " } });
    expect(r).toEqual({ ok: true, author: "user", callerKind: "operator-cli" });
  });

  it("accepts the exact engine-shipped value FUSION_AGENT_SESSION=1 with an agent author", () => {
    const r = resolveCommentAuthor({
      kind: "comment",
      explicit: "agent-bfca6568",
      env: { [FUSION_AGENT_SESSION_MARKER]: "1" },
    });
    expect(r).toEqual({ ok: true, author: "agent-bfca6568", callerKind: "agent-cli" });
  });
});