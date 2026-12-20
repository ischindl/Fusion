import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-03-19:11 (RUFU-1327 arm 2, measured on RUFU-413):
The checkout proof measures "commits ahead of its integration branch", and until now the base was resolved
with `origin/<branch>` BEFORE any local ref. On this deployment `origin/main` is `eb7eef49d5` dated
2026-10-26 - 1514 commits behind local `main` - because publishing is an explicit configuration
(`merge.pushRemote`; RUFU-366 deleted the `"origin"` default precisely because a silent origin was a lie) and
nothing pushes there. RUFU-413's branch tip is an ancestor of local `main` and `git rev-list --count main..HEAD`
answers 0, yet the leg measured 1514 ahead and refused the operator's closure order.

So these cases assert three things at once:
- a frozen remote can no longer turn a landed branch into undelivered work (the positive case, red pre-fix);
- the door stays shut on real work (genuinely ahead, unreadable, foreign toplevel, and the remote-only shape);
- the record says WHICH ref was asked, because a refusal that cannot name its own base is unauditable.

Everything runs through `closeTaskOutsideWorkflowImpl` - the same seam the operator's order reaches - with only
the git sink and the chat-carry read scripted. A pass here is the closure's own verdict, not a stub's.
*/

const carryReader = vi.hoisted(() => vi.fn());
vi.mock("../tasks/operator-chat-carry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tasks/operator-chat-carry.js")>();
  return { ...actual, readOperatorChatCarry: carryReader };
});

const { closeTaskOutsideWorkflowImpl } = await import("../task-store/closure-ops.js");
const { OUTSIDE_WORKFLOW_CLOSURE_KEY } = await import("../workflows/closure-disposition.js");

const AGENT = { principal: "agent-ce645ede", actorKind: "agent" as const, agentId: "agent-ce645ede" };
const CHAT_MESSAGE_ID = "msg-413close";

/** A real directory, because `observeLeg` proves existence and ownership before it trusts any git read. */
const legRoot = mkdtempSync(join(tmpdir(), "fn-closure-leg-"));
const legPath = join(legRoot, "worktree");
mkdirSync(legPath, { recursive: true });
afterAll(() => rmSync(legRoot, { recursive: true, force: true }));

const LOCAL_TRUNK = "3dff5596ee111111111111111111111111111111";
const STALE_ORIGIN_TRUNK = "eb7eef49d522222222222222222222222222222";
const RECORDED_CREATION_BASE = "6fe4d7dc8e33333333333333333333333333333";
/** The attributed trunk commit a success case states as its delivery proof (tier ii). */
const PROOF_SHA = "4444444444444444444444444444444444444444";

interface GitScript {
  /** What `refs/heads/<branch>` resolves to in the leg's own repository. `null` = the ref is absent. */
  localTrunk?: string | null;
  /** What `origin/<branch>` and `origin/HEAD` resolve to. `null` = the remote ref is absent. */
  originTrunk?: string | null;
  /** `git rev-list --count <sha>..HEAD` answer per candidate sha. */
  countBySha?: Record<string, number>;
  /** Override the toplevel answer to model a leg that is not its own repository. */
  toplevel?: string;
  /** Fails every read, modelling git refusing. */
  gitFails?: boolean;
  /** What every `rev-parse --verify` answers, to model a base that resolves to something that is not a commit. */
  verifyAnswer?: string;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-01:20 (RUFU-1279): which delivery tier this SUCCESS case
  states. The trunk already resolves here (refs/heads/main -> localTrunk); only the bounded trunk
  window needs an answer, and only for a case that states `attributed-trunk-commit`.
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
      if (command.includes("rev-parse --show-toplevel")) return ok(script.toplevel ?? legPath);
      if (command.includes("rev-parse --verify")) {
        if (script.verifyAnswer !== undefined) return ok(script.verifyAnswer);
        if (command.includes("refs/heads/")) return script.localTrunk ? ok(script.localTrunk) : fail(1);
        if (command.includes("origin/")) return script.originTrunk ? ok(script.originTrunk) : fail(128);
        return command.includes(RECORDED_CREATION_BASE) ? ok(RECORDED_CREATION_BASE) : fail(1);
      }
      if (command.includes("rev-list --count")) {
        const decided = Object.entries(script.countBySha ?? {}).find(([sha]) => command.includes(sha));
        return decided ? ok(String(decided[1])) : fail(128);
      }
      if (command.includes("status --porcelain")) return ok("");
      if (command.includes("log -n 500")) {
        // The bounded trunk window. Default: no attribution at all (truthful about an unproven
        // card). A success case states its tier and the window carries its attributed commit.
        const stdout = script.deliveryProof === "attributed-trunk-commit"
          ? `${PROOF_SHA}\x1ffeat(RUFU-1301): delivered by hand\x1fFusion-Task-Id: RUFU-1301\x1e`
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
    id: "RUFU-1301",
    title: "Close a card whose branch landed under another card's id",
    column: "in-progress",
    dependencies: [],
    steps: [],
    currentStep: 0,
    status: undefined,
    worktree: legPath,
    branch: "fusion/rufu-1301",
    baseBranch: "main",
    comments: [],
    ...overrides,
  } as unknown as Task;
}

function attempt() {
  return {
    taskId: "RUFU-1301",
    reason: "delivered on main as another card; branch measures 0 ahead and the tree is clean",
    actor: AGENT,
    authorization: { operatorChatMessageId: CHAT_MESSAGE_ID },
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

function carryResolved() {
  carryReader.mockResolvedValue({
    resolved: true,
    via: "operator-chat-message",
    sessionId: "chat-413",
    messageId: CHAT_MESSAGE_ID,
    namedBy: "canonical-id",
  });
}

describe("closeTaskOutsideWorkflow - the integration base is the local integration branch", () => {
  it("closes a landed branch whose stale origin/main says 1514 commits ahead", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store, writes } = buildStore(buildTask(), {
      localTrunk: LOCAL_TRUNK,
      originTrunk: STALE_ORIGIN_TRUNK,
      countBySha: { [LOCAL_TRUNK]: 0, [STALE_ORIGIN_TRUNK]: 1514 },
      deliveryProof: "attributed-trunk-commit",
    }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    const record = (writes.move?.options as { outsideWorkflowClosure?: { proof?: Array<{ verdict: string; basis?: string }>; delivery?: { tier: string } } })
      ?.outsideWorkflowClosure;
    expect(record?.proof?.[0]?.verdict).toBe("empty");
    // The record names the ref that decided, so a future reader can tell "not landed" from "asked a remote
    // nobody publishes to" without re-running git.
    expect(record?.proof?.[0]?.basis).toBe("refs/heads/main");
    // RUFU-1279: the record states WHICH tier proved delivery.
    expect(record?.delivery?.tier).toBe("attributed-trunk-commit");
    // The frozen remote was never consulted for ahead-ness once the local ref answered.
    expect(calls.commands.filter((command) => command.includes("rev-list --count"))).toEqual([
      expect.stringContaining(LOCAL_TRUNK),
    ]);
  });

  it("still refuses a branch genuinely ahead of the local integration branch, and says which ref it asked", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), {
      localTrunk: LOCAL_TRUNK,
      originTrunk: STALE_ORIGIN_TRUNK,
      countBySha: { [LOCAL_TRUNK]: 3, [STALE_ORIGIN_TRUNK]: 1514 },
    }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("commits-ahead");
    expect(result.sentence).toContain("ahead of its integration branch");
  });

  it("falls back to the remote ref when the repository holds no local integration branch, and still refuses", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), {
      localTrunk: null,
      originTrunk: STALE_ORIGIN_TRUNK,
      countBySha: { [STALE_ORIGIN_TRUNK]: 5 },
    }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("commits-ahead");
  });

  it("prefers the integration branch over the recorded creation base, which a rebased branch always outruns", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store } = buildStore(buildTask({ baseCommitSha: RECORDED_CREATION_BASE }), {
      localTrunk: LOCAL_TRUNK,
      originTrunk: STALE_ORIGIN_TRUNK,
      countBySha: { [LOCAL_TRUNK]: 0, [RECORDED_CREATION_BASE]: 40, [STALE_ORIGIN_TRUNK]: 1514 },
      deliveryProof: "attributed-trunk-commit",
    }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    // The LEG gate's ahead measurement (the `..HEAD` shape) must prefer the integration branch over
    // the recorded creation base. The delivery gate's tier-(i) count against the RECORDED creation
    // base (`<base>..refs/heads/<branch>`) is a different, spec-mandated read and is not this
    // assertion's subject.
    const legAheadReads = calls.commands.filter((command) => command.includes("rev-list --count") && command.includes("..HEAD"));
    expect(legAheadReads).toEqual([expect.stringContaining(LOCAL_TRUNK)]);
    expect(legAheadReads.some((command) => command.includes(RECORDED_CREATION_BASE))).toBe(false);
  });

  it("refuses when no candidate resolves, because an invented base could call undelivered work delivered", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { localTrunk: null, originTrunk: null, countBySha: {} }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("git-unreadable");
  });

  it("keeps the ownership gate first: a foreign toplevel refuses before any base is resolved", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    const { store } = buildStore(buildTask(), {
      toplevel: legRoot,
      localTrunk: LOCAL_TRUNK,
      originTrunk: STALE_ORIGIN_TRUNK,
      countBySha: { [LOCAL_TRUNK]: 0, [STALE_ORIGIN_TRUNK]: 1514 },
    }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("leg-not-own-repository");
    expect(calls.commands.some((command) => command.includes("rev-parse --verify"))).toBe(false);
  });

  it("refuses a base that resolves to something that is not a commit, instead of measuring a card against itself", async () => {
    carryResolved();
    const calls: GitCall = { commands: [] };
    // `rev-parse --verify HEAD^{commit}` SUCCEEDS and answers the measured checkout's own tip, so a base that
    // is a moving name makes "commits ahead of the integration branch" a self-comparison that always reads 0.
    const { store } = buildStore(buildTask({ baseCommitSha: "HEAD", baseBranch: undefined }), { verifyAnswer: "HEAD" }, calls);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("git-unreadable");
    expect(calls.commands.some((command) => command.includes("rev-list --count"))).toBe(false);
  });

  it("refuses when git itself is unreadable", async () => {
    carryResolved();
    const { store } = buildStore(buildTask(), { gitFails: true }, { commands: [] });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    expect(result.code).toBe("git-unreadable");
  });
});
