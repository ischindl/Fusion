import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import type { AgentPermissionPolicyDisposition } from "../types/agents/agents.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-03-18:30 (RUFU-1327):
Measured on RUFU-413 at 2026-12-03T18:25Z: the operator typed a closure order, `fn_task_close_external`
reached the ladder, and step 2 answered `operator-held` — because the card carried the very park whose own
unblockCondition is "a human closes this card". `OPERATOR_CLOSURE_CLEAR_ACTION` names "closing the card" as
a lever that clears that park, while the ladder refused exactly that lever, and the alternative it names
(Blocked-panel Retry) re-publishes the card's continuation instead of closing it. The two operator-only
doors each required the other, so the promise in the sentence was unfulfillable.

These cases hold both halves of the repaired invariant: a resolved durable human DECISION on this card
discharges its own `OPERATOR_CLOSE_REQUIRED` fence and clears it wholly, and every weaker carrier — a human
comment, a request naming another card, the operator's own `userPaused` flag, a pending human-merge lock —
still refuses and still leaves the fence byte-identical. Attribution is unchanged by design:
`classifyClosurePauseHold` keeps answering `operator` for this origin, because what lifted the fence is
proof of a human decision, not a re-label of what the fence means.

Asserted through the seam like the sibling carrier tests: only the two database reads are stubbed, so the
ladder order, the agent authorization arm, and the write shape are the store's own.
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

const CARD = "RUFU-413";
/** The resolved trunk ref and the attributed trunk commit the delivery-gate fixtures answer with. */
const TRUNK_SHA = "3333333333333333333333333333333333333333";
const PROOF_SHA = "4444444444444444444444444444444444444444";
const COMMENT_ID = "cmt-operator-request";
const APPROVAL_ID = "apr-operator-approved";
const CHAT_MESSAGE_ID = "msg-operator-typed-order";
const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };

/** The RUFU-648 terminal-until-human park, in the shape `fn_task_park_for_operator` writes it. */
const CLOSURE_FENCE = {
  origin: "operator-closure",
  code: "OPERATOR_CLOSE_REQUIRED",
  source: "agent-declaration",
  resume: { column: "in-progress", branch: `fusion/${CARD.toLowerCase()}`, currentStep: 12 },
} as unknown as NonNullable<Task["externalBlock"]>;

const humanComment = {
  id: COMMENT_ID,
  author: "user",
  source: "user",
  /* RUFU-1269: states a proven human note so "authorship is not an order" keeps its meaning. */
  origin: "operator-terminal",
  body: "zavri kartu, je dodana",
} as unknown as NonNullable<Task["comments"]>[number];

interface Script {
  userPaused?: boolean;
  humanMergeApprovalEnabled?: boolean;
  /** A fence whose code is NOT OPERATOR_CLOSE_REQUIRED is not this arm's disposition. */
  fence?: false | "other-code";
  /** Column override: the RUFU-1405 shape parks the card in a review lane, where the crossing runs the merge blocker. */
  column?: string;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-01:20 (RUFU-1279): which delivery tier this SUCCESS case
  states; every git read defaults to unreadable (truthful about an unproven card) until a success
  case opts into `attributed-trunk-commit`.
  */
  deliveryProof?: "attributed-trunk-commit";
}

function buildTask(script: Script = {}): Task {
  const fencePresent = script.fence !== false;
  return {
    id: CARD,
    title: "Stale-content merge park loses its recovery lane",
    column: script.column ?? "in-progress",
    dependencies: [],
    steps: [],
    currentStep: 12,
    ...(fencePresent ? {
      status: "blocked",
      paused: true,
      pausedReason: "external-block",
      pausedByAgentId: AGENT.agentId,
      error: "BLOCKED: operator-closure/OPERATOR_CLOSE_REQUIRED",
    } : {}),
    externalBlock: !fencePresent ? undefined : script.fence === "other-code"
      ? { ...CLOSURE_FENCE, code: "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE" }
      : CLOSURE_FENCE,
    ...(script.userPaused ? { userPaused: true } : {}),
    ...(script.humanMergeApprovalEnabled ? { humanMergeApproval: { enabled: true, decision: undefined } } : {}),
    comments: [humanComment],
  } as unknown as Task;
}

function buildStore(script: Script = {}, disposition: AgentPermissionPolicyDisposition | null = "require-approval") {
  const writes: {
    move?: { toColumn: string; options?: Record<string, unknown> };
    updates: Array<Record<string, unknown>>;
    history: string[];
    /**
     * FNXC:OutsideWorkflowClosure 2026-12-10-11:04 (RUFU-1405):
     * Operation order, so a test can assert the fence pre-clear lands BEFORE the crossing — the
     * production ordering rule (RUFU-1139): a freeze cleared after the move is a freeze the move
     * never saw.
     */
    ops: string[];
  } = { updates: [], history: [], ops: [] };
  let current = buildTask(script);
  const store = {
    asyncLayer: { db: {}, projectId: "proj_runfusion" },
    async getTask() {
      return current;
    },
    async moveTask(_id: string, toColumn: string, options?: Record<string, unknown>) {
      writes.ops.push("move");
      writes.move = { toColumn, options };
      /*
      FNXC:OutsideWorkflowClosure 2026-12-10-11:04 (RUFU-1405):
      The move's refusal is read from the ROW IT IS ABOUT TO MUTATE — production enforces this on
      review→done transitions through `getTaskMergeBlocker`, which reads `paused` first
      (task-merge.ts:867 `return "task is paused"`). The stub enforces the same read at every shape,
      because the invariant under test is "a discharged fence is off the row BEFORE the move seam
      reads it", not "the merge blocker happens to run". Measured failure this pins: RUFU-1405
      (in-review, operator-closure park, resolved carry) crossed into `Cannot move RUFU-1405 to
      'done': task is paused` while RUFU-899 (todo→done, same park) crossed fine — the check is
      confined to review→done, which is why the ordering bug survived two prior landings.
      */
      if (current.paused === true) {
        throw new Error(`Cannot move ${_id} to '${toColumn}': task is paused`);
      }
      current = {
        ...current,
        column: toColumn,
        sourceMetadata: { ...(current.sourceMetadata ?? {}), [OUTSIDE_WORKFLOW_CLOSURE_KEY]: options?.outsideWorkflowClosure },
      };
      return current;
    },
    async updateTask(_id: string, updates: Record<string, unknown>) {
      writes.ops.push("update");
      writes.updates.push(updates);
      const patch = (updates as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch ?? {};
      current = { ...current, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...patch } };
      /*
      FNXC:OutsideWorkflowClosure 2026-12-10-11:04 (RUFU-1405):
      A faithful store simulation applies the SCALAR fields too, not just the sourceMetadata patch:
      the clear patches (`paused: false`, `externalBlock: null`, `status: null`, ...) are exactly what
      the strict moveTask stub above reads back. Merging only the metadata patch would let a test
      pass while the row the move sees is still parked — the half-simulation that hid this bug.
      */
      for (const key of ["externalBlock", "paused", "pausedReason", "pausedByAgentId", "status", "error"] as const) {
        if (key in updates) {
          current = { ...current, [key]: updates[key] ?? undefined } as Task;
        }
      }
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
    // delivery tier through script.deliveryProof and only then do the delivery-gate reads answer.
    async runGitArgvCommand(args: readonly string[]) {
      const command = args.join(" ");
      if (script.deliveryProof === "attributed-trunk-commit") {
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
    reason: "cely spec je na main ako commit RUFU-343, vetva je 0 commitov pred main a cista",
    actor: AGENT,
    authorization,
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

function approvedRequest(taskId: string = CARD) {
  return { id: APPROVAL_ID, taskId, status: "approved" };
}

function resolvedChatCarry() {
  return {
    resolved: true as const,
    via: "operator-chat-message" as const,
    sessionId: "chat-4b3a0d88",
    messageId: CHAT_MESSAGE_ID,
    namedBy: "unique-numeric-tail" as const,
  };
}

describe("closeTaskOutsideWorkflow - an operator-closure park answers a human decision about this card", () => {
  it("closes on an approved request naming this card and clears the fence wholly", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset();
    const { store, writes } = buildStore({ deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    const clear = writes.updates.find((patch) => patch.externalBlock === null);
    expect(clear).toBeDefined();
    // Wholly, per RUFU-648: fence plus every mirror, so no row lands dispositioned with a lost badge.
    expect(clear).toMatchObject({
      externalBlock: null,
      paused: false,
      pausedReason: null,
      pausedByAgentId: null,
      status: null,
      error: null,
    });
    expect(writes.history.join("\n")).toContain("OPERATOR_CLOSE_REQUIRED");
    // RUFU-1279: the record states WHICH tier proved delivery (the record rides the crossing).
    const record = (writes.move?.options as { outsideWorkflowClosure?: { delivery?: { tier: string } } } | undefined)?.outsideWorkflowClosure;
    expect(record?.delivery?.tier).toBe("attributed-trunk-commit");
  });

  it("closes on the operator's typed chat order naming the card by its numeric tail", async () => {
    approvalGetter.mockReset().mockResolvedValue(null);
    carryReader.mockReset().mockResolvedValue(resolvedChatCarry());
    const { store, writes } = buildStore({ deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorChatMessageId: CHAT_MESSAGE_ID }));

    expect(result.closed).toBe(true);
    expect(writes.history.join("\n")).toContain(`authorization: operator chat message ${CHAT_MESSAGE_ID}`);
    expect(writes.updates.some((patch) => patch.externalBlock === null)).toBe(true);
  });

  /*
  FNXC:OutsideWorkflowClosure 2026-12-10-11:04 (RUFU-1405):
  The measured failure, pinned as the regression. The card parks in a REVIEW lane (the shape
  `fn_task_park_for_operator` writes from an in-review card): the crossing runs the merge blocker,
  which reads `paused` first, and the fence clears used to run only AFTER the move — so the carry
  resolved, the pause gate discharged, and moveTask still threw `task is paused` with no audit row.
  The fix pre-clears the fence before the crossing; this test asserts the ORDER, not just the
  outcome: the clearing update is recorded before the move, and the move sees an unparked row.
  */
  it("pre-clears the operator-closure fence before crossing from a review lane (RUFU-1405 shape)", async () => {
    approvalGetter.mockReset().mockResolvedValue(null);
    carryReader.mockReset().mockResolvedValue(resolvedChatCarry());
    const { store, writes } = buildStore({ column: "in-review", deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorChatMessageId: CHAT_MESSAGE_ID }));

    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    // Ordering is the contract: the fence comes off the row BEFORE the move seam reads it.
    const clearOp = writes.ops.indexOf("update");
    const moveOp = writes.ops.indexOf("move");
    expect(clearOp).toBeGreaterThanOrEqual(0);
    expect(moveOp).toBeGreaterThan(clearOp);
    // The pre-clear is the operator-closure patch itself, wholly (RUFU-648: fence plus every mirror).
    expect(writes.updates[clearOp]).toMatchObject({
      externalBlock: null,
      paused: false,
      pausedReason: null,
      pausedByAgentId: null,
      status: null,
      error: null,
    });
    expect(writes.history.join("\n")).toContain("discharged this card's own OPERATOR_CLOSE_REQUIRED park");
  });

  it("refuses when the only human proof is a comment: authorship is not an order", async () => {
    approvalGetter.mockReset();
    carryReader.mockReset();
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorCommentId: COMMENT_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(writes.move).toBeUndefined();
    expect(writes.updates).toHaveLength(0);
  });

  it("refuses an approved request that names a different card", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest("RUFU-999"));
    carryReader.mockReset();
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(writes.move).toBeUndefined();
  });

  it("never lifts the operator's own flag over the operator's own order", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset();
    const { store, writes } = buildStore({ userPaused: true });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(writes.move).toBeUndefined();
  });

  it("still defers a pending human-merge decision even with an approved request", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset();
    const { store, writes } = buildStore({ humanMergeApprovalEnabled: true });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(writes.move).toBeUndefined();
  });

  it("does not let an explicit policy allow lift a human disposition", async () => {
    approvalGetter.mockReset().mockResolvedValue(null);
    carryReader.mockReset();
    const { store, writes } = buildStore({}, "allow");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ operatorCommentId: COMMENT_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(writes.move).toBeUndefined();
  });

  it("refuses a park carrying a different code: this arm answers only the closure disposition", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset();
    const { store, writes } = buildStore({ fence: "other-code" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(writes.move).toBeUndefined();
  });

  /*
  Anti-regression for the OTHER population: a card with no fence at all must reach the ordinary
  authorization arms unchanged, so the fence branch adds no new door for a card nobody parked.
  */
  it("leaves a fence-free card on the ordinary ladder", async () => {
    approvalGetter.mockReset().mockResolvedValue(approvedRequest());
    carryReader.mockReset();
    const { store, writes } = buildStore({ fence: false, deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ approvalRequestId: APPROVAL_ID }));

    expect(result.closed).toBe(true);
    expect(writes.updates).toHaveLength(0);
  });
});
