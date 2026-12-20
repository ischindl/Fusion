/*
FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
`fn_task_close_external` is the chat/durable-agent carrier of the RUFU-1144 outside-workflow closure.

Why this file exists: measured 2026-12-01T13:2xZ, the operator told the CEO agent in chat to retire
RUFU-1300 — work proven landed (`d2552fd44a` is an ancestor of `main`, content equals the card's File
Scope) with no worktree, so no gate will ever produce the evidence its lane needs. The agent had no tool
that could carry that instruction: the CLI verb refuses the `agent-cli` transport because a shell proves
no principal, and the pi-extension tool was on a surface the chat lane never mounted. The only path left
was a script the operator ran himself — which is the outcome RUFU-1144's own comment says must not happen.

The authority deliberately does NOT live here (`closure-ops.ts` re-runs the whole ladder), so these tests
hold the carrier to four promises:
1. It never acts without a provable durable principal — an unfalsifiable `"agent"` in a durable closure
   record is the forgery RUFU-1269 is about.
2. It forwards the human reference it was given, unmutated, and adds nothing when none was given.
3. A refusal reaches the model as the seam's OWN deterministic sentence, verbatim, flagged as an error.
4. A dry-run verdict is named as the shape mismatch it is, never cast into a refusal sentence that does
   not exist on it — and the tool stays classified in the one set both gate paths consume, so it can never
   fall through to the unrecognized-tool fallback.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { OUTSIDE_WORKFLOW_CLOSURE_FN_TOOLS } from "../execution/gating-classifications.js";
import * as engineIndex from "../index.js";
import { createTaskCloseExternalTool } from "../agent-tools.js";

const CEO = "agent-ce645ede";

function todoCard(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1300",
    title: "Deploy block vracia ABSENT pre engine MainPID / process start",
    description: "Work delivered outside the workflow",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  } as Task;
}

/**
 * The seam itself is proven elsewhere (`closure-ops` seam tests pin the ladder). Here it is a spy, because
 * what this surface owes is the SHAPE of what it sends and the wording it gives back.
 */
function harness(row: Task | null, closure: vi.Mock | undefined = undefined) {
  const closeTaskOutsideWorkflow = closure ?? vi.fn(async () => ({
    closed: true as const,
    toColumn: "done",
    recordOnly: false,
    record: { proof: [{ repo: "fusion", verdict: "landed" as const }] },
  }));
  const store = {
    getTask: vi.fn(async () => (row ? structuredClone(row) : null)),
    closeTaskOutsideWorkflow,
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  };
  const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO });
  return { store, closeTaskOutsideWorkflow, tool };
}

async function call(tool: ReturnType<typeof createTaskCloseExternalTool>, params: Record<string, unknown>) {
  const result = await tool.execute("call-1", params as never);
  return {
    text: String(result.content[0]?.text ?? ""),
    details: result.details as Record<string, unknown>,
    isError: result.isError === true,
  };
}

const baseParams = {
  id: "RUFU-1300",
  reason: "d2552fd44a na main, obsah = File Scope; harness 126/0",
};

describe("fn_task_close_external", () => {
  it("is one named tool whose description refuses the two misreads agents reach for", () => {
    const { tool } = harness(todoCard());
    expect(tool.name).toBe("fn_task_close_external");
    // Reason alone is never authorization.
    expect(tool.description).toContain("durable human row");
    // The measured trap: parking first makes the closure refuse with `operator-held`.
    expect(tool.description).toContain("operator-closure");
    // And it is not the freeze sibling.
    expect(tool.description).toContain("fn_task_park_for_operator");
  });

  it("stays classified in the set both gate paths consume, so it can never be an unrecognized tool", () => {
    expect(OUTSIDE_WORKFLOW_CLOSURE_FN_TOOLS.has("fn_task_close_external")).toBe(true);
  });

  it("is exported from the engine entry point the chat lane imports from", () => {
    expect(typeof engineIndex.createTaskCloseExternalTool).toBe("function");
  });

  it("refuses when the surface proves no durable principal, and touches no seam", async () => {
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow: vi.fn(async () => ({ closed: true })),
    };
    const ungated = createTaskCloseExternalTool(store as unknown as TaskStore, undefined);

    const { text, details, isError } = await call(ungated, baseParams);

    expect(isError).toBe(true);
    expect(details.error).toBe("principal-unprovable");
    expect(text).toContain("fn task close-outside");
    expect(store.closeTaskOutsideWorkflow).not.toHaveBeenCalled();
  });

  it("refuses an empty reason before reading the card", async () => {
    const { store, tool } = harness(todoCard());

    const { text, isError } = await call(tool, { id: "RUFU-1300", reason: "   " });

    expect(isError).toBe(true);
    expect(text).toContain("never authorization");
    expect(store.getTask).not.toHaveBeenCalled();
    expect(store.closeTaskOutsideWorkflow).not.toHaveBeenCalled();
  });

  it("answers an unknown id without driving the seam", async () => {
    const { store, tool } = harness(null);

    const { text, isError } = await call(tool, baseParams);

    expect(isError).toBe(true);
    expect(text).toContain("not found");
    expect(store.closeTaskOutsideWorkflow).not.toHaveBeenCalled();
  });

  it("carries the durable agent principal and the operator's comment id to the seam, trimmed", async () => {
    const { closeTaskOutsideWorkflow, tool } = harness(todoCard());

    const { text, isError } = await call(tool, {
      ...baseParams,
      reason: `  ${baseParams.reason}  `,
      operatorCommentId: "  1796130014704-qggtq3  ",
    });

    expect(isError).toBe(false);
    expect(text).toContain("done");
    expect(text).toContain("1796130014704-qggtq3");
    expect(closeTaskOutsideWorkflow).toHaveBeenCalledTimes(1);
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as {
      taskId: string;
      reason: string;
      actor: Record<string, unknown>;
      authorization: Record<string, unknown>;
    };
    expect(input.taskId).toBe("RUFU-1300");
    expect(input.reason).toBe(baseParams.reason);
    expect(input.actor).toEqual({ principal: CEO, actorKind: "agent", agentId: CEO });
    expect(input.authorization).toEqual({ operatorCommentId: "1796130014704-qggtq3" });
  });

  it("forwards a named deliveryProbe to the seam verbatim — a probe nobody named proves nothing", async () => {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
    The content-probe tier is reachable from this surface only when the caller NAMES the deliverable;
    the tool forwards the object verbatim and the seam owns the measurement (exit-code discipline).
    */
    const { closeTaskOutsideWorkflow, tool } = harness(todoCard());

    const { isError } = await call(tool, {
      ...baseParams,
      operatorCommentId: "c-1",
      deliveryProbe: { trunkLiteral: "expected deliverable text" },
    });

    expect(isError).toBe(false);
    expect(closeTaskOutsideWorkflow).toHaveBeenCalledTimes(1);
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { deliveryProbe?: Record<string, unknown> };
    expect(input.deliveryProbe).toEqual({ trunkLiteral: "expected deliverable text" });
  });

  it("sends an empty authorization when it was given no human reference — and lets the seam refuse", async () => {
    const refusalSentence = "Task RUFU-1300 may not be closed outside the workflow: no operator request reference.";
    const { closeTaskOutsideWorkflow, tool } = harness(
      todoCard(),
      vi.fn(async () => ({ closed: false as const, code: "principal-not-authorized" as const, sentence: refusalSentence })),
    );

    const { text, details, isError } = await call(tool, baseParams);

    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({});
    expect(isError).toBe(true);
    expect(text).toBe(refusalSentence);
    expect(details.refusalCode).toBe("principal-not-authorized");
  });

  it("names a dry-run verdict as a shape mismatch instead of casting it into a refusal", async () => {
    const { tool } = harness(
      todoCard(),
      vi.fn(async () => ({ closed: false as const, dryRun: true, wouldClose: true, fromColumn: "todo", toColumn: "done", recordOnly: false, proof: [] })),
    );

    const { text, details, isError } = await call(tool, { ...baseParams, operatorCommentId: "c-1" });

    expect(isError).toBe(true);
    expect(details.unexpectedVerdict).toBe(true);
    expect(text).toContain("nothing was written");
  });

  it("carries the consent the operator already gave on the board when the caller names no reference", async () => {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
    The operator's flow is one click per card: the agent asks, the operator answers the approval request,
    and the redemption performs the close. `wrapToolsWithActionGate` consumes the grant without rewriting
    the tool's args, so the id has to be read back from the decided row — this is the only way a chat-lane
    agent can finish a card the operator consented to.
    */
    const closeTaskOutsideWorkflow = vi.fn(async () => ({
      closed: true as const,
      toColumn: "done",
      recordOnly: false,
      record: { proof: [] },
    }));
    const resolveRedeemedGrant = vi.fn(async () => "apr-77");
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow,
    };
    const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO, resolveRedeemedGrant });

    const { text, isError } = await call(tool, baseParams);

    expect(isError).toBe(false);
    expect(resolveRedeemedGrant).toHaveBeenCalledWith({ taskId: "RUFU-1300", agentId: CEO });
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ approvalRequestId: "apr-77" });
    expect(text).toContain("apr-77");
  });

  it("reads the redeemed grant alongside a named comment, because the tool no longer decides which reference wins", async () => {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
    This case asserted the opposite until today: with a comment named, the click lookup was skipped entirely —
    so a call carrying the operator's comment never saw the approval he had already granted, and he got asked
    again (verbatim, 2026-12-02, direct chat): "ty ho posles ako fusion email na approve ale uz si ho neprecitas".
    The precedence rule that motivated skipping lived in the store's reference ladder, which has since been
    ordered by proof strength; the tool now GATHERS and core DECIDES. What stays asserted is that a named
    comment is still passed through untouched — gathering never replaces what the caller named.
    */
    const closeTaskOutsideWorkflow = vi.fn(async () => ({
      closed: true as const,
      toColumn: "done",
      recordOnly: false,
      record: { proof: [] },
    }));
    const resolveRedeemedGrant = vi.fn(async () => "apr-OTHER");
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow,
    };
    const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO, resolveRedeemedGrant });

    await call(tool, { ...baseParams, operatorCommentId: "c-named" });

    expect(resolveRedeemedGrant).toHaveBeenCalledWith({ taskId: "RUFU-1300", agentId: CEO });
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ operatorCommentId: "c-named", approvalRequestId: "apr-OTHER" });
  });

  it("carries the operator's own chat instruction when the caller names no reference", async () => {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
    The operator's second instruction: he had already said "zavri 1300" in this conversation, so a surface that
    still demands a comment or a click is asking him to re-authorize in a shape the code prefers. The resolver
    only points; core re-reads the row.
    */
    const closeTaskOutsideWorkflow = vi.fn(async () => ({
      closed: true as const,
      toColumn: "done",
      recordOnly: false,
      record: { proof: [] },
    }));
    const resolveOperatorChatCarry = vi.fn(async () => "msg-a9c46d5f");
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow,
    };
    const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO, resolveOperatorChatCarry });

    const { text, isError } = await call(tool, baseParams);

    expect(isError).toBe(false);
    expect(resolveOperatorChatCarry).toHaveBeenCalledWith({ taskId: "RUFU-1300", agentId: CEO });
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ operatorChatMessageId: "msg-a9c46d5f" });
    expect(text).toContain("operator chat message msg-a9c46d5f");
  });

  it("never replaces an explicitly named chat reference, and still reads a granted approval beside it", async () => {
    const closeTaskOutsideWorkflow = vi.fn(async () => ({
      closed: true as const,
      toColumn: "done",
      recordOnly: false,
      record: { proof: [] },
    }));
    const resolveOperatorChatCarry = vi.fn(async () => "msg-OTHER");
    const resolveRedeemedGrant = vi.fn(async () => "apr-OTHER");
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow,
    };
    const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO, resolveOperatorChatCarry, resolveRedeemedGrant });

    await call(tool, { ...baseParams, operatorChatMessageId: "msg-named" });

    // The conversation scan is skipped once a click is found (and a named chat id is never overwritten anyway).
    expect(resolveOperatorChatCarry).not.toHaveBeenCalled();
    expect(resolveRedeemedGrant).toHaveBeenCalled();
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ operatorChatMessageId: "msg-named", approvalRequestId: "apr-OTHER" });
  });

  it("does not go looking for a grant the caller already named", async () => {
    const closeTaskOutsideWorkflow = vi.fn(async () => ({
      closed: true as const,
      toColumn: "done",
      recordOnly: false,
      record: { proof: [] },
    }));
    const resolveRedeemedGrant = vi.fn(async () => "apr-Somebody-Elses");
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow,
    };
    const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO, resolveRedeemedGrant });

    await call(tool, { ...baseParams, approvalRequestId: "apr-named" });

    expect(resolveRedeemedGrant).not.toHaveBeenCalled();
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ approvalRequestId: "apr-named" });
  });

  it("lets a redeemed click outrank the chat carry when both are available", async () => {
    const closeTaskOutsideWorkflow = vi.fn(async () => ({
      closed: true as const,
      toColumn: "done",
      recordOnly: false,
      record: { proof: [] },
    }));
    const resolveOperatorChatCarry = vi.fn(async () => "msg-QUIET");
    const resolveRedeemedGrant = vi.fn(async () => "apr-click");
    const store = {
      getTask: vi.fn(async () => todoCard()),
      closeTaskOutsideWorkflow,
    };
    const tool = createTaskCloseExternalTool(store as unknown as TaskStore, { agentId: CEO, resolveRedeemedGrant, resolveOperatorChatCarry });

    await call(tool, baseParams);

    expect(resolveOperatorChatCarry).not.toHaveBeenCalled();
    const input = closeTaskOutsideWorkflow.mock.calls[0][0] as { authorization: Record<string, unknown> };
    expect(input.authorization).toEqual({ approvalRequestId: "apr-click" });
  });

  it("reports a record-only closure without claiming a move", async () => {
    const { tool } = harness(
      todoCard({ column: "done" }),
      vi.fn(async () => ({
        closed: true as const,
        toColumn: "done",
        recordOnly: true,
        record: { proof: [{ repo: "fusion", verdict: "landed" as const }] },
      })),
    );

    const { text, details } = await call(tool, { ...baseParams, approvalRequestId: "apr-77" });

    expect(text).toContain("Recorded");
    expect(text).not.toContain("Closed");
    expect(details.recordOnly).toBe(true);
    expect(details.legVerdicts).toEqual(["landed"]);
  });
});
