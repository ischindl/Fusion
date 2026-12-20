import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import type { AgentPermissionPolicyDisposition } from "../types/agents/agents.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
These cases exist because a pure classifier nobody calls is the exact defect this board keeps producing:
the third authorization carrier only counts once `closeTaskOutsideWorkflowImpl` consults it, so every arm is
asserted THROUGH the seam — through the refusal code the card gets, the History line it gets, and whether a
move was written at all.

Only `readOperatorChatCarry` is mocked (the database read); the ladder, the agent-authorization arm, the write
shape and the pure classifier all stay real, so a refusal here is the seam's own verdict, not a stub's.
*/

const carryReader = vi.hoisted(() => vi.fn());
vi.mock("../tasks/operator-chat-carry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tasks/operator-chat-carry.js")>();
  return { ...actual, readOperatorChatCarry: carryReader };
});

const { closeTaskOutsideWorkflowImpl } = await import("../task-store/closure-ops.js");
const { OUTSIDE_WORKFLOW_CLOSURE_KEY } = await import("../workflows/closure-disposition.js");

const CHAT_MESSAGE_ID = "msg-a9c46d5f";
const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };
const OPERATOR = { principal: "operator-session", actorKind: "operator" as const };

/*
FNXC:OutsideWorkflowClosure 2026-12-20-00:45 (RUFU-1279):
The delivery-gate reads default to TRUTHFUL ABOUT AN UNPROVEN card (every git read refuses, so the
trunk is unreadable and the ladder refuses by name). A success case opts into its tier through the
`deliveryProof` argument of buildStore — a fixture that defaulted to proof would teach the next
author that branch containment is the contract.
*/
const TRUNK_SHA = "3333333333333333333333333333333333333333";
const ATTRIBUTED_SHA = "4444444444444444444444444444444444444444";

function buildTask(comments: NonNullable<Task["comments"]> = []): Task {
  return {
    id: "RUFU-1300",
    title: "Ask the right systemd manager",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    status: undefined,
    // The class this card belongs to: delivered by hand, so the checkout never existed.
    worktree: undefined,
    branch: undefined,
    comments,
  } as unknown as Task;
}

function buildStore(disposition: AgentPermissionPolicyDisposition | null = "allow", comments: NonNullable<Task["comments"]> = [], deliveryProof?: "attributed-trunk-commit") {
  const writes: { move?: { toColumn: string; options?: Record<string, unknown> }; history: string[] } = { history: [] };
  let current = buildTask(comments);
  const store = {
    rootDir: process.cwd(),
    asyncLayer: { db: {}, projectId: "proj_9326d74a133b421a" },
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
          return { id: "agent-ce645ede", permissionPolicy: { presetId: "custom", rules: { outside_workflow_closure: disposition } } };
        },
      };
    },
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the closure probes now ride the argv
    // seam. Default: every probe refuses (truthful about an unproven card). A success case states
    // its tier through `deliveryProof`, and the stub then answers the delivery reads for real.
    async runGitArgvCommand(args: readonly string[]) {
      const command = args.join(" ");
      if (deliveryProof === "attributed-trunk-commit") {
        if (command.includes("rev-parse --verify")) return { exitCode: 0, stdout: TRUNK_SHA, timedOut: false, bufferExceeded: false };
        if (command.includes("for-each-ref")) return { exitCode: 0, stdout: "", timedOut: false, bufferExceeded: false };
        if (command.includes("log -n 500")) {
          const stdout = `${ATTRIBUTED_SHA}\x1ffeat(RUFU-1300): delivered by hand\x1fFusion-Task-Id: RUFU-1300\x1e`;
          return { exitCode: 0, stdout, timedOut: false, bufferExceeded: false };
        }
      }
      return { exitCode: 128, stdout: "", timedOut: false, bufferExceeded: false };
    },
  };
  return { store: store as unknown as TaskStore, writes };
}

function attempt(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "RUFU-1300",
    reason: "delivered on main by d2552fd44a, card row never had a checkout",
    actor: AGENT,
    authorization: { operatorChatMessageId: CHAT_MESSAGE_ID },
    ...overrides,
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

describe("closeTaskOutsideWorkflow — the operator's chat message as a carrier", () => {
  it("lands the card on a resolved chat carry and names the message in the History line", async () => {
    carryReader.mockResolvedValueOnce({
      resolved: true,
      via: "operator-chat-message",
      sessionId: "chat-4b3a0d88",
      messageId: CHAT_MESSAGE_ID,
      namedBy: "unique-numeric-tail",
    });
    const { store, writes } = buildStore("allow", [], "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(carryReader).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_9326d74a133b421a" }), expect.objectContaining({
      messageId: CHAT_MESSAGE_ID,
      taskId: "RUFU-1300",
      closingAgentId: "agent-ce645ede",
    }));
    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    expect(writes.history.join("\n")).toContain(`operator chat message ${CHAT_MESSAGE_ID}`);
    // Still a record, never a fabricated verdict.
    const record = writes.move?.options?.outsideWorkflowClosure as { authorizedBy?: { actorKind?: string; agentId?: string } } | undefined;
    expect(record?.authorizedBy).toMatchObject({ actorKind: "agent", agentId: "agent-ce645ede" });
  });

  it("refuses when the classifier cannot bind the message to this card", async () => {
    carryReader.mockResolvedValueOnce({ resolved: false, code: "tail-ambiguous" });
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-reference-missing");
    expect(writes.move).toBeUndefined();
    expect(writes.history).toHaveLength(0);
  });

  it("lets a proven chat instruction discharge `require-approval`, so the operator is not asked to approve twice", async () => {
    /*
    FNXC:OutsideWorkflowClosure 2026-12-02-00:26:
    This case asserted the opposite until today (`principal-not-authorized`), and that assertion WAS the bug:
    operator requirement (verbatim, 2026-12-02, direct chat) "aktualne to vzdy este vyzaduje potvrdenie co je
    uplny nezmysel". `require-approval` means a human must decide, and the reference resolved one arm earlier IS
    a human decision on this card, proved by `proveOperatorChatCarry` (role=user, no machine marker, session
    bound to this agent, this card named, a closure verb, seven-day window). Every shipped preset keeps this
    category at `require-approval`, so refusing here made the click the only lawful path — a card the operator
    ordered closed in chat could not be closed on his word.
    */
    carryReader.mockClear();
    carryReader.mockResolvedValueOnce({
      resolved: true,
      via: "operator-chat-message",
      sessionId: "chat-4b3a0d88",
      messageId: CHAT_MESSAGE_ID,
      namedBy: "canonical-id",
    });
    const { store, writes } = buildStore("require-approval", [], "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(carryReader).toHaveBeenCalled();
    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    expect(writes.history.join("\n")).toContain(`operator chat message ${CHAT_MESSAGE_ID}`);
  });

  it("refuses a blocked disposition even on a proven instruction", async () => {
    carryReader.mockClear();
    carryReader.mockResolvedValueOnce({
      resolved: true,
      via: "operator-chat-message",
      sessionId: "chat-4b3a0d88",
      messageId: CHAT_MESSAGE_ID,
      namedBy: "canonical-id",
    });
    const { store, writes } = buildStore("block");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("principal-not-authorized");
    expect(writes.move).toBeUndefined();
  });

  it("keeps the two human touchpoints separate: a human COMMENT proves authorship, not an order, so it still needs the agent's own allow", async () => {
    /*
    The chat carrier is proven to ORDER this card closed (the naming + closure-verb arms); a comment row proves
    only that a human typed something on the card, so it stays behind the explicit policy grant RUFU-1144 asked
    for. This is the half of the pre-2026-12-02 assertion that survives.
    */
    /* RUFU-1269: the fixture states a PROVEN human note — a no-origin row no longer resolves as human. */
    const humanComment = { id: "cmt-1", author: "user", source: "user", origin: "operator-terminal", body: "looks good" } as unknown as NonNullable<Task["comments"]>[number];
    const { store, writes } = buildStore("require-approval", [humanComment]);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ authorization: { operatorCommentId: "cmt-1" } }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("principal-not-authorized");
    expect(writes.move).toBeUndefined();
  });

  it("refuses an agent actor whose id is not on the record", async () => {
    carryReader.mockClear();
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: { principal: "no-principal", actorKind: "agent" } }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    /* The carrier arm refuses first: with no agent id on the actor there is nobody the addressed-session
    arm can bind the sentence to, so the message proves nothing about whom the human told. */
    expect(result.code).toBe("authorization-reference-missing");
    expect(carryReader).not.toHaveBeenCalled();
    expect(writes.move).toBeUndefined();
  });

  it("binds a human principal's carry to the message, not to an agent session", async () => {
    carryReader.mockResolvedValueOnce({
      resolved: true,
      via: "operator-chat-message",
      sessionId: "chat-4b3a0d88",
      messageId: CHAT_MESSAGE_ID,
      namedBy: "canonical-id",
    });
    const { store } = buildStore("allow", [], "attributed-trunk-commit");

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: OPERATOR }));

    expect(carryReader).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ closingAgentId: null }));
    expect(result.closed).toBe(true);
  });

  it("refuses when the chat store cannot be read at all", async () => {
    carryReader.mockRejectedValueOnce(new Error("chat db down"));
    const { store, writes } = buildStore();

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-reference-missing");
    expect(writes.move).toBeUndefined();
  });
});
