import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } from "../tasks/manual-retry-reset.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-10-13:04 (RUFU-1405, measured second wave):
Twelve minutes after the four-wall closure fix deployed, the new engine's stall sweep re-parked this
card (paused, `in-review-stall-deadlock`, `error` overwritten with the stall sentence) and the close
attempt died with `Cannot move RUFU-1405 to 'done': task is paused` — the board recorded nothing.

RUFU-1139's ordering rule (a park the ladder admits must be cleared BEFORE the crossing, not as a
post-crossing follow-up) had been implemented for the fence arms only: `engineAuthoredFreeze`
(RUFU-1139) and `operatorClosureDischarged` (63403b5c49). The fence-less engine park was admitted by
the pause gate — `buildAutoPauseClearPatch` names its reason — but its clear never landed before
`moveTask`, which reads `paused` first. These cases pin the third pre-clear variant: an admitted
engine park is cleared before the crossing, a `userPaused` card is still refused, and an unattributed
pause is NOT a general amnesty (the pre-clear consumes the same admitted shape the gate consumed,
never a wider one).

The fake `moveTask` here models the measured wall itself — it throws on a paused row and snapshots
`paused` at the moment of the crossing — so the ordering fact (clear before move) is the assertion,
not an assumption about the harness.
*/

const carryReader = vi.hoisted(() => vi.fn());
vi.mock("../tasks/operator-chat-carry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tasks/operator-chat-carry.js")>();
  return { ...actual, readOperatorChatCarry: carryReader };
});

const { closeTaskOutsideWorkflowImpl } = await import("../task-store/closure-ops.js");
const { OUTSIDE_WORKFLOW_CLOSURE_KEY } = await import("../workflows/closure-disposition.js");

const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };
const CHAT_MESSAGE_ID = "msg-1405close2";

/** The slave-executed shape: the card records a worktree path that does not exist on this host. Never created. */
const legRoot = mkdtempSync(join(tmpdir(), "fn-closure-engine-park-"));
const absentLegPath = join(legRoot, "vanished-worktree");
afterAll(() => rmSync(legRoot, { recursive: true, force: true }));

const MAIN_CHECKOUT = "/srv/fusion-main-checkout";
const TRUNK_SHA = "3dff5596ee111111111111111111111111111111";
const BRANCH_TIP_SHA = "d76378167b111111111111111111111111111111";
/** The attributed trunk commit a success case states as its delivery proof (tier ii). */
const PROOF_SHA = "4444444444444444444444444444444444444444";
const BRANCH = "fusion/rufu-1405shape";
const BRANCH_REF = `refs/heads/${BRANCH}`;
/** The sentence the stall sweep wrote over the review-gate park at 2026-12-10T12:57:10Z. */
const STALL_ERROR = "In-review stall deadlock: rerun-exhausted — 3 identical in-review stall observations";

interface GitScript {
  /** `merge-base --is-ancestor <branchRef> <base>` exit code. Default: 1 (not contained). */
  ancestorExit?: number;
  /** `rev-list --count <base>..<branchRef>` stdout. Default: "1". */
  aheadCount?: string;
  /** `git cherry <base> <branchRef>` stdout. Default: one patch-equivalent line. */
  cherryOutput?: string;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-01:20 (RUFU-1279): which delivery tier this SUCCESS case
  states. The trunk already resolves here (refs/heads/main); only the bounded trunk window needs
  an answer, and only for a case that states `attributed-trunk-commit`.
  */
  deliveryProof?: "attributed-trunk-commit";
}

interface GitCall {
  readonly commands: string[];
}

interface Writes {
  move?: { toColumn: string; options?: Record<string, unknown> };
  /** `paused` as the row stood at the moment `moveTask` was entered — the ordering fact. */
  movePausedAtMove?: boolean;
  history: string[];
}

function buildStore(task: Task, script: GitScript, calls: GitCall) {
  const writes: Writes = { history: [] };
  let current = task;
  const ok = (stdout: string) => ({ exitCode: 0, stdout, timedOut: false, bufferExceeded: false });
  const fail = (exitCode = 128) => ({ exitCode, stdout: "", timedOut: false, bufferExceeded: false });

  const store = {
    rootDir: MAIN_CHECKOUT,
    asyncLayer: { db: {}, projectId: "proj_9326d74a133b421a" },
    async getTask() {
      return current;
    },
    async moveTask(_id: string, toColumn: string, options?: Record<string, unknown>) {
      // The measured wall: moveTask reads `paused` FIRST and refuses the crossing. Snapshot it so
      // "the pre-clear landed before the move" is the assertion, not a harness assumption.
      writes.movePausedAtMove = current.paused === true;
      if (current.paused === true) {
        throw new Error(`Cannot move ${_id} to '${toColumn}': task is paused`);
      }
      writes.move = { toColumn, options };
      current = {
        ...current,
        column: toColumn,
        sourceMetadata: { ...(current.sourceMetadata ?? {}), [OUTSIDE_WORKFLOW_CLOSURE_KEY]: options?.outsideWorkflowClosure },
      };
      return current;
    },
    async updateTask(_id: string, updates: Record<string, unknown>) {
      // Model the real writer: a Partial<Task> patch (paused, pausedReason, status, error, ...)
      // plus the key-preserving sourceMetadataPatch (RUFU-246). The pre-clear is a row write.
      const { sourceMetadataPatch, ...rest } = updates as { sourceMetadataPatch?: Record<string, unknown> } & Record<string, unknown>;
      current = { ...current, ...rest, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...(sourceMetadataPatch ?? {}) } };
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
          return { id: "agent-ce645ede", permissionPolicy: { presetId: "custom", rules: { outside_workflow_closure: "allow" } } };
        },
      };
    },
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the probe seam is now argv; the stub
    // receives the args array and derives its recording/discriminator string from it, keeping
    // every discriminated outcome identical to the former shell-string matching.
    async runGitArgvCommand(args: readonly string[]) {
      const command = args.join(" ");
      calls.commands.push(command);
      if (command.includes("rev-parse --verify")) {
        if (command.includes("refs/heads/main")) return ok(TRUNK_SHA);
        return fail(1);
      }
      if (command.includes("merge-base --is-ancestor")) {
        const exitCode = script.ancestorExit ?? 1;
        return exitCode === 0 ? ok("") : fail(exitCode);
      }
      if (command.includes("rev-list --count")) return ok(script.aheadCount ?? "1");
      if (command.includes("cherry")) return ok(script.cherryOutput ?? `- ${BRANCH_TIP_SHA}`);
      if (command.includes("log -n 500")) {
        // The bounded trunk window. Default: no attribution at all (truthful about an unproven
        // card). A success case states its tier and the window carries its attributed commit.
        const stdout = script.deliveryProof === "attributed-trunk-commit"
          ? `${PROOF_SHA}\x1ffeat(RUFU-1405shape): delivered by hand\x1fFusion-Task-Id: RUFU-1405shape\x1e`
          : "";
        return ok(stdout);
      }
      return fail(128);
    },
  };
  return { store: store as unknown as TaskStore, writes };
}

/** The measured row at 12:57Z: stall-sweep re-park over a failed card whose delivery is on main. */
function buildTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1405shape",
    title: "Close a card the engine's stall sweep re-parked after its delivery landed",
    column: "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    status: "failed",
    error: STALL_ERROR,
    paused: true,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    userPaused: false,
    worktree: absentLegPath,
    branch: BRANCH,
    baseBranch: "main",
    comments: [],
    ...overrides,
  } as unknown as Task;
}

function attempt() {
  return {
    taskId: "RUFU-1405shape",
    reason: "delivered on main; the stall re-park happened after the ladder adjudicated the card",
    actor: AGENT,
    authorization: { operatorChatMessageId: CHAT_MESSAGE_ID },
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

function carryResolved() {
  carryReader.mockResolvedValue({
    resolved: true,
    via: "operator-chat-message",
    sessionId: "chat-1405",
    messageId: CHAT_MESSAGE_ID,
    namedBy: "canonical-id",
  });
}

describe("closeTaskOutsideWorkflow - an admitted engine park is pre-cleared before the crossing (RUFU-1405 second wave)", () => {
  it("closes a stall-parked card with the clear landing BEFORE the move reads paused", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store, writes } = buildStore(buildTask(), { ancestorExit: 0, deliveryProof: "attributed-trunk-commit" }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    // The ordering fact: the row was NOT paused when the crossing was entered.
    expect(writes.movePausedAtMove).toBe(false);
    expect(writes.move?.toColumn).toBe("done");
    expect((result.task as Task).paused).toBe(false);
    const record = (writes.move?.options as { outsideWorkflowClosure?: { proof?: Array<{ verdict: string; basis?: string }>; delivery?: { tier: string } } })
      ?.outsideWorkflowClosure;
    expect(record?.proof?.[0]?.verdict).toBe("already-landed");
    // RUFU-1279: the record states WHICH tier proved delivery.
    expect(record?.delivery?.tier).toBe("attributed-trunk-commit");
  });

  it("closes the squash-landed variant by bounded patch-equivalence", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store, writes } = buildStore(buildTask(), { ancestorExit: 1, aheadCount: "1", cherryOutput: `- ${BRANCH_TIP_SHA}`, deliveryProof: "attributed-trunk-commit" }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    expect(writes.movePausedAtMove).toBe(false);
    expect(calls.commands.some((command) => command.includes("cherry") && command.includes(BRANCH_REF))).toBe(true);
  });

  it("refuses a userPaused card even when its reason is engine-authored", async () => {
    carryResolved();
    const { store } = buildStore(buildTask({ userPaused: true }), { ancestorExit: 0 }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    // The operator's own hold outranks every engine-authored clear: buildAutoPauseClearPatch refuses
    // a userPaused row, so the gate sees no admitted park and holds the card.
    expect(result.closed).toBe(false);
    expect(result.code).toBe("operator-held");
  });

  it("refuses an unattributed pause - the pre-clear is not a general amnesty", async () => {
    carryResolved();
    const { store } = buildStore(buildTask({ pausedReason: "some-unknown-park-reason" }), { ancestorExit: 0 }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    // A pause reason the admitted-clear vocabulary does not name is the operator's to lift.
    expect(result.closed).toBe(false);
    expect(result.code).toBe("operator-held");
  });
});
