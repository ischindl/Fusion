/*
FNXC:StallParkReleaseBound 2026-11-24-19:33 (RUFU-877, AC4 / Step 6 census):
The bound only holds if the list of arms that can lift `in-review-stall-deadlock` is COMPLETE. Every other
guard in this family (RUFU-343, RUFU-380, RUFU-391) was defeated not by a wrong rule but by a lane that
wasn't on the list, so this file counts the population from the source instead of trusting a note: it
enumerates every statement in the engine that clears this pause, attributes it to its owning method, and
requires each one to be classified here as guarded, guarded-at-admission, or exempt with a reason. A new
pause-clearing lane fails this test until it is classified — which is the point.

It asserts CODE constructs only (call sites, call order, the arm literals, the closed clear-site census),
never comments or prose, per the standing rule that a test may not make a comment load-bearing.

Deliberate scope: `stall-park-release-guard.test.ts` proves the behavior of each arm; this file proves the
census and the ORDER inside each arm, because for the recoverable-unrun-gate clear the guard must precede
the write, and a guard added after the release would still pass a behavior-only test that asserted the
refusal row exists.
*/
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STALL_PARK_EPISODE_METADATA_KEY, buildManualRetryResetPatch } from "@fusion/core";
import { STALL_PARK_RELEASE_WITHHELD_ARMS } from "../notification/stall-park-release-notice.js";

const SELF_HEALING = "packages/engine/src/self-healing.ts";
const EXECUTOR_MERGE_FAILURE = "packages/engine/src/executor/route-implementation-incomplete-merge-graph-failure.ts";
const CORE_RETRY_RESET = "packages/core/src/tasks/manual-retry-reset.ts";

/** Comments are documentation, not a test subject; strip them so every scan below reads code only. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function readRepoFile(relativePath: string): string {
  // The vitest cwd is packages/engine; walk up to the repository root.
  return readFileSync(join(process.cwd(), "..", "..", relativePath), "utf8");
}

const CONTROL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function", "do", "try"]);

/** Own a line to the smallest enclosing class method / module function, ignoring control flow. */
function enclosingFunctions(lines: string[]): string[] {
  const memberMethod = /^ {2}(?:private |public |protected |static )?(?:async )?([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
  const moduleFunction = /^(?:export )?(?:async )?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
  return lines.map((line) => {
    const member = line.match(memberMethod);
    if (member && !CONTROL_KEYWORDS.has(member[1])) return member[1];
    const fn = line.match(moduleFunction);
    return fn ? fn[1] : "";
  });
}

/** Index of the enclosing function for every line, carried forward from the last declaration seen. */
function ownerAtEachLine(lines: string[]): string[] {
  const owners = enclosingFunctions(lines);
  let current = "(module)";
  return owners.map((owner) => {
    if (owner) current = owner;
    return current;
  });
}

type ClearSiteClass =
  /** The arm holds the guard itself, in the same method as its release write. */
  | "guarded"
  /** The release write is a helper the owning arm calls only after its own guard admitted. */
  | "guarded-at-admission"
  /** Deliberately unbounded: lifting this pause is not one turn of the oscillation the bound stops. */
  | "exempt";

/**
 * Every statement in the engine that clears `pausedReason` on a review-lane card, by owning method.
 * `reason` is the standing justification for an exemption and must name the evidence that makes releasing
 * safe even when the no-attempt register is saturated.
 */
const CLEAR_SITE_CENSUS: Record<string, ClearSiteClass> = {
  // Guarded arms (RUFU-877).
  routeVerdictlessGateParkBackToReview: "guarded",
  recoverMergeableReviewTasks: "guarded",
  /*
  FNXC:UnrunGateStallParkAdmission 2026-11-30-02:17 (RUFU-641, Step 5 census):
  This site joins the census because its release patch now clears the pause PAIR, not just
  `status`/`error`/`mergeRetries`. Before RUFU-641 the arm was listed as guarded while its clear could not
  touch the pause at all — the pause half of the stall park was lifted by the recoverable-unrun-gate arm
  beside it, so a repaired card came back `failed` + paused. The guard call already preceded its release
  effect (RUFU-877 placed it defensively); RUFU-641 is what makes that guard decide a real release, because
  its classifier now admits the engine's own stall park. `stall-park-release-guard.test.ts` carries the
  behavioral half.
  */
  routeUnrunGateParkBackToReview: "guarded",
  // The stale-content route's release is the shared fence; its seed branch is guarded and its
  // disproven-park branch is exempt, which `stale arm places its guard between the two fence calls` pins.
  staleContentParkReleasePatch: "guarded-at-admission",
  clearStallParkAfterNoVerdictSeed: "guarded-at-admission",
  /*
  FNXC:StallParkMergeRecovery 2026-12-09-15:00 (RUFU-403):
  The FN-9304 fence's finalize write now clears the pause PAIR for the singular engine-stall-park class it
  admits (RUFU-403 Step 1). The release is inside the arm's own CAS: `commitIfCurrent` re-derives
  `isEngineAuthoredInReviewStallPark` in the same updater, so a park lifted or replaced between read and
  write voids the write as `raced` — an operator action is never overwritten. Exempt for the same reason
  `reconcileWorkspaceLandedReview` is: the land is proven before the release, and the card has no loop
  left to run.
  */
  reconcileLandedReviewTask: "exempt",
  // Exempt lanes, each with its own reason.
  reconcileOrphanedNonConvergenceHolds: "exempt",
  reconcileTerminalBranchConflictParks: "exempt",
  reconcileReviewRevisionStallParks: "exempt",
  reconcileWorkspacePartialLands: "exempt",
  enqueueWorkspaceMergeBounded: "exempt",
  closeCommitFreeWorkspaceDelivery: "exempt",
  reconcileWorkspaceLandedReview: "exempt",
  /*
  FNXC:StallParkMergeRecovery 2026-12-09-15:00 (RUFU-403):
  The merge recovery leg for the admitted singular class: it clears the park, re-creates the worktree
  through the acquisition seam, and re-enqueues the merge. The lift is bounded by the arm's own premise,
  not by the no-attempt register: once the park is cleared, `isEngineAuthoredInReviewStallPark` is false
  and the sweep arm can never re-fire for the same episode; a re-stalled card gets a NEW park episode
  owned by the lanes that bound those. Transient liveness refusals defer with no write at all.
  */
  recoverStallParkedReviewTaskWithMissingWorktree: "exempt",
};

/** Why each exempt lane may lift the pause with a saturated register. Kept here, not in a comment, so the
 *  census and its justification move together. */
const EXEMPT_REASONS: Record<string, string> = {
  reconcileOrphanedNonConvergenceHolds: "clears an approval hold whose gate evidence no longer exists; it drives no merge and resets nothing",
  reconcileTerminalBranchConflictParks: "badge-only repair on an already-terminal card; it never re-enqueues the card",
  reconcileReviewRevisionStallParks: "RUFU-280: the card is applying authored review corrections, so the wait is work in progress, not an oscillation",
  reconcileWorkspacePartialLands: "re-enqueues a real per-repo land of proven work; the release is followed by delivery, not by a stall re-observation",
  enqueueWorkspaceMergeBounded: "same as above through the shared enqueue helper",
  closeCommitFreeWorkspaceDelivery: "delivers a zero-commit card whose delivery is proven; nothing is left to stall on",
  reconcileWorkspaceLandedReview: "the land is already proven delivered; the release closes a card that has no loop left to run",
  // RUFU-403: the proven-landed finalize write and the premise-bounded recovery leg.
  reconcileLandedReviewTask: "the land is proven by the fence's own evidence before the release, and the CAS re-derives the stall classifier in the same write so drift voids it; the card has no loop left to run",
  recoverStallParkedReviewTaskWithMissingWorktree: "the lift happens at most once per park episode: clearing the park falsifies the arm's own premise (park present + worktree missing), and the card is handed to the merge lane that owns its delivery",
};

function linesOf(relativePath: string): string[] {
  return stripComments(readRepoFile(relativePath)).split("\n");
}

function callLines(lines: string[], needle: string): number[] {
  return lines.reduce<number[]>((acc, line, index) => {
    if (line.includes(needle)) acc.push(index);
    return acc;
  }, []);
}

/** Bounded repo walk (source tree only, tests excluded) for the file-level pause-clear census. */
function sourceFiles(relativeDir: string): string[] {
  const repoRoot = join(process.cwd(), "..", "..");
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith(".ts")) out.push(full.replace(`${repoRoot}/`, ""));
    }
  };
  walk(join(repoRoot, relativeDir));
  return out;
}

/**
 * Every engine/core module outside `self-healing.ts` that can write `pausedReason: null|undefined`.
 *
 * File granularity is deliberate: the five guarded arms all live in one file (pinned method-by-method
 * above), while each module here owns one unrelated lane. The ratcheted claim is the one the reviewer
 * asked for — a lane that can lift this pause cannot join the population unclassified — and every reason
 * names the evidence that makes its release proof-bearing or a different authority's door.
 */
const OTHER_PAUSE_CLEARING_MODULES: Record<string, string> = {
  // Re-queues the card into real execution work and never resets mergeRetries: no cosmetic turn.
  "packages/engine/src/executor/route-implementation-incomplete-merge-graph-failure.ts": "live-session-owned release into real execution work",
  "packages/engine/src/executor/run-implementation.ts": "the executing session resumes its own step",
  "packages/engine/src/executor/run-graph-custom-node.ts": "the graph node that parked the step is completing it",
  "packages/engine/src/executor/await-input-node.ts": "operator input arrived for the node that asked for it",
  "packages/engine/src/executor/workflow-input-markers.ts": "same input-marker release, shared helper",
  "packages/engine/src/executor/bootstrap-misbinding-recovery.ts": "repairs a mis-bound bootstrap and hands the card to real execution",
  // RUFU-877's exempt class: the card's delivery is proven.
  "packages/engine/src/merge/zero-commit-finalization-guard.ts": "delivery is proven; the release closes a card with no loop left",
  "packages/engine/src/auto-recovery-handlers/contamination.ts": "contamination recovery re-runs execution, not a merge attempt",
  "packages/engine/src/recovery/foreign-only-contamination.ts": "same recovery family: drops foreign commits and re-queues work",
  /*
  FNXC:StallParkCensusDuplicateMove 2026-12-18-17:50 (RUFU-709):
  The marker-clear contract moved to @fusion/core, and the `pausedReason: null` writes live in the PURE
  patch builders there (buildMarkerClearedReplanTaskPatch / buildMarkerExhaustedFailedTaskPatch /
  buildDuplicateClosedTaskPatch), not in the engine closure application (duplicate-closure.ts only
  SETS `duplicate-decision-required` on its withheld arm). The census measures where the writes
  actually are, so the key follows the writes.
  */
  "packages/core/src/duplicates/duplicate-marker-clear.ts": "the canonical card went away; clears a marker and drives no merge",
  // Operator and other-owner doors, never gated by this card.
  "packages/core/src/tasks/manual-retry-reset.ts": "the operator Retry door itself (and it nulls this register)",
  "packages/core/src/task-store/reset-lifecycle.ts": "lifecycle reset requested by a human lane move",
  "packages/core/src/tasks/task-external-block.ts": "the external-block owner discharges its own park",
  /*
  FNXC:StallParkCensusClosureOps 2026-12-09-15:00:
  closure-ops.ts joined this population when RUFU-1327's closure fence discharge landed and the census
  was never updated with it — main's engine suite has been red on this file since. The writer is
  `closeTaskOutsideWorkflow`, the operator-closure door: it discharges its OWN operator-closure fence
  after a durable human decision, so it is an operator door like manual-retry-reset, not a lane the
  stall register bounds.
  */
  "packages/core/src/task-store/closure-ops.ts": "the RUFU-1327 closure door discharges its own operator-closure fence after a durable human decision — an operator door, not a stall-register lane",
};

describe("stall-park release arm census", () => {
  const selfHealingLines = linesOf(SELF_HEALING);
  const owners = ownerAtEachLine(selfHealingLines);

  it("classifies every pause-clearing statement in self-healing, so a new lane cannot join unlisted", () => {
    const seen = new Map<string, number[]>();
    selfHealingLines.forEach((line, index) => {
      if (!/pausedReason:\s*null/.test(line)) return;
      const owner = owners[index]!;
      seen.set(owner, [...(seen.get(owner) ?? []), index + 1]);
    });
    expect([...seen.keys()].sort()).toEqual(Object.keys(CLEAR_SITE_CENSUS).sort());
    for (const [owner, classOfSite] of Object.entries(CLEAR_SITE_CENSUS)) {
      expect(seen.has(owner), `${owner} must still clear the pause or be removed from the census`).toBe(true);
      if (classOfSite === "exempt") {
        expect(EXEMPT_REASONS[owner], `exempt lane ${owner} needs a stated reason`).toBeTruthy();
      }
    }
  });

  it("names exactly the five guarded arms, once each, in the methods the census owns", () => {
    const guardLines = callLines(selfHealingLines, "this.stallParkReleaseIsWithheld(");
    expect(guardLines).toHaveLength(STALL_PARK_RELEASE_WITHHELD_ARMS.length);

    const armsByOwner = new Map<string, string[]>();
    for (const index of guardLines) {
      const match = selfHealingLines[index]!.match(/stallParkReleaseIsWithheld\(\s*task,\s*"([^"]+)"\s*\)/);
      expect(match, `guard call at line ${index + 1} must pass a literal arm`).not.toBeNull();
      const owner = owners[index]!;
      armsByOwner.set(owner, [...(armsByOwner.get(owner) ?? []), match![1]]);
    }
    expect(Object.fromEntries(armsByOwner)).toEqual({
      routeStaleSingularApprovalBackToReview: ["stale-content-reseed"],
      routeVerdictlessGateParkBackToReview: ["verdictless-gate-reroute"],
      routeUnrunGateParkBackToReview: ["unrun-gate-reroute"],
      recoverMergeableReviewTasks: ["recoverable-unrun-gate-clear"],
      recoverReviewTasksWithFailedPreMergeSteps: ["no-verdict-seed"],
    });
    // The arm vocabulary and the call sites are one population, not two lists that can drift apart.
    expect(new Set([...armsByOwner.values()].flat())).toEqual(new Set(STALL_PARK_RELEASE_WITHHELD_ARMS));
  });

  it("guards each arm BEFORE its release write, not after", () => {
    const methodBody = (name: string): { guard: number; release: number } => {
      const declaration = selfHealingLines.findIndex((line) =>
        new RegExp(`^ {2}(?:private |public )?(?:async )?${name}\\s*\\(`).test(line));
      expect(declaration, `${name} must exist`).toBeGreaterThan(-1);
      let end = selfHealingLines.length;
      for (let i = declaration + 1; i < selfHealingLines.length; i += 1) {
        if (/^ {2}(?:private |public |protected |static )?(?:async )?[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(selfHealingLines[i]!)) {
          end = i;
          break;
        }
      }
      const slice = selfHealingLines.slice(declaration, end);
      const guard = slice.findIndex((line) => line.includes("stallParkReleaseIsWithheld("));
      const clear = slice.findIndex((line) => /pausedReason:\s*null/.test(line));
      const seed = slice.findIndex((line) => /reroute(UnrunPreMergeGateToReview|SingularStaleContentToReview)\(/.test(line));
      return {
        guard,
        // The release is whichever effect must not happen first: the write, or the seed that precedes it.
        release: [clear, seed].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1,
      };
    };

    for (const name of ["routeVerdictlessGateParkBackToReview", "routeUnrunGateParkBackToReview"]) {
      const { guard, release } = methodBody(name);
      expect(guard, `${name} must hold the guard`).toBeGreaterThan(-1);
      expect(guard, `${name}: the guard precedes its release effect`).toBeLessThan(release);
    }

    // The recoverable clear is the ordering the plan called out: clear-before-seed, so the guard must
    // precede the clear itself, not merely the seed that follows it.
    const recoverableGuard = selfHealingLines.findIndex((line) =>
      line.includes('stallParkReleaseIsWithheld(task, "recoverable-unrun-gate-clear")'));
    const recoverableClear = selfHealingLines.findIndex((line, index) =>
      index > recoverableGuard && /status: null, error: null, paused: false, pausedReason: null, mergeRetries: 0,\s*$/.test(line));
    expect(recoverableGuard).toBeGreaterThan(-1);
    expect(recoverableClear).toBeGreaterThan(recoverableGuard);
  });

  it("keeps RUFU-343's disproven-park branch exempt while the seed branch stays guarded", () => {
    const declaration = selfHealingLines.findIndex((line) =>
      /^ {2}private async routeStaleSingularApprovalBackToReview\(/.test(line));
    expect(declaration).toBeGreaterThan(-1);
    const slice = selfHealingLines.slice(declaration);
    const fenceCalls: number[] = [];
    slice.forEach((line, index) => {
      if (line.includes("this.staleContentParkReleasePatch(")) fenceCalls.push(index);
    });
    expect(fenceCalls).toHaveLength(2);
    const guard = slice.findIndex((line) => line.includes("stallParkReleaseIsWithheld("));
    // The disproven-park release (first fence call) sits ahead of the guard; the re-seed branch sits behind it.
    expect(guard).toBeGreaterThan(fenceCalls[0]!);
    expect(guard).toBeLessThan(fenceCalls[1]!);
  });

  it("confirms each exempt lane stays free of the guard, so an exemption cannot be lost silently", () => {
    for (const [owner, classOfSite] of Object.entries(CLEAR_SITE_CENSUS)) {
      if (classOfSite !== "exempt") continue;
      const ownsGuard = selfHealingLines.some((line, index) =>
        owners[index] === owner && line.includes("stallParkReleaseIsWithheld("));
      expect(ownsGuard, `${owner} is exempt and must not consult the guard`).toBe(false);
    }
  });

  it("classifies the executor's stall-park lifts as exempt: they hand the card to real work", () => {
    const executorLines = linesOf(EXECUTOR_MERGE_FAILURE);
    const clearSites = callLines(executorLines, "pausedReason: null");
    expect(clearSites.length).toBeGreaterThan(0);
    // Both lifts belong to the one route that re-queues the card into execution, and neither resets
    // mergeRetries — so neither can turn a release into another silent turn of the stall loop.
    expect(executorLines.filter((line) => line.includes("mergeRetries: 0"))).toHaveLength(0);
    expect(executorLines.some((line) => line.includes("stallParkReleaseIsWithheld("))).toBe(false);
  });

  it("classifies every other module that can lift a pause, so the arm list cannot go stale", () => {
    const found = new Set<string>();
    for (const dir of ["packages/engine/src", "packages/core/src"]) {
      for (const file of sourceFiles(dir)) {
        if (file === SELF_HEALING) continue;
        if (/pausedReason:\s*(null|undefined)/.test(stripComments(readRepoFile(file)))) found.add(file);
      }
    }
    expect([...found].sort()).toEqual(Object.keys(OTHER_PAUSE_CLEARING_MODULES).sort());
  });

  it("confirms the two lanes the plan names as non-clearers still never lift the pause", () => {
    // RUFU-380 dispatches reviewer work WHILE parked; a pause lift here would make it a sixth arm.
    expect(stripComments(readRepoFile("packages/engine/src/scheduling/review-dispatch-sweep.ts")))
      .not.toMatch(/pausedReason:\s*(null|undefined)/);
    // The post-merge reseed lane re-runs a gate after landing; it never touches the pause either.
    expect(stripComments(readRepoFile("packages/engine/src/merge/post-merge-gate-reseed.ts")))
      .not.toMatch(/pausedReason:\s*(null|undefined)/);
  });

  it("nulls the release register on an operator Retry, so the reset door cannot re-refuse its own card", () => {
    const patch = buildManualRetryResetPatch({ resetMergeRetries: true }) as {
      sourceMetadataPatch?: Record<string, unknown>;
    };
    expect(patch.sourceMetadataPatch).toHaveProperty(STALL_PARK_EPISODE_METADATA_KEY, null);
    // The clear is authored once, in the shared retry builder every Retry surface spreads.
    const coreLines = linesOf(CORE_RETRY_RESET);
    expect(coreLines.some((line) => /\[STALL_PARK_EPISODE_METADATA_KEY\]:\s*null/.test(line))).toBe(true);
  });
});
