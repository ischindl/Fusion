import { describe, expect, it } from "vitest";
import type { Task } from "../types.js";
import {
  EXTERNAL_BLOCK_PAUSE_REASON,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  OPERATOR_CLOSURE_MESSAGE,
  OPERATOR_CLOSE_REQUIRED,
  buildOperatorClosurePatch,
  buildTaskExternalBlockClearPatch,
  buildTaskExternalBlockPatch,
  buildTaskExternalBlockReport,
  formatTaskExternalBlockReason,
  isOperatorClosureDisposition,
  isTaskExternallyBlocked,
  type TaskExternalBlock,
  type TaskExternalBlockOrigin,
} from "../tasks/task-external-block.js";

const task = (overrides: Partial<Task> = {}): Task => ({
  id: "FN-209",
  description: "external obstacle",
  column: "in-progress",
  dependencies: [],
  steps: [{ name: "Testing & Verification", status: "in-progress" }],
  currentStep: 0,
  createdAt: "2026-08-28T03:48:00.000Z",
  updatedAt: "2026-08-28T03:48:00.000Z",
  ...overrides,
});

const block = (overrides: Partial<TaskExternalBlock> = {}): TaskExternalBlock => ({
  origin: "host-environment",
  code: "ENOSPC",
  message: "no space left on device, write",
  source: "agent-declaration",
  blockedAt: "2026-08-28T03:48:00.000Z",
  resume: {
    column: "in-progress",
    nodeId: "steps#0:step-execute",
    currentStep: 0,
    worktree: "/worktrees/fn-209",
    branch: "fn/fn-209",
  },
  ...overrides,
});

describe("task external block", () => {
  it("builds a freeze patch without mutating execution location or user pause state", () => {
    const patch = buildTaskExternalBlockPatch(block());

    expect(patch).toMatchObject({
      status: "blocked",
      paused: true,
      pausedReason: EXTERNAL_BLOCK_PAUSE_REASON,
      pausedByAgentId: null,
      externalBlock: block(),
      error: "BLOCKED: host-environment/ENOSPC: no space left on device, write",
    });
    for (const key of ["column", "steps", "currentStep", "worktree", "branch", "userPaused"]) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it("builds a clear patch for only the durable freeze fields", () => {
    expect(buildTaskExternalBlockClearPatch()).toEqual({
      status: null,
      error: null,
      paused: false,
      pausedReason: null,
      pausedByAgentId: null,
      externalBlock: null,
    });
  });

  it("does not classify ordinary pauses or failures as externally blocked", () => {
    expect(isTaskExternallyBlocked(task({ paused: true }))).toBe(false);
    expect(isTaskExternallyBlocked(task({ status: "failed", externalBlock: block() }))).toBe(false);
    expect(isTaskExternallyBlocked(task({ status: "blocked", externalBlock: block() }))).toBe(true);
  });

  it("creates bounded redacted operator reports and falls back for unsafe input", () => {
    const report = buildTaskExternalBlockReport(block(), {
      verifiedCondition: "session-scoped MCP was unavailable; token=super-secret",
      stopReason: "system prompt: do not share this",
      unimplementedWork: "Finish the remaining implementation steps.",
      unblockCondition: "Provide a supported session-scoped interface.",
    });

    expect(report.verifiedCondition).toContain("token=[REDACTED]");
    expect(report.stopReason).toBe("The task is safely paused to preserve its current execution state.");
    expect(report.unimplementedWork).toBe("Finish the remaining implementation steps.");
    expect(report.unblockCondition).toBe("Provide a supported session-scoped interface.");
    expect(Object.values(report).every((field) => field.length <= 320)).toBe(true);
  });

  it("generates conservative report content for legacy external-block rows", () => {
    expect(buildTaskExternalBlockReport(block({ report: undefined }))).toEqual(expect.objectContaining({
      verifiedCondition: expect.stringContaining("host-environment limitation (ENOSPC)"),
      unblockCondition: expect.stringContaining("retry the task"),
    }));
  });

  it.each([
    { code: "", message: "disk unavailable" },
    { code: "ENOSPC", message: "" },
    { code: "", message: "" },
  ])("formats a non-empty reason when fields are empty: %o", ({ code, message }) => {
    expect(formatTaskExternalBlockReason(block({ code, message }))).toMatch(/^BLOCKED: .+\/.+: .+$/);
  });

  /*
  FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
  The terminal-until-human disposition is read from the fence field, never from its mirrors. These
  cases are the orphan-resistance contract: a row whose `status` mirror has been cleared by
  `pauseTaskImpl` must STILL answer `true` here, because the admission guard that reads the mirror
  is the exact defect this card removes.
  */
  describe("operator-closure disposition (presence-based predicate)", () => {
    const closureBlock = (overrides: Partial<TaskExternalBlock> = {}): TaskExternalBlock => ({
      ...block(),
      origin: "operator-closure",
      code: OPERATOR_CLOSE_REQUIRED,
      message: OPERATOR_CLOSURE_MESSAGE,
      ...overrides,
    });

    it("is true only for the operator-closure origin", () => {
      expect(isOperatorClosureDisposition(task({ status: "blocked", externalBlock: closureBlock() }))).toBe(true);
    });

    it.each<TaskExternalBlockOrigin>([
      "host-environment",
      "model-provider",
      "credentials",
      "network",
      "third-party-service",
      "project-configuration",
    ])("is false for the %s origin (a repairable machine condition, not a closure)", (origin) => {
      expect(isOperatorClosureDisposition(task({ status: "blocked", externalBlock: block({ origin }) }))).toBe(false);
    });

    it("is false for an operator pause alone and for a card with no fence", () => {
      expect(isOperatorClosureDisposition(task({ userPaused: true, paused: true }))).toBe(false);
      expect(isOperatorClosureDisposition(task())).toBe(false);
    });

    it.each([{ status: undefined }, { status: null }, { status: "failed" }, { status: "queued" }])(
      "stays true when the status mirror is cleared (%o) - the fence field is the source of truth",
      (overrides) => {
        const parked = task({ externalBlock: closureBlock(), paused: true, ...overrides } as Partial<Task>);
        expect(isOperatorClosureDisposition(parked)).toBe(true);
        // The conjunction this card displaces dies on exactly this row, which is why it is not the guard.
        expect(isTaskExternallyBlocked(parked)).toBe(false);
      },
    );

    it("builds a park patch that mirrors the freeze without ever writing userPaused or done", () => {
      const patch = buildOperatorClosurePatch({
        source: "agent-declaration",
        resume: { column: "todo", nodeId: "parse", currentStep: 0 },
      });

      expect(patch).toMatchObject({
        status: "blocked",
        paused: true,
        pausedReason: EXTERNAL_BLOCK_PAUSE_REASON,
        externalBlock: {
          origin: "operator-closure",
          code: OPERATOR_CLOSE_REQUIRED,
          source: "agent-declaration",
          message: OPERATOR_CLOSURE_MESSAGE,
          resume: { column: "todo", nodeId: "parse", currentStep: 0 },
        },
      });
      expect(patch!.error).toBe(`BLOCKED: operator-closure/${OPERATOR_CLOSE_REQUIRED}: ${OPERATOR_CLOSURE_MESSAGE}`);
      for (const key of ["userPaused", "column", "steps", "currentStep", "worktree", "branch"]) {
        expect(patch).not.toHaveProperty(key);
      }
      expect(patch!.column).toBeUndefined();
    });

    it("names the disposition and the operator clearing action in the message the card renders", () => {
      const patch = buildOperatorClosurePatch({ source: "agent-declaration", resume: { column: "todo", currentStep: 0 } });
      const message = String((patch.externalBlock as TaskExternalBlock).message);
      expect(message).toContain("operator action required");
      expect(message).toContain("Retry");
      expect(OPERATOR_CLOSURE_CLEAR_ACTION).toContain("Retry");
    });

    it("accepts a custom declaration message without losing the canonical code", () => {
      const patch = buildOperatorClosurePatch({
        source: "agent-declaration",
        resume: { column: "in-review", currentStep: 3 },
        message: "Already landed by cae9a8c398",
      });
      const externalBlock = patch.externalBlock as TaskExternalBlock;
      expect(externalBlock.message).toBe("Already landed by cae9a8c398");
      expect(externalBlock.code).toBe(OPERATOR_CLOSE_REQUIRED);
      expect(externalBlock.origin).toBe("operator-closure");
    });
  });
});
