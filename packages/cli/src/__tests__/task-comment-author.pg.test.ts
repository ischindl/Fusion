/*
FNXC:CommentAuthor 2026-12-16-01:47 (RUFU-920):
Symptom Verification for RUFU-920: an agent-shell `fn task comment` / `fn task steer` write must never land
on a card under the operator's identity. Driven through the real command bodies against a real PostgreSQL
TaskStore (the same posture as task-retry-renamed-review.pg.test.ts), because the defect lived in the
command's author choice against persisted state, not in a pure helper.

Three arms, each pinning its classification env explicitly - never the ambient one, because the test runner
itself may be an agent shell:
(a) agent-class session + no --author -> refusal: exit 1, COMMENT_AUTHOR_UNPROVEN on stderr, and NO new
    comment/steering row authored by anyone;
(b) agent-class session + --author agent-<id> -> the persisted row carries the agent id;
(c) no marker + USER set -> the operator terminal keeps its current behavior ($USER for comments, "user"
    for steering).

FNXC:CliOperatorIdentity 2026-12-17-19:20 (RUFU-1105):
Arm (c) above asserted the REMOVED contract: that a plain terminal's $USER became the stored comment
author. That default is the defect this card deletes - a shell username can never satisfy the planner's
operator predicate, so terminal comments were silently excluded from the mandatory ## User Comments
section. Arm (c) now asserts the canonical operator identity for BOTH kinds, persisted against a real
PostgreSQL TaskStore. Arms (a) and (b) are RUFU-920's contract and stay byte-identical.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";
import { createPgExtensionHarness } from "./pg-extension-harness.js";

const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  closeProjectStore: closeProjectStoreMock,
}));

import { OPERATOR_COMMENT_AUTHOR } from "@fusion/core";
import { runTaskComment, runTaskSteer } from "../commands/task.js";

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

pgDescribe("runTaskComment / runTaskSteer author identity (RUFU-920)", () => {
  const h = createPgExtensionHarness("fn-task-comment-author");

  let consoleError: ReturnType<typeof vi.spyOn>;
  let consoleLog: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(h.beforeAll);
  beforeEach(async () => {
    await h.beforeEach();
    resolveProjectMock.mockResolvedValue({
      store: h.store(),
      projectId: h.rootDir(),
      projectPath: h.rootDir(),
      projectName: "test",
      isRegistered: false,
    });
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => {
        throw new ExitSignal(code ?? 0);
      }) as never);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  async function seedTask(): Promise<string> {
    const task = await h.store().createTask({
      title: "author identity symptom card",
      description: "test",
      column: "todo",
    });
    h.store().taskCache.delete(task.id);
    return task.id;
  }

  function stderrText(): string {
    return consoleError.mock.calls.map((call) => String(call[0])).join("\n");
  }

  it("(a) an agent shell with no --author is refused and leaves no comment row", async () => {
    const id = await seedTask();
    /*
    FNXC:CommentAuthor 2026-12-16-03:00 (RUFU-920):
    Every arm pins ALL classification markers, not just the one it exercises: the runner itself may be an
    agent shell (pi injects PI_SESSION_ID into this very process), so an unpinned marker flips the class
    of the arm that means to test the operator terminal.
    */
    vi.stubEnv("PI_SESSION_ID", "sess-920");
    vi.stubEnv("PI_SESSION_FILE", "");
    vi.stubEnv("FUSION_AGENT_SESSION", "1");
    vi.stubEnv("USER", "schindler");
    vi.stubEnv("LOGNAME", "schindler");

    await expect(runTaskComment(id, "hello from an agent", undefined, "test")).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrText()).toContain("COMMENT_AUTHOR_UNPROVEN");

    h.store().taskCache.delete(id);
    const task = await h.store().getTask(id);
    expect(task?.comments ?? []).toHaveLength(0);
    expect((task?.comments ?? []).some((c) => c.author === "schindler" || c.author === "user")).toBe(false);

    // The steering arm refuses the same way.
    await expect(runTaskSteer(id, "steer from an agent", "test")).rejects.toBeInstanceOf(ExitSignal);
    h.store().taskCache.delete(id);
    const after = await h.store().getTask(id);
    expect(after?.steeringComments ?? []).toHaveLength(0);
    expect((after?.comments ?? []).some((c) => c.author === "schindler" || c.author === "user")).toBe(false);
  });

  it("(b) an agent shell naming its own agent id persists the agent id", async () => {
    const id = await seedTask();
    vi.stubEnv("PI_SESSION_ID", "sess-920");
    vi.stubEnv("PI_SESSION_FILE", "");
    vi.stubEnv("FUSION_AGENT_SESSION", "1");

    await runTaskComment(id, "hello from an agent", "agent-bfca6568", "test");

    h.store().taskCache.delete(id);
    const task = await h.store().getTask(id);
    const last = task?.comments?.at(-1);
    expect(last?.text).toBe("hello from an agent");
    expect(last?.author).toBe("agent-bfca6568");
  });

  /*
  FNXC:CliOperatorIdentity 2026-12-17-19:20 (RUFU-1105):
  The operator arm's default is the canonical operator identity regardless of USER/LOGNAME - asserted
  here against persisted rows, because the defect lived in what the command chose to store, not in a
  pure helper. The fixture author is the shared core constant, never a typed literal.
  */
  it("(c) an operator terminal persists the canonical operator author for comments and steering", async () => {
    const id = await seedTask();
    // Scrub every agent-class marker: under a live agent session the ambient PI_SESSION_ID would
    // otherwise reclassify this arm as agent-cli and the write would be (correctly) refused.
    vi.stubEnv("PI_SESSION_ID", "");
    vi.stubEnv("PI_SESSION_FILE", "");
    vi.stubEnv("FUSION_AGENT_SESSION", "");
    vi.stubEnv("USER", "schindler");
    vi.stubEnv("LOGNAME", "schindler");

    await runTaskComment(id, "hello from the operator", undefined, "test");
    await runTaskSteer(id, "steer from the operator", "test");

    h.store().taskCache.delete(id);
    const task = await h.store().getTask(id);
    const lastComment = task?.comments?.find((c) => c.text === "hello from the operator");
    expect(lastComment?.author).toBe(OPERATOR_COMMENT_AUTHOR);
    // The removed $USER default must never reappear as a stored author.
    expect(lastComment?.author).not.toBe("schindler");
    const lastSteering = task?.steeringComments?.at(-1);
    expect(lastSteering?.text).toBe("steer from the operator");
    expect(lastSteering?.author).toBe(OPERATOR_COMMENT_AUTHOR);
  });
});