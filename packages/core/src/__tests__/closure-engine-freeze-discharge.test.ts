import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import type { AgentPermissionPolicyDisposition } from "../types/agents/agents.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-04-11:19 (RUFU-1139):
Measured on RUFU-1139 at 2026-12-04T11:05Z: the operator typed `Zavri RUFU-1139 mimo workflow`, the closure
ladder ADMITTED the card's engine freeze (RUFU-1273: `classifyClosurePauseHold` answers `engine` for a
paused row whose `externalBlock.origin` is not `operator-closure`), and the crossing then refused it —
`Cannot move RUFU-1139 to 'done': task is paused`, because `getTaskMergeBlocker` reads `paused` first and the
closure had authored no clear for a freeze. The card had landed on `main` two days earlier (63cdbc1bfd is an
ancestor of main, its branch and worktree are gone, plan-review and code-review both approve), 17 sibling
cards already sit in `done` wearing this same fence, and no verb in the system could close it: the human lane
move clears a fence only for `operator-closure`, and `fn task unpause` is refused against a standing fence.

These cases hold the repaired invariant in both directions. A closure the operator authorized discharges the
engine freeze it admitted — and does so BEFORE the crossing, because the move's refusal is read from the row
it is about to mutate. The negatives hold the width: the operator's own `userPaused` flag, a pause no lane
attributed (a fence with no origin), and a `recordOnly` closure that must fold the discharge into its single
record write rather than issue a second one.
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

const CARD = "RUFU-1139";
/** The resolved trunk ref and the attributed trunk commit the delivery-gate fixtures answer with. */
const TRUNK_SHA = "3333333333333333333333333333333333333333";
const PROOF_SHA = "4444444444444444444444444444444444444444";
const CHAT_MESSAGE_ID = "msg-24527550";
const CLAIM_CODE = "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE";
const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };

/** The claim-reconciliation freeze in the shape the expired-claim sweep writes it. */
const ENGINE_FREEZE = {
  origin: "host-environment",
  code: CLAIM_CODE,
  source: "session-failure",
  blockedAt: "2026-12-04T00:40:11.000Z",
  resume: { column: "in-review", nodeId: "step-execute", currentStep: 7 },
} as unknown as NonNullable<Task["externalBlock"]>;

interface Script {
  /** No fence, only a bare `paused` with no origin: the ladder calls that `unattributed`. */
  unattributed?: boolean;
  /** A card already standing in its complete lane exercises the record-only write shape. */
  alreadyDone?: boolean;
  /** The operator's own hold on top of the engine freeze: an absolute refusal. */
  userPaused?: boolean;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-01:20 (RUFU-1279): which delivery tier this SUCCESS case
  states; every git read defaults to unreadable (truthful about an unproven card) until a success
  case opts into `attributed-trunk-commit`.
  */
  deliveryProof?: "attributed-trunk-commit";
}

function buildTask(script: Script = {}): Task {
  return {
    id: CARD,
    title: "Gate-barrel parity guard scans only ./run-audit/ specifiers",
    column: script.alreadyDone ? "done" : "in-review",
    dependencies: [],
    steps: [],
    currentStep: 7,
    status: "blocked",
    paused: true,
    pausedReason: "external-block",
    error: `BLOCKED: host-environment/${CLAIM_CODE}: Claim 'a9f2c872' at node 'step-execute' asserted liveness with a lease that expired`,
    ...(script.unattributed ? {} : { externalBlock: ENGINE_FREEZE }),
    ...(script.userPaused ? { userPaused: true } : {}),
    mergeDetails: { commitSha: "63cdbc1bfd2fe6586eb76413226b827dc799a967", mergeConfirmed: true },
  } as unknown as Task;
}

function buildStore(script: Script = {}, disposition: AgentPermissionPolicyDisposition | null = "require-approval") {
  /** Ordered so the ordering of the discharge against the crossing is itself the assertion. */
  const sequence: Array<Record<string, unknown>> = [];
  let current = buildTask(script);
  const store = {
    asyncLayer: { db: {}, projectId: "proj_runfusion" },
    async getTask() {
      return current;
    },
    async moveTask(_id: string, toColumn: string, options?: Record<string, unknown>) {
      sequence.push({ op: "move", toColumn });
      current = {
        ...current,
        column: toColumn,
        sourceMetadata: { ...(current.sourceMetadata ?? {}), [OUTSIDE_WORKFLOW_CLOSURE_KEY]: options?.outsideWorkflowClosure },
      };
      return current;
    },
    async updateTask(_id: string, updates: Record<string, unknown>) {
      sequence.push({ op: "update", ...updates });
      const patch = (updates as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch ?? {};
      current = { ...current, ...updates, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...patch } };
      return current;
    },
    async logEntryOnce(_id: string, input: { action: string }) {
      sequence.push({ op: "history", action: input.action });
      return true;
    },
    async logEntry(_id: string, action: string) {
      sequence.push({ op: "history", action });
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
  return { store: store as unknown as TaskStore, sequence };
}

function attempt() {
  return {
    taskId: CARD,
    reason: "spec is landed on main as 63cdbc1bfd; branch and worktree were cleaned after landing",
    actor: AGENT,
    authorization: { operatorChatMessageId: CHAT_MESSAGE_ID },
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

function resolvedChatCarry() {
  return {
    resolved: true as const,
    via: "operator-chat-message" as const,
    sessionId: "chat-19b50f5d",
    messageId: CHAT_MESSAGE_ID,
    namedBy: "unique-numeric-tail" as const,
  };
}

const WHOLE_DISCHARGE = {
  externalBlock: null,
  paused: false,
  pausedReason: null,
  pausedByAgentId: null,
  status: null,
  error: null,
};

describe("closeTaskOutsideWorkflow - an admitted engine freeze is discharged by the closure that admitted it", () => {
  it("clears the fence wholly and BEFORE the crossing, so the move never reads a frozen row", async () => {
    approvalGetter.mockReset();
    carryReader.mockReset().mockResolvedValue(resolvedChatCarry());
    const { store, sequence } = buildStore({ deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    const clearAt = sequence.findIndex((entry) => entry.externalBlock === null);
    const moveAt = sequence.findIndex((entry) => entry.op === "move");
    expect(clearAt).toBeGreaterThanOrEqual(0);
    expect(moveAt).toBeGreaterThanOrEqual(0);
    // The whole point of the ordering: a freeze cleared after the move is a freeze the move never saw.
    expect(clearAt).toBeLessThan(moveAt);
    expect(sequence[moveAt]).toMatchObject({ op: "move", toColumn: "done" });
    expect(sequence[clearAt]).toMatchObject(WHOLE_DISCHARGE);
  });

  it("names the discharged freeze on the card so the row explains its own badge coming off", async () => {
    approvalGetter.mockReset();
    carryReader.mockReset().mockResolvedValue(resolvedChatCarry());
    const { store, sequence } = buildStore({ deliveryProof: "attributed-trunk-commit" });

    await closeTaskOutsideWorkflowImpl(store, attempt());

    const history = sequence.filter((entry) => entry.op === "history").map((entry) => String(entry.action)).join("\n");
    expect(history).toContain(CLAIM_CODE);
    expect(history).toContain("host-environment");
  });

  it("folds the discharge into the single record write for a card already in its complete lane", async () => {
    approvalGetter.mockReset();
    carryReader.mockReset().mockResolvedValue(resolvedChatCarry());
    const { store, sequence } = buildStore({ alreadyDone: true, deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    const writes = sequence.filter((entry) => entry.op === "update");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ ...WHOLE_DISCHARGE, sourceMetadataPatch: expect.objectContaining({ [OUTSIDE_WORKFLOW_CLOSURE_KEY]: expect.anything() }) });
    // RUFU-1279: the record states WHICH tier proved delivery.
    const patch = writes[0].sourceMetadataPatch as Record<string, { delivery?: { tier: string } }>;
    expect(patch[OUTSIDE_WORKFLOW_CLOSURE_KEY].delivery?.tier).toBe("attributed-trunk-commit");
  });

  it("never lifts the operator's own flag over the operator's own order", async () => {
    approvalGetter.mockReset();
    carryReader.mockReset().mockResolvedValue(resolvedChatCarry());
    const { store, sequence } = buildStore({ userPaused: true });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(sequence).toHaveLength(0);
  });

  it("refuses a pause no lane attributed: an absent origin is not an engine freeze", async () => {
    approvalGetter.mockReset();
    carryReader.mockReset();
    const { store, sequence } = buildStore({ unattributed: true });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(sequence).toHaveLength(0);
  });
});
