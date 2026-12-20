import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-10-11:55 (RUFU-1405, measured refusal):
RUFU-1405 was executed on a slave node, so its recorded worktree path never existed on THIS host, and
the closure ladder refused the operator's order with `leg-absent` — a wall no probe could answer, on a
card whose delivery is on `main` (branch tip patch-equivalent to the landed commit). An absent recorded
directory is not, by itself, undelivered work: the task's branch ref lives in the SHARED repository
database and can prove containment in — or bounded patch-equivalence against — the integration ref.

These cases run the same seam the operator's order reaches (`closeTaskOutsideWorkflowImpl`) with only
the git sink and the chat-carry read scripted. The leg directory is NEVER materialised: its absence is
the measured fact. Positive cases close; every unprovable shape keeps the `leg-absent` refusal
standing, because a probe that cannot answer may not manufacture a delivery claim (RUFU-476).
*/

const carryReader = vi.hoisted(() => vi.fn());
vi.mock("../tasks/operator-chat-carry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tasks/operator-chat-carry.js")>();
  return { ...actual, readOperatorChatCarry: carryReader };
});

const { closeTaskOutsideWorkflowImpl } = await import("../task-store/closure-ops.js");
const { OUTSIDE_WORKFLOW_CLOSURE_KEY } = await import("../workflows/closure-disposition.js");

const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };
const CHAT_MESSAGE_ID = "msg-1405close";

/** The slave-executed shape: the card records a worktree path that does not exist on this host. Never created. */
const legRoot = mkdtempSync(join(tmpdir(), "fn-closure-absent-leg-"));
const absentLegPath = join(legRoot, "vanished-worktree");
afterAll(() => rmSync(legRoot, { recursive: true, force: true }));

/** The main checkout the branch-ref probe measures from: refs are shared, the leg's directory is not needed. */
const MAIN_CHECKOUT = "/srv/fusion-main-checkout";
const TRUNK_SHA = "3dff5596ee111111111111111111111111111111";
const BRANCH_TIP_SHA = "d76378167b111111111111111111111111111111";
/** The attributed trunk commit a success case states as its delivery proof (tier ii). */
const PROOF_SHA = "4444444444444444444444444444444444444444";
const BRANCH = "fusion/rufu-1405shape";
const BRANCH_REF = `refs/heads/${BRANCH}`;
const PARK_ERROR = "REVIEW_GATE_REMEDIATION_UNSCHEDULED: Workflow graph run ended in 'in-review'";

interface GitScript {
  /** Whether `refs/heads/main` resolves in the main checkout. Default: yes. */
  trunkResolves?: boolean;
  /** `merge-base --is-ancestor <branchRef> <base>` exit code. Default: 1 (not contained). */
  ancestorExit?: number;
  /** `rev-list --count <base>..<branchRef>` stdout. Default: "1". */
  aheadCount?: string;
  /** `git cherry <base> <branchRef>` stdout. Default: one patch-equivalent line. */
  cherryOutput?: string;
  /** Fails every read, modelling git refusing. */
  gitFails?: boolean;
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

function buildStore(task: Task, script: GitScript, calls: GitCall) {
  const writes: { move?: { toColumn: string; options?: Record<string, unknown> }; history: string[] } = { history: [] };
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
      if (script.gitFails) return fail();
      if (command.includes("rev-parse --verify")) {
        if (command.includes("refs/heads/main")) return script.trunkResolves === false ? fail(1) : ok(TRUNK_SHA);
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

function buildTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1405shape",
    title: "Close a slave-executed card whose branch landed on main",
    column: "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    status: "failed",
    error: PARK_ERROR,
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
    reason: "delivered on main; the recorded worktree never existed on this host and the branch is patch-equivalent to the landed commit",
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

describe("closeTaskOutsideWorkflow - an absent leg proven from the branch ref (RUFU-1405)", () => {
  it("closes a card whose branch is contained in the integration ref", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store, writes } = buildStore(buildTask(), { ancestorExit: 0, deliveryProof: "attributed-trunk-commit" }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    const record = (writes.move?.options as { outsideWorkflowClosure?: { proof?: Array<{ verdict: string; basis?: string }>; delivery?: { tier: string } } })
      ?.outsideWorkflowClosure;
    expect(record?.proof?.[0]?.verdict).toBe("already-landed");
    // The record names the ref that decided, so "which ref proved it" survives the closure (RUFU-396).
    expect(record?.proof?.[0]?.basis).toBe("refs/heads/main");
    // RUFU-1279: the record states WHICH tier proved delivery.
    expect(record?.delivery?.tier).toBe("attributed-trunk-commit");
    // Containment short-circuits: the patch-equivalence probes never run.
    expect(calls.commands.some((command) => command.includes("cherry"))).toBe(false);
    expect(calls.commands.some((command) => command.includes("merge-base --is-ancestor") && command.includes(BRANCH_REF) && command.includes(TRUNK_SHA))).toBe(true);
  });

  it("closes a squash-landed card by bounded patch-equivalence when containment fails", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store, writes } = buildStore(buildTask(), { ancestorExit: 1, aheadCount: "1", cherryOutput: `- ${BRANCH_TIP_SHA}`, deliveryProof: "attributed-trunk-commit" }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    const record = (writes.move?.options as { outsideWorkflowClosure?: { proof?: Array<{ verdict: string; basis?: string }> } })
      ?.outsideWorkflowClosure;
    expect(record?.proof?.[0]?.verdict).toBe("already-landed");
    expect(record?.proof?.[0]?.basis).toBe("refs/heads/main");
    expect(calls.commands.some((command) => command.includes("cherry") && command.includes(TRUNK_SHA) && command.includes(BRANCH_REF))).toBe(true);
  });

  it("refuses leg-absent when the cherry probe shows a non-equivalent commit", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { ancestorExit: 1, aheadCount: "1", cherryOutput: `+ ${BRANCH_TIP_SHA}` }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
  });

  it("refuses leg-absent when the card records no branch to prove from", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store } = buildStore(buildTask({ branch: undefined }), { ancestorExit: 0 }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
    // No branch, no proof attempt at all: the fail-fast happens before any git read.
    expect(calls.commands).toEqual([]);
  });

  it("refuses leg-absent when the integration base does not resolve", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { trunkResolves: false }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
  });

  it("refuses leg-absent when the containment probe cannot answer", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { ancestorExit: 128 }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
  });

  it("refuses leg-absent when the branch carries more commits than the bound", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { ancestorExit: 1, aheadCount: "201" }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
  });

  it("refuses leg-absent when a failed containment is followed by a zero-distance count", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { ancestorExit: 1, aheadCount: "0" }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
  });

  it("does not apply the branch-ref proof to a workspace member leg", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    // A member's absent path is a per-repo fact this task-branch probe could not honestly answer for:
    // task.branch belongs to the workspace repository, not to the member's.
    const { store } = buildStore(buildTask({ worktree: undefined, workspaceWorktrees: { "packages/ghost": { worktreePath: absentLegPath } } }), { ancestorExit: 0 }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-absent");
    expect(calls.commands.some((command) => command.includes("merge-base --is-ancestor"))).toBe(false);
  });
});
