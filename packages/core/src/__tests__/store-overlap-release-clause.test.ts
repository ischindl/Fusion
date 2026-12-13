/*
FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):

THE INVARIANT: the speculative-lease-release pre-check (dryRun) and the real mutation answer ONE predicate,
and every withheld release names the single clause that stopped it — never the catch-all "changed while its
speculative claim was being released" sentence, which fired deterministically on a quiescent row because
the locked-row retention check ran without the emptiness proof.

This file pins the pure evaluator's clause vocabulary and its deterministic precedence. The pair-agreement
invariant on a quiescent row (dryRun and the mutation never disagree) is pinned by driving the REAL
`repairOverlapBlocker` in `store-overlap-repair-lanes-resolved.test.ts`; this file stays git-free and
store-free by construction — the evaluator has no git, no store reads, and no column literals.
*/
import { describe, expect, it } from "vitest";
import type { Task } from "../types.js";
import {
  evaluateSpeculativeLeaseRelease,
  retainedCheckoutKeys,
  type SpeculativeLeaseReleaseBasis,
  type SpeculativeLeaseReleaseEvaluationInput,
  type SpeculativeLeaseReleaseRefusalClause,
} from "../tasks/file-scope-lease.js";

function holderRow(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-holder",
    column: "todo",
    paused: true,
    lineageId: "lineage-1",
    ...overrides,
  } as unknown as Task;
}

const SCOPE_FINGERPRINT = "fp-scope";

function basis(overrides: Partial<SpeculativeLeaseReleaseBasis> = {}): SpeculativeLeaseReleaseBasis {
  return {
    holderLineageId: "lineage-1",
    scopeFingerprint: SCOPE_FINGERPRINT,
    checkoutIdentity: "no-checkout",
    ...overrides,
  };
}

function input(overrides: Partial<SpeculativeLeaseReleaseEvaluationInput> = {}): SpeculativeLeaseReleaseEvaluationInput {
  return {
    holder: holderRow(),
    inspectedLineageId: "lineage-1",
    inspectedCheckoutIdentity: "no-checkout",
    releaseBasis: basis(),
    ...overrides,
  };
}

function emptyProof(keys: string[]): ReadonlyMap<string, "empty"> {
  return new Map(keys.map((key) => [key, "empty" as const]));
}

describe("evaluateSpeculativeLeaseRelease — one clause per withheld state", () => {
  it("releasable for a paused holder with no retained checkout and no prior receipt", () => {
    expect(evaluateSpeculativeLeaseRelease(input())).toEqual({ releasable: true });
  });

  it("names lineage-changed when the locked row's lineage moved", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ lineageId: "lineage-2" }),
      inspectedLineageId: "lineage-1",
    }));
    expect(result).toEqual({ releasable: false, clause: "lineage-changed" });
  });

  it("treats undefined-vs-present lineage as a lineage change, never a silent pass", () => {
    // The inspected holder carried NO lineage; the locked row gained one.
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ lineageId: "lineage-2" }),
      inspectedLineageId: undefined,
    }));
    expect(result).toEqual({ releasable: false, clause: "lineage-changed" });
  });

  it("names not-paused when the holder resumed", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ paused: false, userPaused: false }),
    }));
    expect(result).toEqual({ releasable: false, clause: "not-paused" });
  });

  it("accepts userPaused alone as a paused state", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ paused: false, userPaused: true }),
    }));
    expect(result).toEqual({ releasable: true });
  });

  it("names agent-checked-out while an agent holds the checkout", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ checkedOutBy: "agent-x" }),
    }));
    expect(result).toEqual({ releasable: false, clause: "agent-checked-out" });
  });

  it("names live-session while a session file is recorded", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ sessionFile: "/sessions/fn-holder.jsonl" }),
    }));
    expect(result).toEqual({ releasable: false, clause: "live-session" });
  });

  it("names checkout-retention-changed when a no-checkout inspection meets a retained locked row", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ worktree: "/wt/fn-holder" }),
      inspectedCheckoutIdentity: "no-checkout",
    }));
    expect(result).toEqual({ releasable: false, clause: "checkout-retention-changed" });
  });

  it("names checkout-retention-changed when a clean-checkout inspection meets a row that shed its checkout", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow(),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: emptyProof([""]),
    }));
    expect(result).toEqual({ releasable: false, clause: "checkout-retention-changed" });
  });

  it("names checkout-retention-changed when the locked row gained an un-inspected repository", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        worktree: "/wt/fn-holder",
        workspaceWorktrees: { "repo-a": { worktreePath: "/wt/fn-holder/repo-a", branch: "fusion/fn-holder" } },
      }),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: emptyProof([""]),
    }));
    expect(result).toEqual({ releasable: false, clause: "checkout-retention-changed" });
  });

  it("names checkout-not-proven-empty when the proof map does not prove every key empty", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        workspaceWorktrees: {
          "repo-a": { worktreePath: "/wt/fn-holder/repo-a", branch: "fusion/fn-holder" },
          "repo-b": { worktreePath: "/wt/fn-holder/repo-b", branch: "fusion/fn-holder" },
        },
      }),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: new Map([["repo-a", "empty" as const], ["repo-b", "occupied" as const]]),
    }));
    expect(result).toEqual({ releasable: false, clause: "checkout-not-proven-empty" });
  });

  it("treats an unknown verdict and a missing key as never empty", () => {
    const unknown = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ worktree: "/wt/fn-holder" }),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: new Map([["", "unknown" as const]]),
    }));
    expect(unknown).toEqual({ releasable: false, clause: "checkout-not-proven-empty" });

    const missing = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ worktree: "/wt/fn-holder" }),
      inspectedCheckoutIdentity: "clean-checkout",
      // No proof map at all: fail-closed drift, not empty.
      checkoutEmptiness: undefined,
    }));
    expect(missing).toEqual({ releasable: false, clause: "checkout-retention-changed" });
  });

  it("names checkout-not-proven-empty when the inspection itself failed (not-proven-empty identity)", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ worktree: "/wt/fn-holder" }),
      inspectedCheckoutIdentity: "not-proven-empty",
    }));
    expect(result).toEqual({ releasable: false, clause: "checkout-not-proven-empty" });
  });

  it("names checkout-retention-changed when a failed inspection meets a row that lost every checkout", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow(),
      inspectedCheckoutIdentity: "not-proven-empty",
    }));
    expect(result).toEqual({ releasable: false, clause: "checkout-retention-changed" });
  });

  it("releases a proven-clean singular and workspace checkout when every key is empty", () => {
    expect(evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({ worktree: "/wt/fn-holder" }),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: emptyProof([""]),
      releaseBasis: basis({ checkoutIdentity: "clean-checkout" }),
    }))).toEqual({ releasable: true });

    expect(evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        workspaceWorktrees: {
          "repo-a": { worktreePath: "/wt/fn-holder/repo-a", branch: "fusion/fn-holder" },
        },
      }),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: emptyProof(["repo-a"]),
      releaseBasis: basis({ checkoutIdentity: "clean-checkout" }),
    }))).toEqual({ releasable: true });
  });

  it("names release-receipt-fence when a prior receipt names a different scope", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        fileScopeLeaseRelease: {
          holderId: "FN-holder", holderLineageId: "lineage-1", scopeFingerprint: "OTHER",
          releasedFollowerIds: [], checkoutIdentity: "no-checkout",
          inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
        },
      }),
    }));
    expect(result).toEqual({ releasable: false, clause: "release-receipt-fence" });
  });

  it("names release-receipt-fence when the basis lineage is undefined but the receipt carries one", () => {
    // The intake's undefined-vs-present mismatch semantics: a holder without lineage can never merge
    // into a receipt that recorded one — the fence names it instead of passing silently.
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        lineageId: undefined,
        fileScopeLeaseRelease: {
          holderId: "FN-holder", holderLineageId: "lineage-1", scopeFingerprint: SCOPE_FINGERPRINT,
          releasedFollowerIds: [], checkoutIdentity: "no-checkout",
          inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
        },
      }),
      inspectedLineageId: undefined,
      releaseBasis: basis({ holderLineageId: undefined }),
    }));
    expect(result).toEqual({ releasable: false, clause: "release-receipt-fence" });
  });

  it("names release-receipt-fence on an epoch or identity mismatch", () => {
    const epochMismatch = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        checkoutLeaseEpoch: 3,
        fileScopeLeaseRelease: {
          holderId: "FN-holder", holderLineageId: "lineage-1", scopeFingerprint: SCOPE_FINGERPRINT,
          releasedFollowerIds: [], checkoutIdentity: "no-checkout", checkoutEpoch: 2,
          inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
        },
      }),
      releaseBasis: basis({ checkoutEpoch: 3 }),
    }));
    expect(epochMismatch).toEqual({ releasable: false, clause: "release-receipt-fence" });

    const identityMismatch = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        worktree: "/wt/fn-holder",
        fileScopeLeaseRelease: {
          holderId: "FN-holder", holderLineageId: "lineage-1", scopeFingerprint: SCOPE_FINGERPRINT,
          releasedFollowerIds: [], checkoutIdentity: "no-checkout",
          inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
        },
      }),
      inspectedCheckoutIdentity: "clean-checkout",
      checkoutEmptiness: emptyProof([""]),
      releaseBasis: basis({ checkoutIdentity: "clean-checkout" }),
    }));
    expect(identityMismatch).toEqual({ releasable: false, clause: "release-receipt-fence" });
  });

  it("merges a matching prior receipt instead of fencing it", () => {
    const result = evaluateSpeculativeLeaseRelease(input({
      holder: holderRow({
        fileScopeLeaseRelease: {
          holderId: "FN-holder", holderLineageId: "lineage-1", scopeFingerprint: SCOPE_FINGERPRINT,
          releasedFollowerIds: ["FN-old"], checkoutIdentity: "no-checkout",
          inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
        },
      }),
    }));
    expect(result).toEqual({ releasable: true });
  });
});

describe("evaluateSpeculativeLeaseRelease — deterministic clause precedence", () => {
  /*
  FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
  When several clauses fail at once the evaluator reports the FIRST failing clause in the mutation's own
  guard order, so the same broken row always names the same clause across dryRun and the mutation.
  */
  it.each([
    [
      "lineage moved, holder resumed, agent checked out",
      input({
        holder: holderRow({ lineageId: "lineage-2", paused: false, checkedOutBy: "agent-x", sessionFile: "/s.jsonl" }),
        inspectedLineageId: "lineage-1",
      }),
      "lineage-changed" satisfies SpeculativeLeaseReleaseRefusalClause,
    ],
    [
      "resumed with a dirty checkout",
      input({
        holder: holderRow({ paused: false, worktree: "/wt/fn-holder" }),
        inspectedCheckoutIdentity: "not-proven-empty",
      }),
      "not-paused",
    ],
    [
      "agent checkout with a shed clean checkout",
      input({
        holder: holderRow({ checkedOutBy: "agent-x" }),
        inspectedCheckoutIdentity: "clean-checkout",
        checkoutEmptiness: emptyProof([""]),
      }),
      "agent-checked-out",
    ],
    [
      "live session behind a gained repository",
      input({
        holder: holderRow({
          sessionFile: "/s.jsonl",
          workspaceWorktrees: { "repo-a": { worktreePath: "/wt/repo-a", branch: "b" } },
        }),
        inspectedCheckoutIdentity: "no-checkout",
      }),
      "live-session",
    ],
    [
      "retention drift behind a fencing receipt",
      input({
        holder: holderRow({
          worktree: "/wt/fn-holder",
          fileScopeLeaseRelease: {
            holderId: "FN-holder", holderLineageId: "OTHER", scopeFingerprint: "OTHER",
            releasedFollowerIds: [], checkoutIdentity: "no-checkout",
            inspectedAt: "2026-10-12T16:07:00.000Z", revision: 1,
          },
        }),
        inspectedCheckoutIdentity: "no-checkout",
      }),
      "checkout-retention-changed",
    ],
  ])("reports %s as %s", (_label, input_, expectedClause) => {
    expect(evaluateSpeculativeLeaseRelease(input_)).toEqual({ releasable: false, clause: expectedClause });
  });
});

describe("retainedCheckoutKeys", () => {
  it("keys the singular checkout as '' and each retained workspace entry by repo key", () => {
    expect(retainedCheckoutKeys({ worktree: "  /wt/x  " })).toEqual([""]);
    expect(retainedCheckoutKeys({ worktree: "   " })).toEqual([]);
    expect(retainedCheckoutKeys({
      workspaceWorktrees: {
        "repo-a": { worktreePath: "/wt/a", branch: "b" },
        "repo-b": { worktreePath: "  ", branch: "b" },
        "repo-c": { worktreePath: "", branch: "b" },
      },
    })).toEqual(["repo-a"]);
  });
});