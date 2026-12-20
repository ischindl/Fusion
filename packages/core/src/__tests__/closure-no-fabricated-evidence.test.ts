import { describe, expect, it } from "vitest";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { closeTaskOutsideWorkflowImpl, type CloseTaskOutsideWorkflowInput } from "../task-store/closure-ops.js";
import type { TaskStore, MoveTaskOptions } from "../store.js";
import type { Task } from "../types.js";
import { describeOutsideWorkflowClosureRefusal, OUTSIDE_WORKFLOW_CLOSURE_KEY, type OutsideWorkflowClosureRecord } from "../workflows/closure-disposition.js";
import { classifyClosurePauseHold } from "../tasks/task-external-block.js";
import { STUCK_LOOP_EXHAUSTED_PAUSE_REASON } from "../tasks/manual-retry-reset.js";
import type { AgentPermissionPolicyDisposition } from "../types/agents/agents.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The one claim this card may not break is that a closure DISCHARGES a gate and never FABRICATES evidence
for it. These cases hold the seam to that: the same fixture that lands also proves `workflowStepResults`
and `mergeDetails` come out byte-identical, so a closed card carries a registered decision and no invented
verdict — the failure that would make `done` mean "someone said it was fine" instead of "an authorized
principal vouched for delivery".

The store is a hand-rolled stand-in rather than the real one on purpose (AGENTS.md → do not add slow
tests): the ladder, the authority arms, and the write shape are all observable through the four methods
the seam actually calls, and the leg probe is pointed AT THIS REPOSITORY so the git reads are real
plumbing over a real checkout instead of a mock that could agree with anything.
*/

const HUMAN_COMMENT = { id: "cmt-operator-request", text: "put RUFU-1144 in done, I shipped it by hand", author: "user", source: "user" as const, origin: "operator-terminal" as const, createdAt: "2026-11-30T07:00:00.000Z" };
const AGENT_COMMENT = { id: "cmt-agent-request", text: "closing this myself", author: "agent-1", source: "agent" as const, origin: "agent-shell" as const, createdAt: "2026-11-30T07:00:00.000Z" };
/* The shipped fixture shape: author AND source both "user", no origin — the pre-RUFU-1269 row. */
const LEGACY_OPERATOR_COMMENT = { id: "cmt-legacy-operator", text: "put it in done, I shipped it by hand", author: "user", source: "user" as const, createdAt: "2026-11-30T07:00:00.000Z" };
/* The reported repro shape: the CLI write — author "user", no source, origin "agent-shell" stamped by the shell. */
const CLI_MINTED_COMMENT = { id: "cmt-cli-minted", text: "close this card myself", author: "user", origin: "agent-shell" as const, createdAt: "2026-12-20T00:00:00.000Z" };

/** A real checkout, so ownership, ahead-count, and dirt are measured rather than asserted. */
const REAL_CHECKOUT = realpathSync(process.cwd());

/*
FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077):
Every closure probe's argv vector, captured at the fake-store seam. The fake never executes
git, so "no side-effect file" is trivially true here; the assertion this capture carries is
that a metacharacter-bearing value reaches the probe as EXACTLY ONE argv element — the
real-git absence-of-side-effect proof lives at the shared runner seam
(merge-argv-git-data-boundary.pg.test.ts), which every lane including this one now calls.
*/
const capturedArgvCalls: string[][] = [];

interface StoreScript {
  /** Leg shape the git probe should report: how many commits ahead, and whether the tree is dirty. */
  commitsAhead?: number;
  dirty?: boolean;
  agentDisposition?: AgentPermissionPolicyDisposition | null;
  existingRecord?: OutsideWorkflowClosureRecord | null;
  paused?: boolean;
  /** The engine park writes a reason and NO fence, so the reason is the only attribution it carries. */
  pausedReason?: string;
  userPaused?: boolean;
  /** Durable fence the row carries. Absence plus `paused` is the unattributed mirror shape. */
  externalBlock?: { origin: string; code?: string; source?: string };
  /** Terminal-lane fixture for the record-only closure shape. */
  column?: string;
  /**
   * RUFU-1279: which delivery tier this card's SUCCESS case states. The new delivery-gate reads
   * default to "truthful about an unproven card" — the reflog answers with only the creation entry,
   * the bounded trunk window holds no attribution, no branch shares a proof tip. A fixture that
   * defaulted to proof would teach the next author that the tautology is the contract, so every
   * success case opts into its tier here and its record assertion names that tier.
   */
  deliveryProof?: "own-commit-contained" | "attributed-trunk-commit" | "content-probe";
  /** Hex creation base; the default "HEAD" is deliberately NOT hex so tier (i) reads unmeasurable. */
  baseCommitSha?: string;
}

function buildTask(script: StoreScript): Task {
  const record = script.existingRecord;
  return {
    id: "RUFU-1144",
    title: "Close a card delivered outside the workflow",
    column: script.column ?? "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    status: undefined,
    error: undefined,
    // The fixture's whole point: zero gate evidence and no merge of any kind.
    workflowStepResults: [],
    mergeDetails: undefined,
    worktree: REAL_CHECKOUT,
    branch: "fusion/RUFU-1144",
    baseCommitSha: script.baseCommitSha ?? "HEAD",
    comments: [HUMAN_COMMENT, AGENT_COMMENT],
    ...(record ? { sourceMetadata: { [OUTSIDE_WORKFLOW_CLOSURE_KEY]: record } } : {}),
    ...(script.paused ? { paused: true } : {}),
    ...(script.pausedReason ? { pausedReason: script.pausedReason } : {}),
    ...(script.userPaused ? { userPaused: true } : {}),
    ...(script.externalBlock ? { externalBlock: script.externalBlock } : {}),
  } as unknown as Task;
}

function buildStore(task: Task, script: StoreScript) {
  const writes: { move?: { toColumn: string; options?: MoveTaskOptions }; updated?: Record<string, unknown>[]; history: string[]; audit: { mutationType: string; metadata: Record<string, unknown> }[] } = { updated: [], history: [], audit: [] };
  let current = task;
  const store = {
    asyncLayer: null,
    async getTask(id: string) {
      return current;
    },
    async moveTask(id: string, toColumn: string, options?: MoveTaskOptions) {
      writes.move = { toColumn, options };
      current = {
        ...current,
        column: toColumn,
        sourceMetadata: { ...(current.sourceMetadata ?? {}), ...(options?.outsideWorkflowClosure ? { [OUTSIDE_WORKFLOW_CLOSURE_KEY]: options.outsideWorkflowClosure } : {}) },
      };
      return current;
    },
    async updateTask(id: string, updates: Record<string, unknown>) {
      writes.updated!.push(updates);
      const patch = updates.sourceMetadataPatch as Record<string, unknown> | undefined;
      /*
      Scalar fields are applied, not swallowed: a fake that only merged `sourceMetadataPatch` could not
      distinguish "the closure wrote the pause clear" from "the closure wrote it and the row ignored it",
      which is the half of RUFU-1308 the terminal-lane assertion names.
      */
      const { sourceMetadataPatch: _patch, ...scalars } = updates;
      current = { ...current, ...scalars, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...(patch ?? {}) } };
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
    // RUFU-1279: capture the bounded audit seam so a refusal case can assert the row it wrote
    // (proofTier "none" on the tautology refusal) instead of trusting the emit call site.
    async recordRunAuditEvent(input: { mutationType: string; metadata?: Record<string, unknown> }) {
      writes.audit.push({ mutationType: input.mutationType, metadata: input.metadata ?? {} });
      return { id: `audit-${writes.audit.length}` };
    },
    async getSettings() {
      return { defaultAgentPermissionPolicy: undefined };
    },
    // Enough of the workflow-selection surface for `resolveWorkflowIrForTask` to land on the default
    // workflow, whose complete lane is `done` — the lane the assertions name.
    getTaskWorkflowSelection() {
      return undefined;
    },
    async getWorkflowDefinition() {
      return undefined;
    },
    getIntakeOwnerAgentStore() {
      return {
        async getAgent() {
          if (script.agentDisposition === null || script.agentDisposition === undefined) return null;
          return {
            id: "agent-1",
            permissionPolicy: { presetId: "custom", rules: { outside_workflow_closure: script.agentDisposition } },
          };
        },
      };
    },
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the probe seam is now argv; the stub
    // receives the args array and derives its discriminator string from it, keeping every
    // discriminated outcome identical to the former shell-string matching. The capture array
    // records every probe's args so the metacharacter case below can prove the value arrived
    // as exactly one element.
    async runGitArgvCommand(args: readonly string[]) {
      capturedArgvCalls.push([...args]);
      const command = args.join(" ");
      if (command.includes("rev-parse --show-toplevel")) return { exitCode: 0, stdout: REAL_CHECKOUT, timedOut: false, bufferExceeded: false };
      if (command.includes("rev-parse --verify")) return { exitCode: 0, stdout: "1111111111111111111111111111111111111111", timedOut: false, bufferExceeded: false };
      if (command.includes("rev-list --count")) return { exitCode: 0, stdout: String(script.commitsAhead ?? 0), timedOut: false, bufferExceeded: false };
      if (command.includes("status --porcelain")) {
        return script.dirty
          ? { exitCode: 0, stdout: " M src/undelivered.ts", timedOut: false, bufferExceeded: false }
          : { exitCode: 0, stdout: "", timedOut: false, bufferExceeded: false };
      }
      /*
      FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
      The delivery-gate reads. Every default answers TRUTHFULLY ABOUT AN UNPROVEN card — the reflog
      shows only the creation entry, the trunk window holds no attribution, no branch shares a proof
      tip, a named probe path is absent. A fixture that defaulted these to proof would teach the next
      author that branch containment is the contract; a success case instead states its tier through
      script.deliveryProof, and its record assertion names that tier.
      */
      if (command.includes("reflog show")) {
        const stdout = script.deliveryProof === "own-commit-contained"
          ? "commit: own work\\nbranch: Created from main"
          : "branch: Created from main";
        return { exitCode: 0, stdout, timedOut: false, bufferExceeded: false };
      }
      if (command.includes("merge-base --is-ancestor")) {
        // A real answer, never a default pass: only a case stating its own commits are contained
        // gets exit 0. This also feeds the LEG gate's probeTipOnLocalTrunk (commitsAhead > 0).
        return { exitCode: script.deliveryProof === "own-commit-contained" ? 0 : 1, stdout: "", timedOut: false, bufferExceeded: false };
      }
      if (command.includes("rev-parse --git-common-dir")) {
        return { exitCode: 0, stdout: join(REAL_CHECKOUT, ".git"), timedOut: false, bufferExceeded: false };
      }
      if (command.includes("symbolic-ref HEAD")) {
        return { exitCode: 0, stdout: "refs/heads/main", timedOut: false, bufferExceeded: false };
      }
      if (command.includes("for-each-ref")) {
        // One read over refs/heads: sha → branch names. Only this card's own branch points at the
        // fixture tip — no shared tip in any default.
        return { exitCode: 0, stdout: "1111111111111111111111111111111111111111 fusion/RUFU-1144", timedOut: false, bufferExceeded: false };
      }
      if (command.includes("log -n 500")) {
        // The bounded trunk window. Default: no attribution at all. A class-B case states its commit.
        const stdout = script.deliveryProof === "attributed-trunk-commit"
          ? "2222222222222222222222222222222222222222\x1ffeat(RUFU-1144): delivered by hand\x1fFusion-Task-Id: RUFU-1144\x1e"
          : "";
        return { exitCode: 0, stdout, timedOut: false, bufferExceeded: false };
      }
      if (command.includes("cat-file -e")) {
        // Tier (iii) trunkPath probe: present only for a case that states content-probe.
        return { exitCode: script.deliveryProof === "content-probe" ? 0 : 1, stdout: "", timedOut: false, bufferExceeded: false };
      }
      if (command.includes("grep -l -F")) {
        return { exitCode: script.deliveryProof === "content-probe" ? 0 : 1, stdout: "", timedOut: false, bufferExceeded: false };
      }
      return { exitCode: 128, stdout: "", timedOut: false, bufferExceeded: false };
    },
  };
  return { store: store as unknown as TaskStore, writes };
}

const OPERATOR = { principal: "operator-session", actorKind: "operator" as const };
const AGENT = { principal: "agent-1", actorKind: "agent" as const, agentId: "agent-1" };

function attempt(overrides: Partial<CloseTaskOutsideWorkflowInput> = {}): CloseTaskOutsideWorkflowInput {
  return {
    taskId: "RUFU-1144",
    reason: "delivered by hand on the operator's laptop",
    actor: OPERATOR,
    authorization: { operatorCommentId: HUMAN_COMMENT.id },
    ...overrides,
  };
}

describe("closeTaskOutsideWorkflow — discharges, never fabricates", () => {
  it("lands the card and leaves its gate evidence byte-identical", async () => {
    const task = buildTask({});
    const before = { workflowStepResults: task.workflowStepResults, mergeDetails: task.mergeDetails };
    const { store, writes } = buildStore(task, { deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    if (!result.closed) return;
    expect(result.toColumn).toBe("done");
    expect(result.fromColumn).toBe("in-review");
    // The disposition is a record, not a verdict: no step row, no approval, no merge details.
    expect(writes.move?.options?.workflowStepResults).toBeUndefined();
    const after = await store.getTask("RUFU-1144");
    expect(after.workflowStepResults).toEqual(before.workflowStepResults);
    expect(after.mergeDetails).toBe(before.mergeDetails);
    expect(after.workflowStepResults).toHaveLength(0);
    // The crossing carries the record and nothing that bypasses a guard.
    expect(writes.move?.options?.bypassGuards).toBeUndefined();
    expect(writes.move?.options?.recoveryRehome).toBeUndefined();
    expect(writes.move?.options?.skipMergeBlocker).toBeUndefined();
    expect(writes.move?.options?.moveSource).toBe("user");
    const record = writes.move?.options?.outsideWorkflowClosure;
    expect(record?.reason).toBe("delivered by hand on the operator's laptop");
    expect(record?.authorizedBy).toEqual(OPERATOR);
    expect(record?.authorizationOrigin).toBe("operator-terminal");
    expect(writes.history[0]).toContain("origin operator-terminal");
    expect(writes.audit.find((entry) => entry.mutationType === "task:closed-outside-workflow")?.metadata).toMatchObject({
      authorizationVia: "comment",
      authorizationOrigin: "operator-terminal",
    });
    // The proof now names the ref its ahead-ness was measured against (this fixture records
    // `baseCommitSha: "HEAD"` and declares no base branch, so `HEAD` is the candidate that resolved).
    expect(record?.proof).toEqual([{ surface: "worktree", verdict: "empty", basis: "HEAD" }]);
    // RUFU-1279: the record states WHICH tier proved delivery, and the History line says it too.
    expect(record?.delivery?.tier).toBe("attributed-trunk-commit");
    expect(record?.delivery?.evidence.sha).toBe("2222222222222222222222222222222222222222");
    expect(writes.history[0]).toContain("delivery proof: attributed-trunk-commit");
    // The decision is visible where the operator reads, and the prose lives on the card only.
    expect(writes.history).toHaveLength(1);
    expect(writes.history[0]).toContain("delivered by hand on the operator's laptop");
  });

  it("refuses an agent carrying no operator reference at all", async () => {
    const { store, writes } = buildStore(buildTask({}), { agentDisposition: "allow" });
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: AGENT, authorization: {} }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("principal-not-authorized");
    expect(result.sentence).toBe(describeOutsideWorkflowClosureRefusal("principal-not-authorized", { taskId: "RUFU-1144" }));
    expect(writes.move).toBeUndefined();
    expect(writes.history).toHaveLength(0);
  });

  it("refuses a reference-carrying agent whose policy does not resolve the category to allow", async () => {
    const { store, writes } = buildStore(buildTask({}), { agentDisposition: "require-approval" });
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: AGENT }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("principal-not-authorized");
    expect(writes.move).toBeUndefined();
  });

  it("accepts an explicitly granted agent that carries the operator's own comment", async () => {
    const { store, writes } = buildStore(buildTask({}), { agentDisposition: "allow", deliveryProof: "attributed-trunk-commit" });
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: AGENT }));

    expect(result.closed).toBe(true);
    expect(writes.move?.toColumn).toBe("done");
    expect(writes.history[0]).toContain("agent agent-1");
  });

  it("refuses an agent-authored comment as an operator carry", async () => {
    const { store, writes } = buildStore(buildTask({}), { agentDisposition: "allow" });
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: AGENT, authorization: { operatorCommentId: AGENT_COMMENT.id } }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-origin-unauthenticated");
    expect(writes.move).toBeUndefined();
    expect(writes.audit[0]?.metadata).toMatchObject({
      refusalCode: "authorization-origin-unauthenticated",
      authorizationVia: "comment",
      authorizationOrigin: "agent-shell",
    });
  });

  it.each([
    { label: "operator terminal with a machine display author", origin: "operator-terminal", author: "agent-1", source: "agent", accepted: true },
    { label: "board HTTP with a human display author", origin: "board-http", author: "user", source: "user", accepted: true },
    { label: "agent shell cannot borrow a human author", origin: "agent-shell", author: "user", source: "user", accepted: false },
    { label: "agent session cannot borrow a human author", origin: "agent-session", author: "user", source: "user", accepted: false },
    { label: "external sync cannot authorize", origin: "external-sync", author: "user", source: "user", accepted: false },
    { label: "unknown cannot authorize", origin: "unknown", author: "user", source: "user", accepted: false },
    { label: "legacy missing origin cannot authorize", origin: undefined, author: "user", source: "user", accepted: false },
    { label: "malformed origin is coerced to unknown", origin: 42, author: "user", source: "user", accepted: false },
    { label: "case folding is not authentication", origin: "OPERATOR-TERMINAL", author: "user", source: "user", accepted: false },
  ])("$label", async ({ origin, author, source, accepted }) => {
    const comment = {
      id: "cmt-origin-table",
      text: "close this card",
      author,
      source,
      createdAt: "2026-12-20T00:00:00.000Z",
      ...(origin !== undefined ? { origin } : {}),
    };
    const task = { ...buildTask({}), comments: [comment] } as Task;
    const { store, writes } = buildStore(task, { deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ authorization: { operatorCommentId: comment.id } }));

    if (accepted) {
      expect(result.closed).toBe(true);
      if (!result.closed) return;
      expect(result.record.authorizationOrigin).toBe(origin);
      expect(writes.history[0]).toContain(`origin ${origin}`);
    } else {
      expect(result.closed).toBe(false);
      if (result.closed) return;
      expect(result.code).toBe("authorization-origin-unauthenticated");
      expect(writes.move).toBeUndefined();
      const resolvedOrigin = typeof origin === "string" && ["agent-shell", "agent-session", "external-sync", "unknown"].includes(origin)
        ? origin
        : "unknown";
      expect(writes.audit[0]?.metadata).toMatchObject({
        refusalCode: "authorization-origin-unauthenticated",
        authorizationVia: "comment",
        authorizationOrigin: resolvedOrigin,
      });
    }
  });

  it("keeps a missing comment row in the missing-reference refusal class", async () => {
    const { store, writes } = buildStore(buildTask({}), {});
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ authorization: { operatorCommentId: "does-not-exist" } }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-reference-missing");
    expect(writes.audit[0]?.metadata).toMatchObject({ refusalCode: "authorization-reference-missing" });
  });

  it("refuses a reference-free operator, because a reason alone is not authorization", async () => {
    const { store } = buildStore(buildTask({}), {});
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ authorization: {} }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-reference-missing");
  });

  it.each([
    [{ userPaused: true }, "operator-held"] as const,
    [{ paused: true }, "operator-held"] as const,
    // RUFU-648's terminal-until-human park: the fence itself names a human close as the only remedy.
    [
      { paused: true, externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED" } },
      "operator-held",
    ] as const,
    // `userPaused` wins over an engine fence: the operator's own flag is never inferred away.
    [
      { userPaused: true, externalBlock: { origin: "host-environment", code: "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE" } },
      "operator-held",
    ] as const,
    // A pause reason the ONE engine-park authority does not recognize stays an unattributed mirror. The
    // closure must not grow a second opinion about what `paused` means (RUFU-1308 rule 3).
    [{ paused: true, pausedReason: "some-reason-no-lane-authors" }, "operator-held"] as const,
  ])("refuses while an operator hold stands (%s)", async (script, code) => {
    const { store, writes } = buildStore(buildTask(script), {});
    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe(code);
    expect(writes.move).toBeUndefined();
  });

  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-17:54 (RUFU-1273):
  The twelve measured cards (`origin:"host-environment"`, `code:"WORK_ITEM_CLAIM_PROOF_UNAVAILABLE"`,
  delivery proven by their own `merge_details.commitSha`) were refused as `operator-held` because the
  ladder asked the mirror who decided. A motor-authored freeze is not a human hold, and closing a
  DELIVERED card over it destroys nothing.

  FNXC:OutsideWorkflowClosure 2026-12-04-11:19 (RUFU-1139):
  This case used to assert that the fence SURVIVES the closure. That half was never reachable for a card
  that still had to cross: the freeze is a `paused` mirror, `getTaskMergeBlocker` reads `paused` before
  anything else, and `moveTask(→ done)` refused with `task is paused` — so the fence surviving as evidence
  was the same fact as the card being unclosable (measured on RUFU-1139 at 11:05Z, and 17 siblings already
  sit in `done` wearing the fence precisely because nothing could cross them). RUFU-1308's own rule decided
  the trade: a fix that spares one closure shape leaves a delivered card wearing a `paused` badge forever.
  The freeze now comes off wholly in both shapes, and what survives as the evidence that the card was ever
  frozen is the durable closure record, its History line naming the discharged code and origin, and the
  `task:closed-outside-workflow` row — not a disposition marker on a card that has landed.
  */
  it("closes a delivered card whose pause is an engine-authored FN-209 freeze, and discharges that freeze", async () => {
    const fence = { origin: "host-environment", code: "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE", source: "session-failure" };
    const { store, writes } = buildStore(buildTask({ paused: true, pausedReason: "external-block", externalBlock: fence }), { deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    const closed = await store.getTask("RUFU-1144");
    expect(closed?.column).toBe("done");
    // Wholly, per RUFU-648: fence plus its mirrors, so no row lands delivered still wearing a Blocked badge.
    expect(closed?.externalBlock).toBeNull();
    expect(closed?.paused).toBe(false);
    expect(closed?.status).toBeNull();
    expect(closed?.error).toBeNull();
    // The operator's own flag is not in the clear, at any shape.
    for (const update of writes.updated ?? []) {
      expect(update).not.toHaveProperty("userPaused");
    }
    // Delivery metadata survives the closure: the branch is evidence, not debris.
    expect(closed?.branch).toBe("fusion/RUFU-1144");
  });

  /*
  FNXC:OutsideWorkflowClosure 2026-12-03-14:53 (RUFU-1308):
  The fenceless engine park is the population RUFU-1273's fence test never reached: triage's stuck-kill park
  writes `paused` + `pausedReason` + `pausedByAgentId` and no `externalBlock`, so it read as a human hold and
  the delivered card could not be retired. Measured on RUFU-1314 (fix commit `e92c8ca611`, an ancestor of
  `main`) on 2026-12-03, one day after three sibling cards recorded the same refusal in their
  `closure-blocked` documents. The invariant is asked across BOTH closure shapes — the crossing and the
  record-only write — because a fix that only widens one of them leaves a terminal-lane card wearing a
  `paused` badge forever.
  */
  it("closes a delivered card whose pause is an engine stuck-loop park, and lifts that park", async () => {
    const { store, writes } = buildStore(buildTask({ paused: true, pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON }), { deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    const closed = await store.getTask("RUFU-1144");
    expect(closed?.column).toBe("done");
    expect(closed?.paused).toBe(false);
    expect(closed?.pausedReason).toBeNull();
    // The clear is the SAME builder's patch, not a hand-written pair of fields.
    expect(writes.updated).toContainEqual({ paused: false, pausedReason: null });
    // Delivery metadata survives the closure: the branch and worktree are evidence, not debris.
    expect(closed?.branch).toBe("fusion/RUFU-1144");
    expect(writes.move?.options?.outsideWorkflowClosure).toBeDefined();
  });

  it("lifts the engine park in the same write that records a record-only closure", async () => {
    const { store, writes } = buildStore(
      buildTask({ column: "done", paused: true, pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON }),
      { deliveryProof: "attributed-trunk-commit" },
    );

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    expect(writes.move).toBeUndefined();
    expect(writes.updated).toHaveLength(1);
    const only = writes.updated[0]!;
    expect(only.paused).toBe(false);
    expect(only.pausedReason).toBeNull();
    expect((only.sourceMetadataPatch as Record<string, unknown>)?.[OUTSIDE_WORKFLOW_CLOSURE_KEY]).toBeDefined();
  });

  it.each([
    ["no pause at all", {}, "none"],
    ["the operator's own flag", { userPaused: true }, "operator"],
    ["operator's flag over an engine fence", { userPaused: true, externalBlock: { origin: "host-environment" } }, "operator"],
    ["RUFU-648 park, mirror set", { paused: true, externalBlock: { origin: "operator-closure" } }, "operator"],
    ["RUFU-648 park, mirror wiped", { externalBlock: { origin: "operator-closure" } }, "operator"],
    ["motor freeze", { paused: true, externalBlock: { origin: "host-environment", code: "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE" } }, "engine"],
    ["mirror with no fence", { paused: true }, "unattributed"],
  ] as const)("classifyClosurePauseHold reads %s as %s", (_label, row, expected) => {
    expect(classifyClosurePauseHold(row as Pick<Task, "paused" | "userPaused" | "externalBlock">)).toBe(expected);
  });

  it("refuses a blank reason", async () => {
    const { store } = buildStore(buildTask({}), {});
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ reason: "   " }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("reason-missing");
  });

  it("refuses a second crossing on a card that already carries a record", async () => {
    const existing = {
      kind: "delivered-outside-workflow",
      at: "2026-11-29T07:00:00.000Z",
      reason: "closed last week",
      authorizedBy: { principal: "operator-session", actorKind: "operator" },
      authorization: { operatorCommentId: HUMAN_COMMENT.id },
      proof: [],
    } satisfies OutsideWorkflowClosureRecord;
    const { store, writes } = buildStore(buildTask({ existingRecord: existing }), {});
    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("already-closed-outside-workflow");
    expect(writes.move).toBeUndefined();
  });

  it.each([
    [{ commitsAhead: 3 }, "commits-ahead"] as const,
    [{ dirty: true }, "checkout-dirty"] as const,
  ])("refuses a checkout that still holds what Fusion owes (%s → %s)", async (script, code) => {
    const { store, writes } = buildStore(buildTask(script), script);
    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe(code);
    expect(result.sentence).toBe(describeOutsideWorkflowClosureRefusal(code, { taskId: "RUFU-1144" }));
    expect(writes.move).toBeUndefined();
    expect(writes.history).toHaveLength(0);
  });

  it("refuses when the checkout cannot be measured, because unknown is never empty", async () => {
    const { store, writes } = buildStore(buildTask({}), {});
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the second stub site follows the seam to argv.
    (store as unknown as { runGitArgvCommand: (a: readonly string[]) => Promise<unknown> }).runGitArgvCommand = async () => ({ exitCode: 128, stdout: "", timedOut: true, bufferExceeded: false });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("git-unreadable");
    expect(writes.move).toBeUndefined();
  });
});

/*
FNXC:CommentOrigin 2026-12-20-17:50 (RUFU-1269):
The human-authorization door on a terminal-lane write must not be mintable by the party asking for the
closure. A comment row authorizes only when its store-stamped `origin` is operator-class; the `author`
and `source` strings are display metadata the gate never consults. These cases hold the invariant
across shapes: the legacy row (author+source "user", no origin) and the CLI-minted row (author "user",
origin "agent-shell"), for an operator actor AND an allow-granted agent actor, on a second card id in a
different lane — and a hostile input whose authorization object carries its own `origin` property must
not close either, because the seam resolves the origin off the stored row and reads nothing else.
*/
describe("closeTaskOutsideWorkflow — the comment origin is not caller-mintable (RUFU-1269)", () => {
  const UNPROVEN = [
    { label: "legacy row with author+source user and no origin", comment: LEGACY_OPERATOR_COMMENT, resolvedOrigin: "unknown" },
    { label: "CLI-minted row with author user and origin agent-shell", comment: CLI_MINTED_COMMENT, resolvedOrigin: "agent-shell" },
  ] as const;

  it.each(UNPROVEN)("refuses $label for an operator actor, writing no move and no History line", async ({ comment, resolvedOrigin }) => {
    const task = { ...buildTask({}), comments: [comment] } as Task;
    const before = { workflowStepResults: task.workflowStepResults, mergeDetails: task.mergeDetails };
    const { store, writes } = buildStore(task, {});

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ authorization: { operatorCommentId: comment.id } }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-origin-unauthenticated");
    expect(writes.move).toBeUndefined();
    expect(writes.history).toHaveLength(0);
    const after = await store.getTask(task.id);
    expect(after.workflowStepResults).toEqual(before.workflowStepResults);
    expect(after.mergeDetails).toBe(before.mergeDetails);
    expect(writes.audit[0]?.metadata).toMatchObject({
      refusalCode: "authorization-origin-unauthenticated",
      authorizationVia: "comment",
      authorizationOrigin: resolvedOrigin,
    });
  });

  it.each(UNPROVEN)("refuses $label for an allow-granted agent actor", async ({ comment, resolvedOrigin }) => {
    const task = { ...buildTask({}), comments: [comment] } as Task;
    const { store, writes } = buildStore(task, { agentDisposition: "allow" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ actor: AGENT, authorization: { operatorCommentId: comment.id } }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-origin-unauthenticated");
    expect(writes.move).toBeUndefined();
    expect(writes.history).toHaveLength(0);
    expect(writes.audit[0]?.metadata).toMatchObject({
      refusalCode: "authorization-origin-unauthenticated",
      authorizationOrigin: resolvedOrigin,
    });
  });

  it("refuses the same two shapes on a second card id in a different lane", async () => {
    for (const { comment } of UNPROVEN) {
      const task = { ...buildTask({ column: "todo" }), id: "RUFU-9999", branch: "fusion/RUFU-9999", comments: [comment] } as Task;
      const { store, writes } = buildStore(task, {});

      const result = await closeTaskOutsideWorkflowImpl(store, attempt({ taskId: "RUFU-9999", authorization: { operatorCommentId: comment.id } }));

      expect(result.closed).toBe(false);
      if (result.closed) return;
      expect(result.code).toBe("authorization-origin-unauthenticated");
      expect(writes.move).toBeUndefined();
      expect(writes.history).toHaveLength(0);
    }
  });

  it("ignores an origin property smuggled into the authorization input", async () => {
    const task = { ...buildTask({}), comments: [CLI_MINTED_COMMENT] } as Task;
    const { store, writes } = buildStore(task, {});

    const authorization = { operatorCommentId: CLI_MINTED_COMMENT.id, origin: "operator-terminal" } as unknown as CloseTaskOutsideWorkflowInput["authorization"];
    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ authorization }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-origin-unauthenticated");
    expect(writes.move).toBeUndefined();
    expect(writes.history).toHaveLength(0);
  });
});

/*
FNXC:OutsideWorkflowClosure 2026-11-30-19:39 (RUFU-1278):
A refused batch was undiagnosable because the verdict existed only as stderr of a process the operator
had already interrupted. These two cases hold the dry run to its one contract: it must say exactly what
a live run would have said, and it must say it while touching nothing — `moveTask`, `updateTask` and the
History seam all stay untouched, and the card keeps both its column and its empty closure record.
*/
describe("closeTaskOutsideWorkflow — a dry run answers without writing", () => {
  it("returns the would-close verdict and leaves the row untouched", async () => {
    const { store, writes } = buildStore(buildTask({}), { deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt({ dryRun: true }));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect("wouldClose" in result && result.wouldClose).toBe(true);
    if (!("wouldClose" in result)) return;
    expect(result.fromColumn).toBe("in-review");
    expect(result.toColumn).toBe("done");
    expect(result.recordOnly).toBe(false);
    expect(result.proof).toEqual([{ surface: "worktree", verdict: "empty", basis: "HEAD" }]);
    // RUFU-1278 contract: the dry run answers with the SAME tiered verdict a live run enforces.
    expect(result.delivery.proved).toBe(true);
    if (result.delivery.proved) expect(result.delivery.tier).toBe("attributed-trunk-commit");
    expect(writes.move).toBeUndefined();
    expect(writes.updated).toHaveLength(0);
    expect(writes.history).toHaveLength(0);
    const after = await store.getTask("RUFU-1144");
    expect(after.column).toBe("in-review");
    expect((after.sourceMetadata ?? {})[OUTSIDE_WORKFLOW_CLOSURE_KEY]).toBeUndefined();
  });

  it("answers a dirty checkout with the same refusal a live run answers", async () => {
    const dryStore = buildStore(buildTask({}), { dirty: true });
    const liveStore = buildStore(buildTask({}), { dirty: true });

    const dry = await closeTaskOutsideWorkflowImpl(dryStore.store, attempt({ dryRun: true }));
    const live = await closeTaskOutsideWorkflowImpl(liveStore.store, attempt());

    expect(dry).toEqual(live);
    expect(dry.closed).toBe(false);
    if (dry.closed) return;
    expect(dry.code).toBe("checkout-dirty");
    expect(dryStore.writes.move).toBeUndefined();
    expect(dryStore.writes.history).toHaveLength(0);
  });
});

/*
FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077, Surface Enumeration):
The closure-probe lane is one of the three door kinds the data-boundary invariant must
cover. This case drives the real closure ladder over the fake store and asserts the
metacharacter-bearing baseBranch value arrives at the probe seam as exactly one argv
element — never as shell words to be expanded.
*/
describe("closeTaskOutsideWorkflow — argv data boundary (RUFU-1077)", () => {
  it("carries a metacharacter baseBranch as exactly one argv element through the probes", async () => {
    capturedArgvCalls.length = 0;
    const task = buildTask({});
    (task as unknown as { baseBranch?: string }).baseBranch = "$(touch PWNED)";
    const { store } = buildStore(task, { deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    // The same ladder verdict the base fixture answers: the value changed no decision.
    expect(result.closed).toBe(true);
    const verify = capturedArgvCalls.find((args) => args.includes("--verify"));
    expect(verify, "the resolve-integration-base probe must have run").toBeDefined();
    // The candidate with its ^{commit} suffix is ONE element, byte-equal.
    expect(verify!.includes("refs/heads/$(touch PWNED)^{commit}")).toBe(true);
    expect(verify!.filter((element) => element.includes("PWNED"))).toHaveLength(1);
    // And no side effect exists anywhere the probes could have written.
    expect(existsSync(join(process.cwd(), "PWNED"))).toBe(false);
  });
});

/*
FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
Seam-level cases for the delivery ladder itself. The pure-ladder table tests decide from supplied
observations; these drive the REAL seam over the hand-rolled store so the wiring — the git reads, the
step-5b placement, the refusal shape, the record and History stamping — is what is asserted. The
husk case is the symptom this card removes: a branch cut from the trunk and never committed passes
`merge-base --is-ancestor` by construction, and the seam must now refuse it by name.
*/
describe("closeTaskOutsideWorkflow — the delivery ladder at the seam (RUFU-1279)", () => {
  it("refuses a husk card with delivery-proof-branch-tautology and writes nothing but the refused audit row", async () => {
    // Default script: no deliveryProof stated, so every new read answers truthfully about an
    // unproven card — the branch never carried a commit and the trunk window holds no attribution.
    const { store, writes } = buildStore(buildTask({}), {});
    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("delivery-proof-branch-tautology");
    expect(result.sentence).toBe(describeOutsideWorkflowClosureRefusal("delivery-proof-branch-tautology", { taskId: "RUFU-1144" }));
    // Zero writes: no move, no updateTask, no History line — the card stays parked in its column.
    expect(writes.move).toBeUndefined();
    expect(writes.updated).toHaveLength(0);
    expect(writes.history).toHaveLength(0);
    // Exactly one refused audit row, carrying the closed keys and no prose.
    expect(writes.audit).toHaveLength(1);
    expect(writes.audit[0]!.mutationType).toBe("task:closed-outside-workflow-refused");
    expect(writes.audit[0]!.metadata.refusalCode).toBe("delivery-proof-branch-tautology");
    expect(writes.audit[0]!.metadata.proofTier).toBe("none");
    expect(writes.audit[0]!.metadata.proofSharedTip).toBe(false);
  });

  it("admits a class-A card on own-commit-contained and names the tier in record and History", async () => {
    const script = {
      commitsAhead: 1,
      baseCommitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      deliveryProof: "own-commit-contained",
    } as const;
    const { store, writes } = buildStore(buildTask(script), script);
    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    if (!result.closed) return;
    expect(result.record.delivery?.tier).toBe("own-commit-contained");
    expect(result.record.delivery?.evidence.branch).toBe("fusion/RUFU-1144");
    expect(writes.history[0]).toContain("delivery proof: own-commit-contained");
  });

  it("admits a noCommitsExpected card on a named content-probe and quotes the probe", async () => {
    const task = buildTask({});
    (task as unknown as { noCommitsExpected?: boolean }).noCommitsExpected = true;
    const { store, writes } = buildStore(task, { deliveryProof: "content-probe" });
    const result = await closeTaskOutsideWorkflowImpl(
      store,
      attempt({ deliveryProbe: { trunkPath: "packages/core/src/memory/memory-backup.ts" } }),
    );

    expect(result.closed).toBe(true);
    if (!result.closed) return;
    expect(result.record.delivery?.tier).toBe("content-probe");
    expect(result.record.delivery?.evidence.path).toBe("packages/core/src/memory/memory-backup.ts");
    expect(writes.history[0]).toContain("delivery proof: content-probe");
    expect(writes.history[0]).toContain("packages/core/src/memory/memory-backup.ts");
  });

  it("answers a husk dry run with the identical refusal member a live run returns", async () => {
    const dryStore = buildStore(buildTask({}), {});
    const liveStore = buildStore(buildTask({}), {});

    const dry = await closeTaskOutsideWorkflowImpl(dryStore.store, attempt({ dryRun: true }));
    const live = await closeTaskOutsideWorkflowImpl(liveStore.store, attempt());

    expect(dry).toEqual(live);
    expect(dry.closed).toBe(false);
    if (dry.closed) return;
    expect(dry.code).toBe("delivery-proof-branch-tautology");
    expect(dryStore.writes.move).toBeUndefined();
    expect(dryStore.writes.history).toHaveLength(0);
  });
});
