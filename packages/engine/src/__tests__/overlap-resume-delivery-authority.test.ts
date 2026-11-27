import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OVERLAP_DELIVERY_UNAVAILABLE_ERROR, hasConcreteOverlapDelivery, overlapDeliveryIsSettled, overlapDeliverySnapshots } from "@fusion/core";
import { analyzeOverlapResume, deliveryEvidenceFromTask, type OverlapDeliveryEvidence } from "../execution/overlap-resume-analysis.js";
import { OverlapResumeSynchronizationError, synchronizeOverlapWaitBeforeExecution } from "../executor/overlap-resume-gate.js";

/*
FNXC:OverlapWaitSynchronization 2026-11-26-23:41 (RUFU-1038 — the resume side may not own a second estimate):
Measured need: a holder whose `mergeDetails` recorded a commit-free landing (`mergedAt` + `mergeConfirmed` +
`noOpMerge` + `noOpReason`, and DELIBERATELY no `commitSha` and no `landedFiles`, per RUFU-504) was `delivered`
for admission and `delivery-evidence-unavailable` at the starting line, forever. The engine's private reading
of `mergeDetails` decided landedness a second time, and its `landedFiles === undefined` branch could never
carry a no-op claim; with no sha on the row, the gate's freshness probe (`missingDeliveries` only ever tests a
delivery that HAS a sha) never ran either, so there was nothing left for any retry or refresh to repair.

These are the two seams the invariant lives on: the derivation must agree with core's snapshot per shape, and
the gate must stop refusing the class it already released. The shape fixtures stand in for the produced cards
(RUFU-366, RUFU-293): their `mergeDetails` was written by an earlier build, so the live rows cannot be
re-measured and the writer sites are the only authority on the shape.
*/

/** RUFU-504's commit-free landing record, reproduced from `self-healing.ts`'s empty-input-approval finalize. */
const COMMIT_FREE = { mergedAt: "2026-11-19T04:00:00.000Z", mergeConfirmed: true, noOpMerge: true, noOpReason: "zero-commit-discharged:empty-input-approval", mergeTargetBranch: "main" };

/** A landed holder whose per-file capture never ran: a sha and nothing else. */
const SHA_ONLY = { mergedAt: "2026-11-19T04:00:00.000Z", mergeConfirmed: true, commitSha: "c1" };

/** The retired engine-side reading, reproduced verbatim from before RUFU-1038, for the negative control. */
function retiredDeliveryEvidence(task: { id: string; lineageId?: string; summary?: string; mergeDetails?: unknown }): OverlapDeliveryEvidence[] {
  const details = task.mergeDetails as Record<string, any> | null | undefined;
  if (!details) return [{ blockerTaskId: task.id, blockerLineageId: task.lineageId, repository: ".", evidence: "unavailable" }];
  if (details.workspaceLandedShas && Object.keys(details.workspaceLandedShas).length > 0) {
    return Object.entries<string>(details.workspaceLandedShas).sort(([a], [b]) => a.localeCompare(b)).map(([repository, landedSha]) => ({
      blockerTaskId: task.id, blockerLineageId: task.lineageId, repository, landedSha, target: details.mergeTargetBranch, summary: task.summary, evidence: "workspace-landing",
    }));
  }
  if (details.landedFilesCaptureFallback === "attribution-failed" || details.landedFiles === undefined) {
    return [{ blockerTaskId: task.id, blockerLineageId: task.lineageId, repository: ".", landedSha: details.commitSha, target: details.mergeTargetBranch, summary: task.summary, evidence: "unavailable" }];
  }
  return [{
    blockerTaskId: task.id, blockerLineageId: task.lineageId, repository: ".", landedSha: details.commitSha, target: details.mergeTargetBranch, summary: task.summary,
    paths: details.landedFiles.map((path: string) => ({ repository: ".", path, status: "modified" as const })),
    noOp: details.noOpVerifiedShortCircuit === true || details.noOpMerge === true,
    evidence: "merge-details",
  }];
}
const retiredSaysUnknown = (delivery: OverlapDeliveryEvidence): boolean =>
  delivery.evidence === "unavailable" || (!delivery.noOp && delivery.paths === undefined);

const taskRow = (id: string, mergeDetails: unknown) => ({ id, lineageId: `lineage-${id}`, summary: `holder ${id}`, mergeDetails });

describe("overlap delivery settlement authority (RUFU-1038)", () => {
  it("settles every holder shape the admission face already calls delivered", () => {
    // Per-shape ground truth. `admitted` is what `overlapPredecessorRelease` answers `delivered` on;
    // `retiredRefused` records what the engine's own reading answered BEFORE this card, which is the drift
    // being removed — the three rows marked below are the live defect, not a historical curiosity.
    const shapes: Array<{ mergeDetails: unknown; admitted: boolean; retiredRefused: boolean }> = [
      { mergeDetails: COMMIT_FREE, admitted: true, retiredRefused: true },                             // RUFU-366 class
      { mergeDetails: SHA_ONLY, admitted: true, retiredRefused: true },                                // capture never ran
      { mergeDetails: { workspaceLandedFiles: { "repo-b": ["src/a.ts"] } }, admitted: true, retiredRefused: true }, // second divergence
      { mergeDetails: { landedFiles: [], noOpMerge: true }, admitted: true, retiredRefused: false },
      { mergeDetails: { landedFiles: [], noOpVerifiedShortCircuit: true }, admitted: true, retiredRefused: false },
      { mergeDetails: { workspaceLandedShas: { "repo-a": "s1" } }, admitted: true, retiredRefused: true },                             // sha, but no file list
      { mergeDetails: { commitSha: "c1", landedFiles: ["src/a.ts"], landedFilesCaptureFallback: "attribution-failed" }, admitted: true, retiredRefused: true },
      { mergeDetails: null, admitted: false, retiredRefused: true },                                   // fail-closed arm, correct before and after
    ];
    for (const { mergeDetails, admitted, retiredRefused } of shapes) {
      const holder = taskRow("FN-A", mergeDetails);
      expect(overlapDeliverySnapshots(holder).some(hasConcreteOverlapDelivery)).toBe(admitted);
      expect(retiredDeliveryEvidence(holder).some(retiredSaysUnknown)).toBe(retiredRefused);
      // The new answer: settlement follows admission exactly, for every shape, in both directions.
      expect(deliveryEvidenceFromTask(holder).every(overlapDeliveryIsSettled)).toBe(admitted);
    }
  });

  it("names the retired predicate's blind spot on the live shape, so it cannot come back", () => {
    const retired = retiredDeliveryEvidence(taskRow("RUFU-366", COMMIT_FREE));
    expect(retired).toEqual([expect.objectContaining({ evidence: "unavailable", repository: "." })]);
    expect(retiredSaysUnknown(retired[0])).toBe(true);
    // ...and the same row under the shared authority: settled, with no `unavailable` label to loop on.
    const current = deliveryEvidenceFromTask(taskRow("RUFU-366", COMMIT_FREE));
    expect(current).toEqual([expect.objectContaining({ evidence: "merge-details", noOp: true })]);
    expect(analyzeOverlapResume({ task: { prompt: "", modifiedFiles: [], declaredSymbols: [] } as any, deliveries: current }).decision).not.toBe("freshness-pending");
  });

  it("keeps refusing a holder that proved nothing, fail-closed, with the synthetic unknown row", () => {
    const evidence = deliveryEvidenceFromTask(taskRow("FN-A", null));
    expect(evidence).toEqual([{ blockerTaskId: "FN-A", blockerLineageId: "lineage-FN-A", repository: ".", evidence: "unavailable" }]);
    expect(overlapDeliveryIsSettled(evidence[0])).toBe(false);
    expect(analyzeOverlapResume({ task: { prompt: "", modifiedFiles: [], declaredSymbols: [] } as any, deliveries: evidence }).decision).toBe("freshness-pending");
  });
});

/* ---------------- gate seam: the refusal the card actually saw ---------------- */

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function checkoutFixture() {
  const root = await mkdtemp(join(tmpdir(), "fusion-overlap-authority-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "fusion@example.test");
  git(root, "config", "user.name", "Fusion Test");
  await writeFile(join(root, "shared.ts"), "export const shared = 0;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "C0");
  const delivery = join(root, "delivered.ts");
  await writeFile(delivery, "export const delivered = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "holder delivery");
  const landedSha = git(root, "rev-parse", "HEAD");
  // The waiter's execution branch starts at the delivered commit, so the sha IS an ancestor of its HEAD.
  git(root, "branch", "waiting");
  // A second commit that exists only on a side branch: an ancestor probe against HEAD must fail on it.
  git(root, "checkout", "-q", "-b", "unlanded", landedSha);
  await writeFile(join(root, "unlanded.ts"), "export const unlanded = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "never landed");
  const unlandedSha = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "main");
  const execution = `${root}-execution`;
  roots.push(execution);
  git(root, "worktree", "add", "-q", execution, "waiting");
  return { root, execution, landedSha, unlandedSha };
}

const waiter = { id: "FN-B", prompt: "## Mission\nExtend the shared helper.\n\n## File Scope\n- `src/shared.ts`\n", modifiedFiles: [], declaredSymbols: [], lineageId: "lineage-b" } as any;

/** A legacy episode: no delivery snapshot in its observation, so the gate reads the holder row itself. */
function legacyStore(holder: unknown, episodeCount = 1) {
  let revision = 1;
  const episodes = Array.from({ length: episodeCount }, (_, index) => ({
    taskId: "FN-B", episodeId: episodeCount === 1 ? "legacy-episode" : `legacy-episode-${index}`, blockerTaskId: "FN-A",
    phase: "observed", revision, attempt: 0,
  })) as any[];
  const indexOf = (episodeId?: string) => Math.max(0, episodes.findIndex((episode) => episode.episodeId === episodeId));
  const store = {
    listTaskOverlapWaits: vi.fn(async (_id: string, options?: { pendingOnly?: boolean }) =>
      options?.pendingOnly ? episodes.filter((episode) => episode.phase !== "delivered" && episode.phase !== "cancelled") : episodes),
    getTask: vi.fn(async (id: string) => (id === "FN-B" ? waiter : { id: "FN-A", summary: "holder", mergeDetails: holder })),
    claimTaskOverlapWait: vi.fn(async (claim: any) => {
      const at = indexOf(claim.episodeId);
      episodes[at] = { ...episodes[at], phase: "analyzing", owner: claim.owner, revision: ++revision, attempt: 1 };
      return episodes[at];
    }),
    completeTaskOverlapWait: vi.fn(async (input: any) => {
      const at = indexOf(input.episodeId);
      episodes[at] = { ...episodes[at], phase: input.phase, receipt: input.receipt, revision: ++revision };
      return episodes[at];
    }),
  } as any;
  return { store, episodes };
}

describe("overlap resume gate settles the holder class it already released", () => {
  afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

  it("resumes a commit-free holder instead of re-throwing the unavailable sentence forever", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore(COMMIT_FREE);
    // Before RUFU-1038 this rejected with `delivery-unavailable` / OVERLAP_DELIVERY_UNAVAILABLE_ERROR, on the
    // warm-reuse and the cold-acquisition path alike, because nothing on the row could ever satisfy the
    // freshness probe the analysis was pointing at.
    const result = await synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", deferPersistence: true });
    expect(result.analysis?.decision).toBe("resume");
    expect(result.analysis?.reason).not.toBe("delivery-evidence-unavailable");
    // `deferPersistence` keeps the analysis and every refusal byte-identical while leaving the writes to the
    // enforcement point outside the task lock, so the workspace lane reaches the same verdict.
    expect(h.store.completeTaskOverlapWait).not.toHaveBeenCalled();
  });

  it("recaptures the file list for a landed sha and reports a briefing, never unavailable evidence", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore({ ...SHA_ONLY, commitSha: fx.landedSha });
    const result = await synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", deferPersistence: true });
    expect(result.analysis?.deliveries[0]).toMatchObject({ landedSha: fx.landedSha, evidence: "git-recapture", paths: [expect.objectContaining({ path: "delivered.ts" })] });
    expect(result.analysis?.reason).not.toBe("delivery-evidence-unavailable");
  });

  it("attributes a workspace holder to the repository that landed files, not to \".\"", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore({ workspaceLandedFiles: { "repo-b": ["src/a.ts"] } });
    // The retired reading dropped every `workspaceLandedFiles`-only holder onto repository "." and the gate's
    // repository filter then discarded the delivery entirely, leaving an empty set to reason over.
    const result = await synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", repository: "repo-b", deferPersistence: true });
    expect(result.analysis?.deliveries.map((delivery) => delivery.repository)).toEqual(["repo-b"]);
    expect(result.analysis?.reason).not.toBe("delivery-evidence-unavailable");
  });

  it("still refuses a holder with no evidence at all, and says so through the same sentence", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore(null);
    await expect(synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", deferPersistence: true }))
      .rejects.toMatchObject({ name: "OverlapResumeSynchronizationError", reason: "delivery-unavailable", message: OVERLAP_DELIVERY_UNAVAILABLE_ERROR } satisfies Partial<OverlapResumeSynchronizationError>);
  });

  it("refuses an unattributable capture through the freshness path while its sha is not in the checkout", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore({ mergedAt: "2026-11-19T04:00:00.000Z", commitSha: fx.unlandedSha, landedFiles: ["delivered.ts"], landedFilesCaptureFallback: "attribution-failed" });
    // Settlement is not authorization: the sha is settled evidence, so the refusal that follows is the
    // freshness proof naming the commit, not an unrelievable "no evidence" verdict.
    await expect(synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", deferPersistence: true }))
      .rejects.toMatchObject({ reason: "freshness-unproven", artifacts: expect.objectContaining({ blockerTaskIds: ["FN-A"] }) });
  });

  /*
  FNXC:OverlapWaitSynchronization 2026-11-27-00:20 (RUFU-1038):
  The gate has TWO delivery routes and only the legacy one was ever broken: an episode carrying
  `observation.deliveries` (every publication since RUFU-896's publish, written from core's own snapshot) feeds
  `deliveriesFromObservation`, while a legacy episode falls back to the holder row. Pinning only the fallback
  would leave the captured route unpinned, so the same holder shape must settle through both doors.
  */
  it("settles the captured-observation route too, not just the legacy holder read", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore(COMMIT_FREE);
    h.episodes[0].observation = { observedAt: "2026-11-19T04:00:00.000Z", deliveries: overlapDeliverySnapshots(taskRow("FN-A", COMMIT_FREE)) };
    const result = await synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", deferPersistence: true });
    expect(result.analysis?.deliveries.map((delivery) => delivery.noOp)).toEqual([true]);
    expect(result.analysis?.decision).toBe("resume");
    expect(result.analysis?.reason).not.toBe("delivery-evidence-unavailable");
  });

  it("settles a holder that has several episodes, because settlement is a property of the delivery", async () => {
    const fx = await checkoutFixture();
    const h = legacyStore(COMMIT_FREE, 2);
    // Two pending episodes of one holder push the same snapshot twice; a per-delivery rule must answer the same
    // way for both, and the gate accumulates deliveries across episodes before analysing them.
    const result = await synchronizeOverlapWaitBeforeExecution({ task: waiter, store: h.store, worktreePath: fx.execution, owner: "owner-1", deferPersistence: true });
    expect(result.analysis?.deliveries).toHaveLength(2);
    expect(result.analysis?.decision).toBe("resume");
    expect(result.analysis?.reason).not.toBe("delivery-evidence-unavailable");
  });
});
