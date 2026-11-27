import { describe, expect, it } from "vitest";
import { hasConcreteOverlapDelivery, overlapDeliveryIsSettled, overlapDeliverySnapshots, overlapPredecessorRelease } from "../tasks/overlap-wait-release.js";
import type { Task, TaskOverlapWait } from "../types.js";
import { OVERLAP_DELIVERY_UNAVAILABLE_ERROR, isRecoverableOverlapWaitFailure } from "../index.js";
import * as gateBarrel from "../index.gate.js";

/*
FNXC:OverlapWaitRelease 2026-11-26-23:41 (RUFU-1038):
This file is the seam pin for the ONE settlement answer. Before it, the question "did the holder deliver?"
was spelled independently in three places — the release face (core `hasConcreteOverlapDelivery`), the store's
wait reconciliation (a strictened inline clause), and the engine's resume analysis — and the engine's version
could never see a proven no-op, so a waiter was refused forever by the same release that had already granted
it. Every case below is a holder shape, written from the mergeDetails fields that exist, because the two
produced cards (RUFU-366, RUFU-293) recorded their mergeDetails under an earlier build and cannot be
re-measured. The engine's own parity pin lives in
`packages/engine/src/__tests__/overlap-resume-delivery-authority.test.ts`.
*/

type Holder = Parameters<typeof overlapDeliverySnapshots>[0];
const holder = (mergeDetails: unknown, id = "FN-A"): Holder => ({ id, lineageId: "FNL-FN-A", summary: "holder", mergeDetails }) as Holder;

/* A full holder row for the release face, whose lane and checkout questions the snapshot calls never ask. */
function taskHolder(over: Partial<Task>): Task {
  return { id: "FN-A", column: "todo", status: null, branch: null, worktree: null, workspaceWorktrees: null, mergeDetails: null, deletedAt: null, ...over } as Task;
}
const LANES = { completeColumns: new Set<string>(["done"]), wipColumns: new Set<string>(["in-progress"]) };
const EPISODE = { observedAt: "2026-11-19T00:00:00.000Z" } as Pick<TaskOverlapWait, "observedAt" | "observation">;

/*
 * RUFU-504's commit-free landing record, reproduced from `self-healing.ts`'s empty-input-approval finalize:
 * `noOpMerge` + `noOpReason` carry the delivery claim and BOTH `commitSha` and `landedFiles` are deliberately
 * absent. This is the holder shape that produced the live incident — the only no-op shape the engine's
 * retired reading could not see, and the only one with no sha left to recapture.
 */
const COMMIT_FREE = { mergedAt: "2026-11-19T04:00:00.000Z", mergeConfirmed: true, noOpMerge: true, noOpReason: "zero-commit-discharged:empty-input-approval", mergeTargetBranch: "main" };

describe("overlap delivery settlement (one authority)", () => {
  it("settles a proven no-op holder — no marker may be required on both flags", () => {
    // RUFU-504's commit-free record: no sha, no file list, only the no-op claim. This is the live shape.
    const commitFree = holder(COMMIT_FREE);
    expect(overlapDeliverySnapshots(commitFree).map(overlapDeliveryIsSettled)).toEqual([true]);
    expect(overlapDeliverySnapshots(commitFree)[0]).toMatchObject({ noOp: true, evidence: "merge-details" });
    // `noOpMerge` beside an explicit empty capture: the merger's fast paths and self-healing's finalizes.
    const noOpMerge = holder({ landedFiles: [], noOpMerge: true });
    expect(overlapDeliverySnapshots(noOpMerge).map(overlapDeliveryIsSettled)).toEqual([true]);
    // `noOpVerifiedShortCircuit`: the merger's verified empty-result short-circuit for a non-workspace task.
    const verified = holder({ landedFiles: [], noOpVerifiedShortCircuit: true });
    expect(overlapDeliverySnapshots(verified).map(overlapDeliveryIsSettled)).toEqual([true]);
    // A non-empty landedFiles array alongside the marker is a contradiction; it still settles.
    expect(overlapDeliveryIsSettled(overlapDeliverySnapshots(holder({ landedFiles: ["src/a.ts"], noOpMerge: true }))[0]!)).toBe(true);
  });

  it("settles a landed-sha holder whose file capture was a fallback, because the sha is separately provable", () => {
    const fallback = holder({ mergedAt: "2026-11-19T04:00:00.000Z", commitSha: "c1", landedFiles: ["src/shared.ts"], landedFilesCaptureFallback: "attribution-failed" });
    const [snapshot] = overlapDeliverySnapshots(fallback)!;
    // The label survives — a capture that could not attribute itself is still reported as unavailable...
    expect(snapshot.evidence).toBe("unavailable");
    // ...and the fallback list survives, because the engine no longer erases it to `undefined`.
    expect(snapshot.paths?.map((change) => change.path)).toEqual(["src/shared.ts"]);
    expect(overlapDeliveryIsSettled(snapshot)).toBe(true);
    // A capture that never ran (no array at all) settles on its sha alone, and the resume gate must then
    // recapture it or refuse through `freshness-unproven` — pinned at the engine seam.
    expect(overlapDeliveryIsSettled(overlapDeliverySnapshots(holder({ mergedAt: "2026-11-19T04:00:00.000Z", commitSha: "c1" }))[0]!)).toBe(true);
  });

  it("refuses an unknown holder fail-closed: no sha, no capture, and no proof of a no-op", () => {
    const shapes: unknown[] = [
      undefined,                                                 // no mergeDetails at all
      {},                                                        // mergeDetails with nothing in it
      { landedFilesCaptureFallback: "attribution-failed" },      // attribution failed and nothing landed
    ];
    for (const mergeDetails of shapes) {
      expect(overlapDeliverySnapshots(holder(mergeDetails)).every((snapshot) => !overlapDeliveryIsSettled(snapshot))).toBe(true);
    }
    // `evidence: "unavailable"` beside NO landed sha is the shape RUFU-1079 owns; it must stay a refusal here.
    const [unavailable] = overlapDeliverySnapshots(holder({ landedFilesCaptureFallback: "attribution-failed" }))!;
    expect(unavailable.evidence).toBe("unavailable");
    expect(unavailable.landedSha).toBeUndefined();
    expect(overlapDeliveryIsSettled(unavailable)).toBe(false);
    // An empty delivery SET has no candidate to settle, so the release face cannot answer `delivered`.
    expect(overlapPredecessorRelease(EPISODE, taskHolder({}), LANES)).not.toBe("delivered");
  });

  it("reports the measured shape of a corrupt persisted landedFiles, whose normalizer is another card's", () => {
    // RUFU-1038 measured this instead of assuming it: `overlapDeliverySnapshots` maps `landedFiles` without an
    // `Array.isArray` guard, so a persisted row holding a non-array truthy value throws out of the snapshot
    // builder. That is pre-existing and NOT a divergence — the engine's retired private reading called
    // `details.landedFiles.map(...)` on the same shape and threw in exactly the same place, so both
    // projections refused the same way and no waiter was ever released. Pinning the throw keeps the boundary
    // of this predicate's domain honest: it settles or refuses over ARRAYS, and RUFU-1028 owns the shared
    // normalizer that will turn this into a refused shape. Do not widen this card over that.
    expect(() => overlapDeliverySnapshots(holder({ commitSha: "c1", landedFiles: "src/a.ts" }))).toThrow();
    expect(() => overlapDeliverySnapshots(holder({ landedFiles: "src/a.ts" }))).toThrow();
  });

  it("treats a workspace member that recorded its landed files as delivered even with no per-repository sha", () => {
    // RUFU-1038's second divergence: the engine read only `workspaceLandedShas`, so this holder fell through
    // to repository "." and the waiter's briefing was built against the wrong repository.
    const filesOnly = holder({ workspaceLandedFiles: { "repo-b": ["src/a.ts"] } });
    expect(overlapDeliverySnapshots(filesOnly).map((snapshot) => [snapshot.repository, overlapDeliveryIsSettled(snapshot)])).toEqual([["repo-b", true]]);
    // An empty member list is the workspace shape of a proven no-op.
    expect(overlapDeliverySnapshots(holder({ workspaceLandedFiles: { "repo-b": [] } }))[0]?.noOp).toBe(true);
    // Sha-bearing members still project as before.
    expect(overlapDeliverySnapshots(holder({ workspaceLandedShas: { "repo-a": "s1" } }))[0]?.landedSha).toBe("s1");
  });

  it("settles exactly what the admission face calls concrete, and never less", () => {
    // `delivered` is what moves a card to the front of the acquisition queue and what settles the store's
    // wait. Settlement may therefore not be stricter than `hasConcreteOverlapDelivery`, or the two projections
    // of one holder drift apart again.
    const shapes: unknown[] = [
      undefined,
      {},
      COMMIT_FREE,
      { landedFiles: [], noOpMerge: true },
      { landedFiles: [], noOpVerifiedShortCircuit: true },
      { landedFiles: ["src/a.ts"], noOpMerge: true },
      { mergedAt: "2026-11-19T04:00:00.000Z", commitSha: "c1" },
      { mergedAt: "2026-11-19T04:00:00.000Z", commitSha: "c1", landedFiles: [], landedFilesCaptureFallback: "attribution-failed" },
      { landedFilesCaptureFallback: "attribution-failed" },
      { workspaceLandedShas: { "repo-a": "s1" } },
      { workspaceLandedFiles: { "repo-b": ["src/a.ts"] } },
      { workspaceLandedFiles: { "repo-b": [] } },
    ];
    // Settlement is never stricter than the admission answer, except for the one reviewed ordering pinned in
    // the next test. The retired engine-side reading is reconstructed and compared in
    // `packages/engine/src/__tests__/overlap-resume-delivery-authority.test.ts`, where the retired PROJECTION
    // can be reproduced verbatim — applying its rule to a core snapshot here would compare two different
    // readings of the row and report a divergence that never existed.
    for (const mergeDetails of shapes) {
      for (const snapshot of overlapDeliverySnapshots(holder(mergeDetails))) {
        expect(overlapDeliveryIsSettled(snapshot)).toBe(hasConcreteOverlapDelivery(snapshot));
      }
    }
    // The commit-free shape is in that set: it is concrete, so admission released the waiter, and the resume
    // gate must now settle it too rather than refusing it forever.
    expect(overlapDeliverySnapshots(holder(COMMIT_FREE)).map(overlapDeliveryIsSettled)).toEqual([true]);
  });

  it("prefers the unknown-forever rule over concreteness, so the ordering is a reviewed decision", () => {
    // The one shape where settlement is STRICTER than `hasConcreteOverlapDelivery`: an `unavailable` capture
    // with a file list and no landed sha. No writer produces it — `captureRebaseLandedFilesForTask` records
    // `commitSha` in the same object as its `landedFilesCaptureFallback`, and its no-sha early return leaves
    // mergeDetails untouched — so it is unreachable from the merger. It is pinned because the ordering is
    // otherwise invisible, and its bias is the fail-closed one: a delivery that can never be re-proven (no
    // sha to check in a checkout, capture already given up) must not open a wait.
    const unreachable = holder({ landedFiles: ["src/a.ts"], landedFilesCaptureFallback: "attribution-failed" });
    const [snapshot] = overlapDeliverySnapshots(unreachable)!;
    expect(snapshot.evidence).toBe("unavailable");
    expect(snapshot.landedSha).toBeUndefined();
    expect(hasConcreteOverlapDelivery(snapshot)).toBe(true);
    expect(overlapDeliveryIsSettled(snapshot)).toBe(false);
  });

  it("keeps the release face answering delivered for every shape this predicate settles", () => {
    // The admission face and the settlement predicate are the same question asked by two lanes. If a shape
    // settles for the resume gate but is not `delivered` at admission, the waiter is refused at the starting
    // line by a card that never granted it — which is the RUFU-1038 defect shape, so it is asserted per class.
    for (const mergeDetails of [
      COMMIT_FREE,
      { landedFiles: [], noOpMerge: true },
      { landedFiles: [], noOpVerifiedShortCircuit: true },
      { mergedAt: "2026-11-19T04:00:00.000Z", commitSha: "c1", landedFiles: ["src/shared.ts"] },
      { workspaceLandedFiles: { "repo-b": ["src/a.ts"] } },
    ]) {
      expect(overlapPredecessorRelease(EPISODE, taskHolder({ mergeDetails }), LANES)).toBe("delivered");
    }
    // The unknown holder keeps refusing at admission too — the two faces may not disagree in either direction.
    expect(overlapPredecessorRelease(EPISODE, taskHolder({ mergeDetails: { landedFilesCaptureFallback: "attribution-failed" } }), LANES)).not.toBe("delivered");
  });

  it("exports the predicate from both public barrels", () => {
    // RUFU-1028 may reflow these barrel lines; it may not remove this predicate. The engine's resume seam
    // derives over it, and the `engine-core` vitest project resolves `@fusion/core` to the GATE bundle, so a
    // symbol missing there fails the merge gate rather than the full build.
    expect(typeof gateBarrel.overlapDeliveryIsSettled).toBe("function");
    expect(typeof gateBarrel.overlapDeliverySnapshots).toBe("function");
    expect(typeof gateBarrel.hasConcreteOverlapDelivery).toBe("function");
    expect(typeof gateBarrel.OVERLAP_DELIVERY_UNAVAILABLE_ERROR).toBe("string");
    expect(typeof gateBarrel.isRecoverableOverlapWaitFailure).toBe("function");
    expect(OVERLAP_DELIVERY_UNAVAILABLE_ERROR).toBe(gateBarrel.OVERLAP_DELIVERY_UNAVAILABLE_ERROR);
    expect(isRecoverableOverlapWaitFailure).toBe(gateBarrel.isRecoverableOverlapWaitFailure);
    expect(gateBarrel.overlapDeliveryIsSettled).toBe(overlapDeliveryIsSettled);
  });
});
