import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import type { AgentPermissionPolicyDisposition } from "../types/agents/agents.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
Production refusal, read off a live tool result: a closure call on STAS-526 carried BOTH
`operatorCommentId 1796170567949-6ziqml` AND `approvalRequestId apr-ce3ccee1` (an approved request naming that
card), and came back `principal-not-authorized`. The reference resolver was an `if`-ladder that returned on the
first carrier PRESENT, so the comment arm answered for the whole call and the approvals table was never read —
the operator's click was in the arguments and unread. The ladder is now ordered by PROOF STRENGTH and falls
through on a carrier that does not resolve.

Asserted through the seam, as every other carrier arm here is: the refusal code, the History line, and whether
a move was written. Only the two database reads (approvals row, chat carry) are stubbed; the ladder, the agent
authorization arm and the write shape stay real, so a verdict here is the store's own.
*/

const carryReader = vi.hoisted(() => vi.fn());
const approvalGetter = vi.hoisted(() => vi.fn());
vi.mock("../tasks/operator-chat-carry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tasks/operator-chat-carry.js")>();
  return { ...actual, readOperatorChatCarry: carryReader };
});
vi.mock("../agents/approval-request-store.js", () => ({
  ApprovalRequestStore: class {
    get(id: string) {
      return approvalGetter(id);
    }
  },
}));

const { closeTaskOutsideWorkflowImpl } = await import("../task-store/closure-ops.js");
const { OUTSIDE_WORKFLOW_CLOSURE_KEY } = await import("../workflows/closure-disposition.js");

const CARD = "STAS-526";
/** The resolved trunk ref and the attributed trunk commit the delivery-gate fixtures answer with. */
const TRUNK_SHA = "3333333333333333333333333333333333333333";
const PROOF_SHA = "4444444444444444444444444444444444444444";
const CHAT_MESSAGE_ID = "msg-a9c46d5f";
const COMMENT_ID = "1796170567949-6ziqml";
const APPROVAL_ID = "apr-ce3ccee1";
const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };

const humanComment = {
  id: COMMENT_ID,
  author: "user",
  source: "user",
  /* RUFU-1269: a proven human note — the gate no longer reads author/source strings. */
  origin: "operator-terminal",
  body: "uzavri kartu - je hotova",
} as unknown as NonNullable<Task["comments"]>[number];

function buildTask(): Task {
  return {
    id: CARD,
    title: "Close out a card delivered outside the board",
    column: "review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    status: undefined,
    worktree: undefined,
    branch: undefined,
    comments: [humanComment],
  } as unknown as Task;
}

function buildStore(disposition: AgentPermissionPolicyDisposition | null = "require-approval", deliveryProof?: "attributed-trunk-commit") {
  const writes: { move?: { toColumn: string; options?: Record<string, unknown> }; history: string[] } = { history: [] };
  let current = buildTask();
  const store = {
    asyncLayer: { db: {}, projectId: "proj_stas" },
    async getTask() {
      return current;
    },
    async moveTask(_id: string, toColumn: string, options?: Record<string, unknown>) {
      writes.move = { toColumn, options };
      current = {
        ...current,
        column: toColumn,
        sourceMetadata: { ...(current.sourceMetadata ?? {}), [OUTSIDE_WORKFLOW_CLOSURE_KEY]: options?.outsideWorkflowClosure },
      };
      return current;
    },
    async updateTask(_id: string, updates: Record<string, unknown>) {
      const patch = (updates as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch ?? {};
      current = { ...current, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...patch } };
      return current;
    },
    async logEntryOnce(_id: string, input: { action: string }) {
      writes.history.push(input.action);
      return true;
    },
    async logEntry(_id: string, action: string) {
      writes.history.push(action);
      return current;
    },
    async getSettings() {
      return { defaultAgentPermissionPolicy: undefined };
    },
    getTaskWorkflowSelection() {
      return undefined;
    },
    async getWorkflowDefinition() {
      return undefined;
    },
    getIntakeOwnerAgentStore() {
      return {
        async getAgent() {
          if (!disposition) return null;
          return { id: AGENT.agentId, permissionPolicy: { presetId: "custom", rules: { outside_workflow_closure: disposition } } };
        },
      };
    },
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the closure probes now ride the argv
    // seam. Every read defaults to the unreadable-repo refusal; a success case states its
    // delivery tier and only then do the delivery-gate reads answer (RUFU-1279).
    async runGitArgvCommand(args: readonly string[]) {
      const command = args.join(" ");
      if (deliveryProof === "attributed-trunk-commit") {
        // No recorded base candidates: the one existing base authority can only resolve
        // origin/HEAD, and the bounded trunk window carries the attributed commit.
        if (command.includes("rev-parse --verify") && command.includes("origin/HEAD")) {
          return { exitCode: 0, stdout: TRUNK_SHA, timedOut: false, bufferExceeded: false };
        }
        if (command.includes("log -n 500")) {
          const stdout = `${PROOF_SHA}\x1ffeat(${CARD}): delivered by hand\x1fFusion-Task-Id: ${CARD}\x1e`;
          return { exitCode: 0, stdout, timedOut: false, bufferExceeded: false };
        }
      }
      return { exitCode: 128, stdout: "", timedOut: false, bufferExceeded: false };
    },
  };
  return { store: store as unknown as TaskStore, writes };
}

function attempt(authorization: Record<string, string>) {
  return {
    taskId: CARD,
    reason: "praca pristata mimo workflow, trunk overeny, karta nema vlastny checkout",
    actor: AGENT,
    authorization,
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

function approvedRequest() {
  return { id: APPROVAL_ID, taskId: CARD, status: "approved" };
}

describe("closeTaskOutsideWorkflow — which carried reference decides", () => {
  it("reads the approved request the caller carried, even when a comment id arrived in the same call", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset();
    const { store, writes } = buildStore("require-approval", "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorCommentId: COMMENT_ID, approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    // The record names the reference that carried it, not the weakest id in the arguments.
    expect(writes.history.join("\n")).toContain(`authorization: approval request ${APPROVAL_ID}`);
    expect(writes.history.join("\n")).not.toContain("comment 1796170567949-6ziqml");
  });

  it("still refuses when the only thing that resolves is a comment — authorship is not an order", async () => {
    approvalGetter.mockReset().mockResolvedValue(null);
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorCommentId: COMMENT_ID, approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("principal-not-authorized");
    expect(writes.move).toBeUndefined();
  });

  it("does not let an unreadable approvals row decide either way: the comment answers, and it is not enough", async () => {
    approvalGetter.mockReset().mockRejectedValue(new Error("approvals table down"));
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorCommentId: COMMENT_ID, approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("principal-not-authorized");
    expect(writes.move).toBeUndefined();
  });

  it("prefers the approved request over a chat carry when both are carried", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset().mockResolvedValue({
      resolved: true,
      via: "operator-chat-message",
      sessionId: "chat-4b3a0d88",
      messageId: CHAT_MESSAGE_ID,
      namedBy: "canonical-id",
    });
    const { store, writes } = buildStore("require-approval", "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID, operatorChatMessageId: CHAT_MESSAGE_ID }));

    expect(result.closed).toBe(true);
    expect(writes.history.join("\n")).toContain(`authorization: approval request ${APPROVAL_ID}`);
  });

  it("falls through to the chat carry when the request names a different card", async () => {
    approvalGetter.mockReset().mockResolvedValue({ id: APPROVAL_ID, taskId: "STAS-999", status: "approved" });
    carryReader.mockReset().mockResolvedValue({
      resolved: true,
      via: "operator-chat-message",
      sessionId: "chat-4b3a0d88",
      messageId: CHAT_MESSAGE_ID,
      namedBy: "canonical-id",
    });
    const { store, writes } = buildStore("require-approval", "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID, operatorChatMessageId: CHAT_MESSAGE_ID }));

    expect(result.closed).toBe(true);
    expect(writes.history.join("\n")).toContain(`authorization: operator chat message ${CHAT_MESSAGE_ID}`);
  });

  it("refuses when every carried reference fails to prove anything", async () => {
    approvalGetter.mockReset().mockResolvedValue({ id: APPROVAL_ID, taskId: CARD, status: "pending" });
    carryReader.mockReset().mockResolvedValue({ resolved: false, code: "no-qualifying-message" });
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({
      approvalRequestId: APPROVAL_ID,
      operatorChatMessageId: CHAT_MESSAGE_ID,
      // An id that is not on this card: no comment arm to fall back to either.
      operatorCommentId: "cmt-not-on-this-card",
    }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-reference-missing");
    expect(writes.move).toBeUndefined();
  });

  it("closes on the same carried pair under an explicit allow, and still names the approval", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    const { store, writes } = buildStore("allow", "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorCommentId: COMMENT_ID, approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(true);
    expect(writes.history.join("\n")).toContain(`authorization: approval request ${APPROVAL_ID}`);
  });
});
