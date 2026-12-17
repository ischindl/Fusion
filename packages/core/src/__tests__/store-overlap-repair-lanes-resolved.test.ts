/*
FNXC:WorkflowLifecycleColumns 2026-07-31-01:10 (batch-core feed: store.ts 11 → 0):

THE INVARIANT: the overlap-blocker repair reads the board's own lanes at every step.

The repair was inert END TO END on a renamed board, and each step failed the same way:

  - the repairable-state gate refused a card sitting in the board's own hold lane
    ("not a repairable todo state");
  - the blocker's active-lease check saw no lease, so a live blocker read as stale;
  - the dependency check never saw a finished dependency as resolved, so the repair re-blocked the
    card it had just unblocked;
  - the reroute search found no active holders and no queued candidates.

A repair that declines everything is indistinguishable in the logs from a board with nothing to
repair, which is why this file drives the REAL method rather than the extracted predicate alone.

`repairOverlapBlocker` is invoked with `.call()` on a minimal `this` supplying exactly what the body
touches — the same shape `project-engine-merge-lane-resolved.test.ts` uses. `ProjectEngine`-style
construction of a whole TaskStore is not something a unit test should do, and the body under test is
the shipped one, not a copy.

WHY THE HOLD GATE REFUSES RATHER THAN DEFAULTS when a workflow resolves with no hold lane: that is an
ANSWER (this board has nowhere repairable), not a missing one. Substituting "todo" there would point
the operator at a column the board does not have — the phantom-lane bug greptile caught on #2775.

REVERT PROOF, measured: restore the literals and 4 of the 9 cases fail. The default-board cases keep
passing, so they do not pin the fix on their own.
*/
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../types.js";
import { classifyRepairFileScopeLease, holdsRepairFileScopeLease, TaskStore } from "../store.js";
import { fileScopeLeaseScopeFingerprint } from "../tasks/file-scope-lease.js";
import { pgRowToTaskRow, rowToTask } from "../task-store/serialization.js";

/** A board whose hold lane is `backlog`, wip `building`, review `signoff`, complete `shipped`. */
const RENAMED_IR = {
  version: "v2", id: "wf-renamed", name: "renamed", nodes: [], edges: [],
  columns: [
    { id: "backlog", name: "Backlog", traits: [{ trait: "intake" }, { trait: "hold" }] },
    { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "signoff", name: "Sign-off", traits: [{ trait: "merge" }] },
    { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
  ],
};

/** Multiple membership lanes exercise the distinction between a move target and a role set. */
const MULTI_LEASE_IR = {
  version: "v2", id: "wf-multi-lease", name: "multi lease", nodes: [], edges: [],
  columns: [
    { id: "backlog", name: "Backlog", traits: [{ trait: "intake" }, { trait: "hold" }] },
    { id: "building-primary", name: "Building primary", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "building-secondary", name: "Building secondary", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "signoff-primary", name: "Sign-off primary", traits: [{ trait: "merge" }] },
    { id: "signoff-secondary", name: "Sign-off secondary", traits: [{ trait: "merge" }] },
    { id: "shipped-primary", name: "Shipped primary", traits: [{ trait: "complete" }] },
    { id: "shipped-secondary", name: "Shipped secondary", traits: [{ trait: "complete" }] },
    /*
    FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
    The archived column was in this fixture at FN-9442 (dbfddd2e55) and merge f2db502381 dropped it
    while keeping the `it.each` arm that names `vault`, so the "prerequisite reaches a terminal column"
    case measured an UNDECLARED column instead. Restored: `isTerminalColumnRole` counts archived as
    finished, which is exactly what that arm proves.
    */
    { id: "vault", name: "Vault", traits: [{ trait: "archived" }] },
  ],
};

/** Same board with the hold trait removed — resolvable, but with nowhere repairable. */
const NO_HOLD_IR = {
  ...RENAMED_IR,
  columns: RENAMED_IR.columns.map((c) =>
    c.id === "backlog" ? { ...c, traits: [{ trait: "intake" }] } : c,
  ),
};

function card(id: string, column: string, extra: Record<string, unknown> = {}): Task {
  return {
    id, column, dependencies: [], steps: [], overlapBlockedBy: null, status: null,
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), ...extra,
  } as unknown as Task;
}

function harness(
  tasks: Task[],
  ir: unknown,
  subject: Task,
  scopes: Record<string, string[]> = {},
  beforeUpdate?: (taskId: string) => void,
) {
  const selection = { workflowId: "wf-renamed", stepIds: [] as string[] };
  let irReads = 0;
  const updates: Array<Record<string, unknown>> = [];
  const self = {
    getTask: vi.fn(async (id: string) => tasks.find((t) => t.id === id) ?? subject),
    listTasks: vi.fn(async () => tasks),
    getSettings: vi.fn(async () => ({ overlapIgnorePaths: [] })),
    parseFileScopeFromPrompt: vi.fn(async (taskId: string) => scopes[taskId] ?? ["src/shared.ts"]),
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the overlap-repair inspections now ride
    // the argv seam; the discriminator moves from the command string to the args array and the
    // discriminated outcome (rev-list answers "0", everything else empty) is unchanged.
    runGitArgvCommand: vi.fn(async (args: readonly string[]) => ({
      exitCode: 0, timedOut: false, bufferExceeded: false,
      stdout: args.includes("rev-list") ? "0\n" : "", stderr: "", signal: null,
    })),
    updateTaskAtomic: vi.fn(async (taskId: string, mutate: (t: Task) => unknown) => {
      beforeUpdate?.(taskId);
      const current = tasks.find((candidate) => candidate.id === taskId) ?? subject;
      const patch = mutate(current);
      if (patch) {
        updates.push(patch as Record<string, unknown>);
        Object.assign(current, patch);
      }
      return { ...current, ...(patch as object) };
    }),
    getTaskWorkflowSelection: () => (ir ? selection : undefined),
    getTaskWorkflowSelectionAsync: async () => (ir ? selection : undefined),
    getWorkflowDefinition: async () => {
      irReads += 1;
      return ir ? { ir } : undefined;
    },
    logEntry: vi.fn(async () => undefined),
    emit: vi.fn(),
    isWatching: false,
    taskCache: new Map(),
    findCurrentOverlapBlockerForRepair: TaskStore.prototype["findCurrentOverlapBlockerForRepair" as keyof TaskStore],
  };

  const run = (options: Record<string, unknown> = {}) =>
    (TaskStore.prototype as unknown as {
      repairOverlapBlocker: (this: unknown, id: string, o?: unknown) => Promise<{ reason?: string; repaired?: boolean; message?: string; currentOverlapBlockedBy?: string | null; releaseRefusalClause?: string; releaseReceiptCommitted?: boolean }>;
    }).repairOverlapBlocker.call(self, subject.id, options);

  return { run, updates, irReads: () => irReads };
}

describe("file-scope release receipt hydration", () => {
  it("retains a PostgreSQL JSONB receipt through the production row mapper", () => {
    const receipt = {
      holderId: "FN-holder", holderLineageId: "lineage-holder", scopeFingerprint: "scope",
      releasedFollowerIds: ["FN-follower"], checkoutIdentity: "no-checkout" as const,
      inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
    };
    const task = rowToTask(pgRowToTaskRow({
      id: "FN-holder", description: "holder", priority: "normal", column: "todo", status: null,
      currentStep: 0, fileScopeLeaseRelease: receipt,
    }, ["fileScopeLeaseRelease"]));
    expect(task.fileScopeLeaseRelease).toEqual(receipt);
  });
});

describe("holdsRepairFileScopeLease resolves the candidate's own lanes", () => {
  it.each(["in-review", "in-progress", "todo", "signoff", "building"])("releases confirmed landing in %s before classifying retained checkouts", (column) => {
    const holder = card("FN-2", column, { worktree: "/wt/retained", mergeDetails: { mergeConfirmed: true } });
    expect(classifyRepairFileScopeLease(holder, undefined)).toBe("none");
    expect(classifyRepairFileScopeLease(holder, { wip: "building", review: "signoff" })).toBe("none");
  });

  it("recognises a RENAMED wip lane", () => {
    expect(holdsRepairFileScopeLease(card("FN-1", "building"), { wip: "building", review: "signoff" })).toBe(true);
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  The two copies of this predicate must keep agreeing, and on the review lane they now agree by holding
  NOTHING: a review-trait card writes nothing, so it claims nothing whether or not its checkout is
  retained. The WIP line below is the parity case that still asserts a claim.
  */
  it("releases the review lane entirely while the WIP lane keeps its claim, as the scheduler's copy does", () => {
    expect(holdsRepairFileScopeLease(card("FN-1", "signoff"), { wip: "building", review: "signoff" })).toBe(false);
    expect(holdsRepairFileScopeLease(card("FN-1", "signoff", { worktree: "/wt" }), { wip: "building", review: "signoff" })).toBe(false);
    expect(holdsRepairFileScopeLease(card("FN-1", "building", { worktree: "/wt" }), { wip: "building", review: "signoff" })).toBe(true);
  });

  it("keeps the legacy literals when the workflow cannot be resolved", () => {
    expect(holdsRepairFileScopeLease(card("FN-1", "in-progress"), undefined)).toBe(true);
    expect(holdsRepairFileScopeLease(card("FN-1", "building"), undefined)).toBe(false);
    // RUFU-832: the unresolvable-workflow literal fallback answers the review lane the same way.
    expect(holdsRepairFileScopeLease(card("FN-1", "in-review", { worktree: "/wt" }), undefined)).toBe(false);
  });

  it("answers false for a half a resolved board does not declare, rather than substituting one", () => {
    expect(holdsRepairFileScopeLease(card("FN-1", "in-progress"), { wip: undefined, review: "signoff" })).toBe(false);
  });
});

describe("classifyRepairFileScopeLease", () => {
  const lanes = {
    wip: "building",
    review: "signoff",
    terminal: new Set(["shipped", "vault"]),
  };

  it("releases a review card of any status while WIP, dormant, and terminal answers stand", () => {
    // RUFU-832: the review line dropped its checkout clause entirely - a review lane holds no lease.
    expect(classifyRepairFileScopeLease(card("FN-1", "signoff", { status: "failed", worktree: "/wt" }), lanes)).toBe("none");
    expect(classifyRepairFileScopeLease(card("FN-1", "building"), lanes)).toBe("active");
    expect(classifyRepairFileScopeLease(card("FN-1", "signoff"), lanes)).toBe("none");
    expect(classifyRepairFileScopeLease(card("FN-1", "backlog", { worktree: "/wt" }), lanes)).toBe("dormant");
    expect(classifyRepairFileScopeLease(card("FN-1", "shipped", { worktree: "/wt" }), lanes)).toBe("none");
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  Every way a review-lane card can look "still busy" or "still holding something", answered the same
  way. The retained checkout is the merge's source, not a claim on another card's files, so none of
  these forms may keep a planning-lane card parked. The scheduler's twin of this matrix is pinned in
  `packages/engine/src/__tests__/review-lane-file-scope-lease-release.test.ts`; the two files together
  are what make "one answer, two classifiers" checkable instead of merely asserted, because the drift
  between those two answers is the incident this card removed.
  */
  it.each([
    ["no status", {}],
    ["a failed review remediation", { status: "failed" }],
    ["a queued merge wait", { status: "queued" }],
    ["an engine pause", { paused: true }],
    ["an operator hold with auto-merge off", { userPaused: true, autoMerge: false }],
    ["a retained singular checkout", { worktree: "/wt/keep" }],
    ["retained workspace checkouts", { workspaceWorktrees: { "repo-a": { worktreePath: "/wt/keep/repo-a" } } }],
  ])("a review card retaining %s still owns no lease", (_label, extra) => {
    expect(classifyRepairFileScopeLease(card("FN-1", "signoff", extra), lanes)).toBe("none");
    // And the same shape on a board whose workflow cannot be resolved at all.
    expect(classifyRepairFileScopeLease(card("FN-1", "in-review", extra), undefined)).toBe("none");
  });
});

describe("repairOverlapBlocker resolves the board's own lanes", () => {
  it.each(["singular", "workspace"])("repairs a landed blocker retaining a %s checkout without completing its review", async (kind) => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const blocker = card("FN-2", "signoff", {
      mergeDetails: { mergeConfirmed: true }, status: "failed",
      ...(kind === "singular" ? { worktree: "/wt/retained" } : {
        workspaceWorktrees: { repo: { worktreePath: "/wt/repo" } },
      }),
    });
    const { run, updates } = harness([subject, blocker], RENAMED_IR, subject);
    await expect(run()).resolves.toMatchObject({ repaired: true, reason: "repaired" });
    expect(updates.at(-1)).toMatchObject({ overlapBlockedBy: null });
    expect(blocker).toMatchObject({ column: "signoff", status: "failed" });
  });

  it.each(["current", "reroute"])("ignores dependency-blocked dormant holders during %s repair", async (surface) => {
    const subject = card("FN-9", "backlog", { overlapBlockedBy: surface === "current" ? "FN-1" : "FN-old", status: "queued" });
    const holder = card("FN-1", "backlog", { worktree: "/wt/preserved", dependencies: ["FN-3"], priority: "urgent" });
    /*
    FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
    FN-509 replaced the priority tiebreak with ONE arrival-ordered queue, so a prerequisite that shares
    the subject's `createdAt` now ranks AHEAD of it by id suffix alone and would become a legitimate
    reroute target — the fixture's old "low priority cannot pass" guarantee no longer exists. The
    prerequisite is dated AFTER the subject so this case states its actual subject (the dependency-
    blocked holder downgrade) instead of an ordering accident.
    */
    const prerequisite = card("FN-3", "backlog", { priority: "low", createdAt: "2026-01-02T00:00:00.000Z" });
    const before = structuredClone(holder);
    const { run, updates } = harness([subject, holder, prerequisite, card("FN-old", "shipped")], RENAMED_IR, subject);
    await expect(run()).resolves.toMatchObject({ reason: "repaired", repaired: true });
    expect(updates.at(-1)).toMatchObject({ overlapBlockedBy: null, status: null });
    expect(holder).toEqual(before);
  });

  it.each(["signoff-secondary", "shipped-secondary", "vault"])("retains dormant ordering after a prerequisite reaches %s", async (column) => {
    const subject = card("FN-9", "backlog", { overlapBlockedBy: "FN-1" });
    const holder = card("FN-1", "backlog", { worktree: "/wt/preserved", dependencies: ["FN-3"] });
    const { run } = harness([subject, holder, card("FN-3", column)], MULTI_LEASE_IR, subject);
    /*
    FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
    The refusal now names its clause: the senior dormant holder reaches the release arm and is withheld
    by `not-paused` — the scopes still overlap and the lease is still held, which is exactly what
    `scopes-still-overlap` has always meant.
    */
    await expect(run()).resolves.toMatchObject({ reason: "scopes-still-overlap", repaired: false, releaseRefusalClause: "not-paused" });
  });

  it("does not reroute to a queued holder without a checkout while its prerequisite is unmet", async () => {
    const subject = card("FN-9", "backlog", { overlapBlockedBy: "FN-old" });
    const holder = card("FN-1", "backlog", { dependencies: ["FN-3"], priority: "urgent" });
    /* FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): the prerequisite is dated after the
       subject so the queue order cannot make it a reroute target; the subject under test is the
       dependency-blocked downgrade, not an ordering accident. */
    const { run } = harness([subject, holder, card("FN-3", "backlog", { priority: "low", createdAt: "2026-01-02T00:00:00.000Z" }), card("FN-old", "shipped")], RENAMED_IR, subject);
    await expect(run()).resolves.toMatchObject({ reason: "repaired", repaired: true });
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832): the `building` arm is the one that still proves a
  holder survives unmet prerequisites; a review-lane holder no longer holds a lease at all, so the
  former `signoff` arm of this pair is covered as a release by the repair case below and by
  review-lane-file-scope-lease-release.test.ts.
  */
  it.each(["building"])("preserves an active %s holder even with unmet prerequisites", async (column) => {
    const subject = card("FN-9", "backlog", { overlapBlockedBy: "FN-1" });
    const holder = card("FN-1", column, { worktree: "/wt/preserved", dependencies: ["FN-3"] });
    const { run } = harness([subject, holder, card("FN-3", "backlog")], RENAMED_IR, subject);
    // FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): the active holder reaches the release
    // arm and is withheld by `not-paused` — an in-flight WIP claim is never speculatively released.
    await expect(run()).resolves.toMatchObject({ reason: "scopes-still-overlap", repaired: false, releaseRefusalClause: "not-paused" });
  });

  it("keeps a ready dormant holder eligible when a referenced prerequisite is absent", async () => {
    const subject = card("FN-9", "backlog", { overlapBlockedBy: "FN-1" });
    const holder = card("FN-1", "backlog", { worktree: "/wt/preserved", dependencies: ["FN-missing"] });
    const { run } = harness([subject, holder], RENAMED_IR, subject);
    // FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): absent prerequisite is NOT unmet work,
    // so the holder stays a claim and the release arm answers `not-paused`.
    await expect(run()).resolves.toMatchObject({ reason: "scopes-still-overlap", repaired: false, releaseRefusalClause: "not-paused" });
  });

  it("merges a second follower into a matching durable release receipt", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const holder = card("FN-2", "building", {
      paused: true, priority: "urgent", lineageId: "lineage-2",
      fileScopeLeaseRelease: {
        holderId: "FN-2", holderLineageId: "lineage-2",
        scopeFingerprint: createHash("sha256").update("src/shared.ts").digest("hex"),
        releasedFollowerIds: ["FN-old"], checkoutIdentity: "no-checkout",
        inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
      },
    });
    const { run, updates } = harness([subject, holder], RENAMED_IR, subject);

    await expect(run()).resolves.toMatchObject({ repaired: true, releaseReceiptCommitted: true });
    expect(updates).toContainEqual(expect.objectContaining({
      fileScopeLeaseRelease: expect.objectContaining({ releasedFollowerIds: ["FN-1", "FN-old"], revision: 2 }),
    }));
  });

  it("retracts a just-committed follower waiver when the follower marker loses its CAS", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const holder = card("FN-2", "building", { paused: true, lineageId: "lineage-2" });
    let holderWasReleased = false;
    const { run, updates } = harness(
      [subject, holder, card("FN-other", "shipped")],
      RENAMED_IR,
      subject,
      {},
      (taskId) => {
        if (taskId === holder.id) holderWasReleased = true;
        if (taskId === subject.id && holderWasReleased) subject.overlapBlockedBy = "FN-other";
      },
    );

    await expect(run()).resolves.toMatchObject({ repaired: false, reason: "overlap-blocker-changed" });
    expect(updates).toContainEqual(expect.objectContaining({
      fileScopeLeaseRelease: expect.objectContaining({ releasedFollowerIds: [subject.id] }),
    }));
    expect(updates).toContainEqual({ fileScopeLeaseRelease: undefined });
  });

  it("does not retract an earlier receipt after a later Clear consumes its follower marker", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const holder = card("FN-2", "building", { paused: true, lineageId: "lineage-2" });
    let firstClearCommittedReceipt = false;
    const { run, updates } = harness(
      [subject, holder],
      RENAMED_IR,
      subject,
      {},
      (taskId) => {
        if (taskId === holder.id) firstClearCommittedReceipt = true;
        // Clear A has inserted the follower into the receipt. Clear B then wins the follower
        // marker transition before A reaches its own marker CAS.
        if (taskId === subject.id && firstClearCommittedReceipt) subject.overlapBlockedBy = null;
      },
    );

    await expect(run()).resolves.toMatchObject({ repaired: false, reason: "overlap-blocker-changed" });
    expect(holder.fileScopeLeaseRelease?.releasedFollowerIds).toEqual([subject.id]);
    expect(updates).not.toContainEqual({ fileScopeLeaseRelease: undefined });
  });

  it("releases a paused clean checkout after bounded status and commit inspection", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const holder = card("FN-2", "backlog", {
      paused: true, priority: "urgent", worktree: "/wt/fn-2", baseCommitSha: "base", lineageId: "lineage-2",
      /*
      FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
      FN-509 made the queue strictly arrival-ordered, so a holder sharing the subject's epoch `createdAt`
      never ranks ahead of it and the release arm never runs — the fixture's old "urgent outranks" setup
      no longer holds a claim. A senior holder date is what makes this case reach the release arm at all.
      */
      createdAt: "1969-07-20T20:17:00.000Z",
    });
    const scopes = { [subject.id]: ["src/shared.ts", "docs/shared.md"], [holder.id]: ["src/shared.ts", "docs/shared.md"] };
    const { run, updates } = harness([subject, holder], RENAMED_IR, subject, scopes);

    await expect(run()).resolves.toMatchObject({ repaired: true, reason: "released-speculative-lease", releaseReceiptCommitted: true });
    expect(updates).toContainEqual(expect.objectContaining({
      fileScopeLeaseRelease: expect.objectContaining({
        checkoutIdentity: "clean-checkout",
        releasedFollowerIds: ["FN-1"],
        scopeFingerprint: fileScopeLeaseScopeFingerprint(scopes[holder.id]),
      }),
    }));
  });

  /*
  FNXC:OverlapReleaseClause 2026-12-13-09:20 (RUFU-1118):
  THE SYMPTOM-VERIFICATION CASE. The reported defect was a self-contradicting repair surface:
  `{dryRun:true}` answered `released-speculative-lease` while the identical real call returned HTTP 409
  "changed while its speculative claim was being released" three times on a quiescent row. The pair must
  now answer ONE predicate: a dryRun that says the lease can be released is never followed by a refusal,
  and a refusal always names its clause. No release-arm result may ever report `overlap-blocker-changed`
  or contain the `changed while` sentence again — that reason stays reserved for the follower-marker
  compare-and-set arm above.
  */
  describe("pair agreement: dryRun and the mutation answer one predicate", () => {
    function quiescentHolder(overrides: Record<string, unknown> = {}): Task {
      return card("FN-2", "backlog", {
        paused: true, priority: "urgent", worktree: "/wt/fn-2", baseCommitSha: "base", lineageId: "lineage-2",
        createdAt: "1969-07-20T20:17:00.000Z",
        ...overrides,
      }) as Task;
    }
    const scopes = { "FN-1": ["src/shared.ts", "docs/shared.md"], "FN-2": ["src/shared.ts", "docs/shared.md"] };

    it("never disagrees on a quiescent row: the releasable pair releases, or both refuse with one named clause", async () => {
      const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
      const holder = quiescentHolder();
      const { run, updates } = harness([subject, holder], RENAMED_IR, subject, scopes);

      const pre = await run({ dryRun: true });
      const first = await run();
      const second = await run();

      for (const result of [pre, first, second]) {
        expect(result.reason).not.toBe("overlap-blocker-changed");
        expect(result.message ?? "").not.toContain("changed while");
      }

      if (pre.reason === "scopes-still-overlap") {
        // A dryRun refusal must be mirrored by the mutation, with the SAME clause.
        expect(pre.releaseRefusalClause).toBeTruthy();
        expect(first).toMatchObject({ reason: "scopes-still-overlap", releaseRefusalClause: pre.releaseRefusalClause, repaired: false });
        expect(second).toMatchObject({ reason: "scopes-still-overlap", releaseRefusalClause: pre.releaseRefusalClause, repaired: false });
        expect(first.message).toContain(String(pre.releaseRefusalClause));
      } else {
        // A dryRun that says the lease can be released must be followed by a real release.
        expect(pre.reason).toBe("released-speculative-lease");
        expect(first).toMatchObject({ repaired: true, reason: "released-speculative-lease", releaseReceiptCommitted: true });
        /*
        The first call's release path also cleared the follower's marker, so the second call
        legitimately answers `no-overlap-blocker` (there is nothing left to repair). What must never
        happen is a refusal naming a race: the second call is either repaired or honestly has no
        blocker left — never `overlap-blocker-changed`.
        */
        expect(["repaired", "released-speculative-lease", "no-overlap-blocker"]).toContain(second.reason);
        expect(second.repaired || second.reason === "no-overlap-blocker").toBe(true);
        expect(updates).toContainEqual(expect.objectContaining({ overlapBlockedBy: null }));
      }
    });

    it("agrees on the receipt-fence refusal the dryRun used to skip", async () => {
      /*
      The second reproduction the measured evidence implies: the SAME quiescent fixture carrying a
      pre-existing `fileScopeLeaseRelease` receipt whose scopeFingerprint differs. Before the fix the
      dryRun never evaluated the fence at all, so it promised a release the mutation then refused with
      the catch-all race sentence. Both calls must now refuse with `release-receipt-fence`.
      */
      const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
      const holder = quiescentHolder({
        fileScopeLeaseRelease: {
          holderId: "FN-2", holderLineageId: "lineage-2",
          scopeFingerprint: createHash("sha256").update("some-other-scope").digest("hex"),
          releasedFollowerIds: [], checkoutIdentity: "no-checkout",
          inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
        },
      });
      const { run } = harness([subject, holder], RENAMED_IR, subject, scopes);

      const pre = await run({ dryRun: true });
      const mutation = await run();

      expect(pre).toMatchObject({ reason: "scopes-still-overlap", repaired: false, releaseRefusalClause: "release-receipt-fence" });
      expect(mutation).toMatchObject({ reason: "scopes-still-overlap", repaired: false, releaseRefusalClause: "release-receipt-fence" });
      expect(pre.message).toContain("release-receipt-fence");
      expect(mutation.message).toContain("release-receipt-fence");
      expect(mutation.reason).not.toBe("overlap-blocker-changed");
    });
  });

  it("does not reroute a released follower back behind its valid durable receipt holder", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-old", status: "queued" });
    const releasedHolder = card("FN-2", "building", {
      paused: true, lineageId: "lineage-2", priority: "urgent",
      fileScopeLeaseRelease: {
        holderId: "FN-2", holderLineageId: "lineage-2",
        scopeFingerprint: createHash("sha256").update("src/shared.ts").digest("hex"),
        releasedFollowerIds: ["FN-1"], checkoutIdentity: "no-checkout",
        inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
      },
    });
    const { run, updates } = harness([subject, card("FN-old", "shipped"), releasedHolder], RENAMED_IR, subject);

    await expect(run()).resolves.toMatchObject({ repaired: true, reason: "repaired" });
    expect(updates.at(-1)).toMatchObject({ overlapBlockedBy: null, status: null });
  });

  it("accepts a card sitting in a RENAMED hold lane", async () => {
    // Pre-fix: `backlog` !== "todo" → "not a repairable todo state", and the repair stopped here.
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const { run } = harness([subject, card("FN-2", "shipped")], RENAMED_IR, subject);

    const result = await run();

    expect(result.reason).not.toBe("not-repairable-state");
  });

  it("refuses WITHOUT naming a phantom lane when the workflow declares no hold lane", async () => {
    // A resolved workflow with no hold lane is an ANSWER. Substituting "todo" would name a column
    // this board does not have — the phantom-lane defect caught on #2775.
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const { run } = harness([subject, card("FN-2", "shipped")], NO_HOLD_IR, subject);

    const result = await run();

    expect(result.reason).toBe("not-repairable-state");
    expect(result.message).toContain("no hold lane");
    expect(result.message).not.toContain("not a repairable todo");
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  All three cases below named a `signoff` (review-role) blocker. A review-trait lane answers `none` at
  this seam now, so a review blocker would make each of them pass with neither the checkout question nor
  the scope normalizer ever reached. Each case names a lane that still claims, so its real subject - the
  refusal, the retained checkout, the unprefixed-path match - keeps discriminating. The review-lane
  release for the same shapes is pinned in `review-lane-file-scope-lease-release.test.ts`.
  */
  it("refuses repair while a failed WIP blocker still owns a worktree", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const { run } = harness(
      [subject, card("FN-2", "building", { status: "failed", worktree: "/wt/fn-2" })],
      RENAMED_IR,
      subject,
    );

    const result = await run();

    expect(result.reason).toBe("scopes-still-overlap");
    // FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): the withheld release names its clause.
    expect(result.releaseRefusalClause).toBe("not-paused");
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  The checkout-retention question now lives only in the hold lane. A card parked in `backlog` that still
  owns a workspace checkout is a dormant holder, which is the one branch that asks `taskHoldsUnmergedCheckout`
  - so this case states the question where it is actually asked instead of at a lane that releases.
  */
  it("retains a workspace dormant blocker while any repository checkout exists", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const { run } = harness(
      [
        subject,
        card("FN-2", "backlog", {
          status: "failed",
          // The harness cards default to the epoch, so a senior dormant holder must predate it.
          createdAt: "1969-07-20T20:17:00.000Z",
          workspaceWorktrees: { "repo-a": { worktreePath: "/wt/fn-2/repo-a" } },
        }),
      ],
      RENAMED_IR,
      subject,
    );

    await expect(run()).resolves.toMatchObject({ reason: "scopes-still-overlap", releaseRefusalClause: "not-paused" });
  });

  it("matches a workspace blocker's unprefixed scope against the candidate's qualified repository path", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const { run } = harness(
      [
        subject,
        card("FN-2", "building", {
          status: "failed",
          workspaceWorktrees: { "repo-a": { worktreePath: "/wt/fn-2/repo-a" } },
        }),
      ],
      RENAMED_IR,
      subject,
      { "FN-1": ["repo-a/src/shared.ts"], "FN-2": ["src/shared.ts"] },
    );

    await expect(run()).resolves.toMatchObject({ reason: "scopes-still-overlap", releaseRefusalClause: "not-paused" });
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  Both release cases below previously proved "the checkout is gone, therefore the lease is gone" from a
  review lane. RUFU-832 releases that lane before the checkout question, so each case now states its
  release at the lane that still asks it: a hold-lane card whose checkouts were removed.
  */
  it("clears a workspace dormant blocker after its repository checkouts are removed", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const { run } = harness(
      [subject, card("FN-2", "backlog", { status: "failed", workspaceWorktrees: {} })],
      RENAMED_IR,
      subject,
    );

    await expect(run()).resolves.toMatchObject({ repaired: true, reason: "repaired" });
  });

  it("repairs a terminal blocker and a hold blocker whose worktree is gone", async () => {
    for (const blocker of [
      card("FN-2", "shipped", { worktree: "/wt/fn-2" }),
      // RUFU-832: a hold-lane card with no checkout is the branch that answers the checkout question.
      card("FN-2", "backlog", { status: "failed" }),
    ]) {
      const subject = card("FN-1", "backlog", { overlapBlockedBy: blocker.id });
      const { run } = harness([subject, blocker], RENAMED_IR, subject);

      const result = await run();

      expect(result.repaired).toBe(true);
      expect(result.reason).not.toBe("scopes-still-overlap");
    }
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  The repair boundary's own half of the release. A card that finished its work and sits in the board's
  review lane used to be an un-releasable blocker for every queued card naming it: the repair refused
  with `scopes-still-overlap`, the scheduler suspended its run, and the gridlock detector found no
  edge, so three owners each waited on the other. The repair now releases the follower in the same pass,
  writes no lease-release metadata for the blocker, and moves no card - the review-lane checkout is the
  merge's source and stays exactly where it is.
  */
  it("releases a follower whose review blocker keeps its checkout and branch (RUFU-832)", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2" });
    const blocker = card("FN-2", "signoff", {
      status: "failed",
      worktree: "/wt/fn-2",
      branch: "fusion/fn-2",
      autoMerge: false,
      userPaused: true,
    });
    const cards = [subject, blocker];
    const { run } = harness(cards, RENAMED_IR, subject);

    const result = await run();

    expect(result).toMatchObject({ repaired: true, reason: "repaired" });
    expect(subject.overlapBlockedBy).toBeNull();
    expect(blocker.fileScopeLeaseRelease).toBeUndefined();
    // Scheduling decision only: the delivery source is untouched.
    expect(blocker).toMatchObject({ column: "signoff", worktree: "/wt/fn-2", branch: "fusion/fn-2" });
  });

  it.each([
    ["a secondary WIP lane without a worktree", card("FN-2", "building-secondary"), "scopes-still-overlap"],
    /*
    RUFU-832: this pair states what the board's SECONDARY lanes answer. The secondary WIP lane claims
    (its arm needs no checkout because WIP never asks), and the secondary review lane releases because
    the lane vocabulary resolved it as review-role. Both answers come from the selected workflow's own
    columns, which is what `lanes` is for.
    */
    ["a secondary review lane with a worktree", card("FN-2", "signoff-secondary", { worktree: "/wt/fn-2", priority: "low" }), "repaired"],
    ["a secondary terminal lane", card("FN-2", "shipped-secondary", { worktree: "/wt/fn-2", priority: "urgent" }), "repaired"],
  ])("uses every selected-workflow role lane for overlap repair: %s", async (_description, blocker, expectedReason) => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: blocker.id });
    const { run } = harness([subject, blocker], MULTI_LEASE_IR, subject);

    const result = await run();

    expect(result.reason).toBe(expectedReason);
  });

  it("reroutes a stale blocker to a secondary WIP holder", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const { run, updates } = harness(
      [
        subject,
        card("FN-2", "shipped-primary"),
        card("FN-3", "building-secondary"),
      ],
      MULTI_LEASE_IR,
      subject,
    );

    await run();

    expect(updates[updates.length - 1]).toMatchObject({ overlapBlockedBy: "FN-3" });
  });

  it("clears a blocker whose scope shares only a canonical package barrel (RUFU-226)", async () => {
    /*
    FNXC:OverlapScheduling 2026-09-11-22:56:
    A live WIP blocker whose ONLY shared scope entry with the subject is the core barrel must not
    hold the repair at `scopes-still-overlap` — barrel lines are append-only shared traffic, and a
    repair that refused here would contradict the scheduler, which never stamps this pair.
    */
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const { run, updates } = harness(
      [subject, card("FN-2", "building")],
      RENAMED_IR,
      subject,
      {
        "FN-1": ["packages/core/src/index.ts", "packages/core/src/chat.ts"],
        "FN-2": ["packages/core/src/index.ts", "packages/core/src/store.ts"],
      },
    );

    const result = await run();

    expect(result.reason).not.toBe("scopes-still-overlap");
    expect(updates[updates.length - 1]).toMatchObject({ overlapBlockedBy: null });
  });

  it("keeps a blocker when the same barrel-scoped pair also shares a real file (RUFU-226 guard)", async () => {
    // Same shapes as the clear case, but both scopes also name packages/core/src/store.ts — the
    // exemption is per matched pair, so the genuine collision must retain the marker.
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", status: "queued" });
    const { run, updates } = harness(
      [subject, card("FN-2", "building")],
      RENAMED_IR,
      subject,
      {
        "FN-1": ["packages/core/src/index.ts", "packages/core/src/store.ts"],
        "FN-2": ["packages/core/src/index.ts", "packages/core/src/store.ts"],
      },
    );

    const result = await run();

    expect(result.reason).toBe("scopes-still-overlap");
    // FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): the genuine collision still refuses, now
    // naming its clause like every other withheld release.
    expect(result.releaseRefusalClause).toBe("not-paused");
    expect(result.currentOverlapBlockedBy).toBe("FN-2");
    expect(updates).toHaveLength(0);
  });

  it("counts a dependency in a RENAMED complete lane as resolved", async () => {
    // Pre-fix: `shipped` is neither "done" nor "archived", so the repair re-blocked on a finished
    // dependency immediately after clearing the overlap blocker.
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", dependencies: ["FN-3"], status: "queued" });
    const { run, updates } = harness(
      [subject, card("FN-2", "shipped"), card("FN-3", "shipped")],
      RENAMED_IR,
      subject,
    );

    await run();

    expect(updates[updates.length - 1]).toMatchObject({ overlapBlockedBy: null });
    expect(updates[updates.length - 1]).not.toHaveProperty("blockedBy");
  });

  it("reroutes to a paused WIP blocker because it retains its file-scope lease", async () => {
    const subject = card("FN-1", "backlog", { overlapBlockedBy: "FN-2", dependencies: ["FN-3"], status: "queued" });
    const { run, updates } = harness(
      [subject, card("FN-2", "shipped"), card("FN-3", "building", { paused: true })],
      RENAMED_IR,
      subject,
    );

    await run();

    expect(updates[updates.length - 1]).toMatchObject({ overlapBlockedBy: "FN-3" });
  });
});
