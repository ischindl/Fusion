import { describe, expect, it } from "vitest";
import { fileScopeLeaseBlocksCandidate, fileScopeLeaseScopeFingerprint, type CheckoutEmptinessVerdict, type Task } from "@fusion/core";
import { classifyFileScopeLease, revalidateFileScopeLeaseReleases, shouldHoldActiveFileScopeLease } from "../scheduler.js";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-001",
    title: "task",
    description: "",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as Task;
}

describe("classifyFileScopeLease", () => {
  it.each(["in-review", "in-progress", "todo", "signoff"])("releases landed implementation scope in %s despite retained checkouts and failed verification", (column) => {
    for (const checkout of [
      { worktree: "/wt/retained" },
      { workspaceWorktrees: { repo: { worktreePath: "/wt/repo" } } as Task["workspaceWorktrees"] },
    ]) {
      const holder = makeTask({
        column, ...checkout, mergeDetails: { mergeConfirmed: true }, status: "failed",
        workflowStepResults: [{ workflowStepId: "post-merge-verification", phase: "post-merge", status: "failed", verdict: "REVISE" }],
      });
      expect(classifyFileScopeLease(holder, [], column === "signoff" ? { isReviewColumn: true } : undefined))
        .toEqual({ kind: "none", waivedForTaskIds: [] });
    }
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832): this case used to pin the OPPOSITE answer — that a
  review card keeps its lease while it owns a worktree, failed or paused. A review-trait lane now holds
  no lease at all: it writes nothing, remediation runs in the WIP lane, and the merge door re-proves
  declared scope at squash time. Paused and user-paused are asserted here because pausing one review
  card must not be what freezes every overlapping card (the measured RUFU-281/RUFU-369 shape).
  */
  it("releases failed, paused, and user-paused review cards whatever checkout they retain", () => {
    expect(classifyFileScopeLease(makeTask({ column: "in-review", worktree: "/wt/a", status: "failed" }), [])).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(makeTask({ column: "in-review", worktree: "/wt/a", paused: true }), [])).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(makeTask({ column: "in-review", worktree: "/wt/a", userPaused: true }), [])).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(makeTask({ column: "in-review", worktree: "/wt/a", status: "merging" }), [])).toMatchObject({ kind: "none" });
  });

  it("releases a review lease after its worktree is gone", () => {
    expect(classifyFileScopeLease(makeTask({ column: "in-review" }), [])).toMatchObject({ kind: "none" });
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  The review half of this pair used to be the workspace-checkout proof (a workspace card has no singular
  `task.worktree`, so the review branch had to recognize `workspaceWorktrees`). The review lane releases
  now, so the checkout-form proof lives on the dormant arm, which still has to recognize BOTH forms
  before it may release. The terminal, soft-deleted, and emptied-workspace guards stay pinned here
  because they answer before the lane question is ever asked.
  */
  it("keeps a workspace dormant lease until every repository checkout is gone while review releases", () => {
    const workspaceWorktrees = { "repo-a": { worktreePath: "/wt/fn-1/repo-a" } } as Task["workspaceWorktrees"];
    const review = makeTask({ column: "signoff", workspaceWorktrees });
    const hold = makeTask({ column: "backlog", workspaceWorktrees });

    expect(classifyFileScopeLease(review, [], {
      isWipColumn: false,
      isReviewColumn: true,
      isTerminalColumn: false,
    })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(hold, [], {
      isWipColumn: false,
      isReviewColumn: false,
      isTerminalColumn: false,
    })).toMatchObject({ kind: "dormant" });
    expect(classifyFileScopeLease(makeTask({ column: "done", workspaceWorktrees }), [], {
      isTerminalColumn: true,
    })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(makeTask({ column: "signoff", deletedAt: "2026-01-02T00:00:00.000Z", workspaceWorktrees }), [], {
      isReviewColumn: true,
    })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(makeTask({ column: "signoff", workspaceWorktrees: {} }), [], {
      isReviewColumn: true,
    })).toMatchObject({ kind: "none" });
  });

  it("keeps WIP work active despite failure and before worktree acquisition", () => {
    expect(classifyFileScopeLease(makeTask({ column: "in-progress", worktree: "/wt/a", status: "failed" }), [])).toMatchObject({ kind: "active" });
    expect(classifyFileScopeLease(makeTask({ column: "in-progress", paused: true }), [])).toMatchObject({ kind: "active" });
  });

  it("waives only the receipt's follower while a paused planning-only holder remains unchanged", () => {
    const scopeFingerprint = fileScopeLeaseScopeFingerprint(["docs/shared.md"]);
    const holder = makeTask({
      id: "FN-HOLDER", lineageId: "lineage-a", column: "in-progress", paused: true,
      fileScopeLeaseRelease: {
        holderId: "FN-HOLDER", holderLineageId: "lineage-a", scopeFingerprint,
        releasedFollowerIds: ["FN-FOLLOWER"], checkoutIdentity: "no-checkout", inspectedAt: "2026-01-01T00:00:00.000Z", revision: 1,
      },
    });
    const classification = classifyFileScopeLease(holder, [holder], { scopeFingerprint });
    expect(fileScopeLeaseBlocksCandidate(holder, makeTask({ id: "FN-FOLLOWER" }), classification)).toBe(false);
    expect(fileScopeLeaseBlocksCandidate(holder, makeTask({ id: "FN-OTHER" }), classification)).toBe(true);
    expect(classifyFileScopeLease({ ...holder, paused: false }, [holder], { scopeFingerprint }).waivedForTaskIds).toEqual([]);
  });

  it("reacquires a released holder claim when its declared scope fingerprint changes", () => {
    const holder = makeTask({
      id: "FN-HOLDER", lineageId: "lineage-a", column: "in-progress", paused: true,
      fileScopeLeaseRelease: {
        holderId: "FN-HOLDER", holderLineageId: "lineage-a", scopeFingerprint: fileScopeLeaseScopeFingerprint(["docs/old.md"]),
        releasedFollowerIds: ["FN-FOLLOWER"], checkoutIdentity: "no-checkout", inspectedAt: "2026-01-01T00:00:00.000Z", revision: 1,
      },
    });

    const classification = classifyFileScopeLease(holder, [holder], {
      scopeFingerprint: fileScopeLeaseScopeFingerprint(["docs/current.md"]),
    });

    expect(fileScopeLeaseBlocksCandidate(holder, makeTask({ id: "FN-FOLLOWER" }), classification)).toBe(true);
    expect(classification.waivedForTaskIds).toEqual([]);
  });

  it("removes a clean-checkout waiver when restart inspection finds uncommitted work", async () => {
    const holder = makeTask({
      id: "FN-HOLDER", lineageId: "lineage-a", column: "in-progress", paused: true,
      worktree: "/wt/holder", baseCommitSha: "base",
      fileScopeLeaseRelease: {
        holderId: "FN-HOLDER", holderLineageId: "lineage-a", scopeFingerprint: fileScopeLeaseScopeFingerprint(["docs/shared.md"]),
        releasedFollowerIds: ["FN-FOLLOWER"], checkoutIdentity: "clean-checkout", checkoutEpoch: 1,
        inspectedAt: "2026-01-01T00:00:00.000Z", revision: 1,
      },
    });
    const updates: unknown[] = [];
    const store = {
      // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the lease-revalidation inspection now
      // rides the store's argv seam; the dirty-status verdict is unchanged.
      runGitArgvCommand: async () => ({ exitCode: 0, timedOut: false, bufferExceeded: false, stdout: " M docs/index.md" }),
      updateTaskAtomic: async (_id: string, update: (current: Task) => Partial<Task> | null) => {
        const patch = update(holder);
        updates.push(patch);
        return patch ? { ...holder, ...patch } : undefined;
      },
    } as unknown as import("@fusion/core").TaskStore;

    const [revalidated] = await revalidateFileScopeLeaseReleases(store, [holder]);

    expect(revalidated.fileScopeLeaseRelease).toBeUndefined();
    expect(updates).toEqual([{ fileScopeLeaseRelease: undefined }]);
    expect(classifyFileScopeLease(revalidated, [revalidated]).waivedForTaskIds).toEqual([]);
  });

  /*
  FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077, Surface Enumeration):
  The engine lease-revalidation seam is the third door kind the data-boundary invariant
  must cover: a metacharacter-bearing worktree path must reach git as exactly one argv
  element, never as shell words. The fake captures every probe's args; the real-git
  absence-of-side-effect proof lives at the shared runner seam
  (packages/core/src/__tests__/merge-argv-git-data-boundary.pg.test.ts).
  */
  it("carries a metacharacter worktree path as exactly one argv element", async () => {
    const holder = makeTask({
      id: "FN-HOLDER", lineageId: "lineage-a", column: "in-progress", paused: true,
      worktree: "/wt/$(touch PWNED)", baseCommitSha: "base",
      fileScopeLeaseRelease: {
        holderId: "FN-HOLDER", holderLineageId: "lineage-a", scopeFingerprint: fileScopeLeaseScopeFingerprint(["docs/shared.md"]),
        releasedFollowerIds: ["FN-FOLLOWER"], checkoutIdentity: "clean-checkout", checkoutEpoch: 1,
        inspectedAt: "2026-01-01T00:00:00.000Z", revision: 1,
      },
    });
    const captured: string[][] = [];
    const store = {
      runGitArgvCommand: async (args: readonly string[]) => {
        captured.push([...args]);
        return { exitCode: 0, timedOut: false, bufferExceeded: false, stdout: args.includes("rev-list") ? "0" : "" };
      },
      updateTaskAtomic: async (_id: string, update: (current: Task) => Partial<Task> | null) => {
        const patch = update(holder);
        return patch ? { ...holder, ...patch } : undefined;
      },
    } as unknown as import("@fusion/core").TaskStore;

    const [revalidated] = await revalidateFileScopeLeaseReleases(store, [holder]);

    // A clean inspection keeps the waiver — the value changed no decision.
    expect(revalidated.fileScopeLeaseRelease?.revision).toBe(1);
    const statusCall = captured.find((args) => args.includes("status"));
    expect(statusCall, "the retained-checkout inspection must have run").toBeDefined();
    // The metacharacter path is EXACTLY ONE element, byte-equal, behind -C.
    expect(statusCall![0]).toBe("-C");
    expect(statusCall![1]).toBe("/wt/$(touch PWNED)");
    expect(captured.filter((args) => args.some((element) => element.includes("PWNED")))).toHaveLength(2);
  });

  it("keeps a clean-checkout waiver only after every workspace checkout is re-inspected", async () => {
    const holder = makeTask({
      id: "FN-HOLDER", lineageId: "lineage-a", column: "in-progress", paused: true, baseCommitSha: "base", checkoutLeaseEpoch: 1,
      workspaceWorktrees: { one: { worktreePath: "/wt/one" }, two: { worktreePath: "/wt/two" } } as Task["workspaceWorktrees"],
      fileScopeLeaseRelease: {
        holderId: "FN-HOLDER", holderLineageId: "lineage-a", scopeFingerprint: fileScopeLeaseScopeFingerprint(["docs/shared.md"]),
        releasedFollowerIds: ["FN-FOLLOWER"], checkoutIdentity: "clean-checkout", checkoutEpoch: 1,
        inspectedAt: "2026-01-01T00:00:00.000Z", revision: 1,
      },
    });
    let inspectionCount = 0;
    const store = {
      // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the discriminator moves from the
      // command string to the args array; the per-inspection count assertion below is preserved.
      runGitArgvCommand: async (args: readonly string[]) => {
        inspectionCount += 1;
        return {
          exitCode: 0,
          timedOut: false,
          bufferExceeded: false,
          stdout: args.includes("rev-list") ? "0" : "",
        };
      },
      updateTaskAtomic: async () => { throw new Error("clean receipt must not be invalidated"); },
    } as unknown as import("@fusion/core").TaskStore;

    const [revalidated] = await revalidateFileScopeLeaseReleases(store, [holder]);

    expect(inspectionCount).toBe(4);
    expect(classifyFileScopeLease(revalidated, [revalidated], {
      scopeFingerprint: fileScopeLeaseScopeFingerprint(["docs/shared.md"]),
    }).waivedForTaskIds).toEqual(["FN-FOLLOWER"]);
  });

  it("waives a WIP lease only for the holder's unmet scheduling dependencies", () => {
    const dependency = makeTask({ id: "FN-DEP", column: "todo" });
    const holder = makeTask({ id: "FN-HOLDER", column: "in-progress", dependencies: [dependency.id] });
    const unrelated = makeTask({ id: "FN-OTHER", column: "todo" });
    const classification = classifyFileScopeLease(holder, [holder, dependency, unrelated]);

    expect(classification).toMatchObject({ kind: "active", waivedForTaskIds: [dependency.id] });
    expect(fileScopeLeaseBlocksCandidate(holder, dependency, classification)).toBe(false);
    expect(fileScopeLeaseBlocksCandidate(holder, unrelated, classification)).toBe(true);
  });

  it.each(["singular", "workspace"])("suspends a dependency-blocked dormant %s lease until its prerequisite completes", (kind) => {
    const dependency = makeTask({ id: "FN-DEP" });
    const unrelated = makeTask({ id: "FN-OTHER", createdAt: "2026-01-02T00:00:00Z" });
    const holder = makeTask({ id: "FN-HOLDER", column: "backlog", dependencies: [dependency.id],
      ...(kind === "singular" ? { worktree: "/wt/holder" } : { workspaceWorktrees: { repo: { worktreePath: "/wt/repo" } } as Task["workspaceWorktrees"] }),
    });
    const tasks = [holder, dependency, unrelated];
    const roles = { isWipColumn: false, isReviewColumn: false, isTerminalColumn: false };
    const blocked = classifyFileScopeLease(holder, tasks, roles);
    expect(blocked).toEqual({ kind: "none", waivedForTaskIds: [] });
    expect(fileScopeLeaseBlocksCandidate(holder, dependency, blocked)).toBe(false);
    expect(fileScopeLeaseBlocksCandidate(holder, unrelated, blocked)).toBe(false);
    dependency.column = "done";
    const ready = classifyFileScopeLease(holder, tasks, roles);
    expect(ready.kind).toBe("dormant");
    expect(fileScopeLeaseBlocksCandidate(holder, unrelated, ready)).toBe(true);
  });

  it("makes preserved worktrees dormant outside WIP and review", () => {
    expect(classifyFileScopeLease(makeTask({ column: "todo", worktree: "/wt/a" }), [])).toMatchObject({ kind: "dormant" });
    expect(classifyFileScopeLease(makeTask({ column: "triage", worktree: "/wt/a" }), [])).toMatchObject({ kind: "dormant" });
    expect(classifyFileScopeLease(makeTask({ column: "todo" }), [])).toMatchObject({ kind: "none" });
  });

  it("releases terminal and soft-deleted cards before considering their lane", () => {
    expect(classifyFileScopeLease(makeTask({ column: "done", worktree: "/wt/a" }), [])).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(makeTask({ column: "in-progress", deletedAt: "2026-01-02T00:00:00.000Z" }), [])).toMatchObject({ kind: "none" });
  });

  it("uses resolved terminal and lane traits for renamed boards", () => {
    const complete = makeTask({ column: "shipped", worktree: "/wt/a" });
    const custom = makeTask({ column: "awaiting-merge", worktree: "/wt/a" });

    expect(classifyFileScopeLease(complete, [], { isTerminalColumn: true })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(custom, [], { isWipColumn: false, isReviewColumn: false, isTerminalColumn: false })).toMatchObject({ kind: "dormant" });
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
  The accepted-handoff exception existed to release a review card whose completion handoff had been
  accepted. RUFU-832 releases the whole review lane, so the exception is subsumed: the review answer is
  `none` for BOTH shadow-flag values, and the shadow can no longer change any lease answer. The option
  plumbing is kept (see the classifier's FNXC) so a later task can retire the marker reads themselves.
  */
  it("releases review for either shadow-flag value while WIP keeps its claim", () => {
    const review = makeTask({ column: "in-review", worktree: "/wt/a" });
    const wip = makeTask({ column: "in-progress", worktree: "/wt/a" });

    expect(classifyFileScopeLease(review, [], {
      mergeRequestContractShadowEnabled: true,
      handoffAccepted: true,
    })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(review, [], {
      mergeRequestContractShadowEnabled: false,
      handoffAccepted: true,
    })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(review, [], {
      mergeRequestContractShadowEnabled: true,
      handoffAccepted: false,
    })).toMatchObject({ kind: "none" });
    expect(classifyFileScopeLease(wip, [], {
      mergeRequestContractShadowEnabled: true,
      handoffAccepted: true,
    })).toMatchObject({ kind: "active" });
  });
});

/*
FNXC:OverlapScheduling 2026-09-08-22:25 (RUFU-200):
The dormant lease is the one place the checkout-emptiness proof is allowed to speak, and it is a
 downgrade-only input: it can release a lease, never create one. These cases pin both halves of that
 contract, because each half fails alone:

- A hold-lane card whose checkout is clean and zero-commits-ahead must stop holding files it
  demonstrably does not touch. Measured on the board: this phantom is what blocked RUFU-199 forever
  while its holder sat in planning with an untouched tree.
- Every weaker answer (`occupied`, `unknown`, a proof with no entry for the retained path, an empty
  proof map, or no proof argument at all) must keep the pre-RUFU-200 holder answer verbatim. Releasing
  on an unproven checkout is how a reclaim would destroy uncommitted work.

The release case is non-vacuous by construction: it asserts `kind: "none"` for a task that the
no-proof cases in the block above classify as `dormant`, so a classifier that ignored the proof would
fail it. The `occupied`/`unknown`/missing-entry cases are the paired guard against the opposite error —
a classifier that released on any proof at all.
*/
describe("classifyFileScopeLease with a checkout-emptiness proof (RUFU-200)", () => {
  const holdLane = { isWipColumn: false, isReviewColumn: false, isTerminalColumn: false };
  const singularProof = (verdict: CheckoutEmptinessVerdict) => new Map<string, CheckoutEmptinessVerdict>([["", verdict]]);
  const holder = makeTask({ id: "FN-HOLDER", column: "todo", worktree: "/wt/holder" });
  const peer = makeTask({ id: "FN-PEER", column: "todo" });

  it("releases a dormant lease once every retained checkout is proven empty", () => {
    const classification = classifyFileScopeLease(holder, [holder, peer], {
      ...holdLane,
      checkoutEmptiness: singularProof("empty"),
    });

    expect(classification).toMatchObject({ kind: "none" });
    expect(fileScopeLeaseBlocksCandidate(holder, peer, classification)).toBe(false);
  });

  it.each([["occupied"], ["unknown"]] as const)(
    "keeps the dormant lease on an %s proof — an unproven checkout is never released",
    (verdict) => {
      const classification = classifyFileScopeLease(holder, [holder, peer], {
        ...holdLane,
        checkoutEmptiness: singularProof(verdict),
      });

      expect(classification).toMatchObject({ kind: "dormant" });
      expect(fileScopeLeaseBlocksCandidate(holder, peer, classification)).toBe(true);
    },
  );

  it("keeps the dormant lease when the proof has no entry for the retained path", () => {
    expect(classifyFileScopeLease(holder, [holder, peer], {
      ...holdLane,
      checkoutEmptiness: new Map<string, CheckoutEmptinessVerdict>(),
    })).toMatchObject({ kind: "dormant" });
  });

  it("confines the downgrade to the dormant branch: review releases on its lane alone", () => {
    /*
    FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
    This case used to prove that a proven-empty review checkout stayed an ACTIVE holder, i.e. that the
    emptiness downgrade must not leak into the review branch. The downgrade is still confined to the
    dormant branch — what changed is that the review branch no longer reaches the checkout question at
    all, so it answers `none` from its lane alone, with or without a proof. The preserved half is that
    a PROVEN-EMPTY hold checkout releases while an UNPROVEN one does not (the cases above), and that a
    WIP holder is never asked about its checkout at all.
    */
    const review = makeTask({ id: "FN-REVIEW", column: "in-review", worktree: "/wt/review" });

    expect(classifyFileScopeLease(review, [review, peer], {
      isWipColumn: false,
      isReviewColumn: true,
      isTerminalColumn: false,
      checkoutEmptiness: singularProof("empty"),
    })).toMatchObject({ kind: "none" });

    expect(classifyFileScopeLease(review, [review, peer], {
      isWipColumn: false,
      isReviewColumn: true,
      isTerminalColumn: false,
      checkoutEmptiness: singularProof("occupied"),
    })).toMatchObject({ kind: "none" });
  });

  it("requires EVERY workspace repository to be empty before releasing", () => {
    const workspaceWorktrees = {
      "repo-a": { worktreePath: "/wt/fn-1/repo-a" },
      "repo-b": { worktreePath: "/wt/fn-1/repo-b" },
    } as Task["workspaceWorktrees"];
    const wsHolder = makeTask({ id: "FN-WS", column: "todo", workspaceWorktrees });

    expect(classifyFileScopeLease(wsHolder, [wsHolder, peer], {
      ...holdLane,
      checkoutEmptiness: new Map<string, CheckoutEmptinessVerdict>([
        ["repo-a", "empty"],
        ["repo-b", "occupied"],
      ]),
    })).toMatchObject({ kind: "dormant" });

    expect(classifyFileScopeLease(wsHolder, [wsHolder, peer], {
      ...holdLane,
      checkoutEmptiness: new Map<string, CheckoutEmptinessVerdict>([
        ["repo-a", "empty"],
        ["repo-b", "empty"],
      ]),
    })).toMatchObject({ kind: "none" });
  });

  it("shouldHoldActiveFileScopeLease forwards the proof instead of dropping it", () => {
    const options = { ...holdLane, checkoutEmptiness: singularProof("empty") };

    expect(shouldHoldActiveFileScopeLease(holder, [holder, peer], options)).toBe(false);
    expect(shouldHoldActiveFileScopeLease(holder, [holder, peer], holdLane)).toBe(true);
  });
});
