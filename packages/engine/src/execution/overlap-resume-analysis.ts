import { createHash } from "node:crypto";
import { overlapDeliverySnapshots, overlapDeliveryIsSettled, type OverlapWaitDeliverySnapshot, type OverlapWaitLandedPath } from "@fusion/core";
import type { Task } from "@fusion/core";
import type { TerminalLaneContext } from "./overlap-terminal-lane.js";
import { isTerminalLaneColumn } from "./overlap-terminal-lane.js";

export type LandedPathStatus = OverlapWaitLandedPath["status"];
/*
FNXC:OverlapWaitSynchronization 2026-11-26-23:41 (RUFU-1038):
`OverlapLandedPath` and `OverlapDeliveryEvidence` are now ALIASES/derivations of the core snapshot types, not
parallel shapes. Keeping the exported names means every existing importer (`executor/overlap-resume-gate.ts`
and the resume tests) keeps compiling, while the engine can no longer carry a private field list that drifts
from the row it is reading — which is precisely how the resume side grew its own `noOp` rule and lost the
no-op holder class. The only fields the engine may add are the two the gate fills in later: the FN-429
proven rewrite and its cumulative proof.
*/
export type OverlapLandedPath = OverlapWaitLandedPath & {
  /**
   * The per-path `git show` evidence the resume gate reads during its own analysis (`analyze()` in
   * `executor/overlap-resume-gate.ts`) to tell a detail change from a contract change. It is deliberately
   * NOT part of core's persisted `OverlapWaitLandedPath`: the snapshot stored on an overlap episode is a
   * delivery record, not a diff, and nothing outside one analysis pass ever reads these bytes.
   */
  diff?: string;
};
export interface OverlapDeliveryEvidence extends OverlapWaitDeliverySnapshot {
  /** Narrowed to the engine-local path shape (core's snapshot + the analysis-local `diff`). */
  paths?: OverlapLandedPath[];
  /*
  FNXC:OverlapWaitSynchronization 2026-09-15-19:20:
  FN-429. When the integration branch is rewritten (rebase, finalize, push/pull), the delivered commit keeps
  its patch and Fusion trailers but changes SHA. `reconciledSha` is the proven rewrite of `landedSha`, and
  `reconciliationProof` names the cumulative evidence that admitted it. `landedSha` is never overwritten:
  it stays the SHA recorded at landing so the audit trail keeps both identities.
  */
  reconciledSha?: string;
  reconciliationProof?: string;
}
export type OverlapResumeDecision = "resume" | "briefing" | "freshness-pending";
export interface OverlapResumeAnalysis {
  decision: OverlapResumeDecision;
  /**
   * `checkout-current-terminal-blocker` is the one reason that accompanies a `resume` WITHOUT a delivery
   * artifact: the predecessor is terminal and left no landing proof, and the execution checkout itself proves
   * it cannot be missing anything (see `terminalBlockersWithoutEvidence`). It is never produced by this file
   * alone — it requires a proof only the caller's checkout can supply.
   */
  reason: "no-common-files" | "non-structural-overlap" | "structural-contract-change" | "contract-evidence-unavailable" | "delivery-evidence-unavailable" | "checkout-current-terminal-blocker";
  commonFiles: string[];
  deliveries: OverlapDeliveryEvidence[];
  decisionFingerprint: string;
  structuralAnchors: string[];
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function qualify(repository: string, path: string): string {
  const repo = normalizePath(repository || ".");
  const normalized = normalizePath(path);
  return repo === "." ? normalized : `${repo}:${normalized}`;
}

function globRegex(pattern: string): RegExp {
  const normalized = normalizePath(pattern).replace(/^([^:]+):/, "$1:");
  let source = "";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === "*") {
      if (normalized[index + 1] === "*") { source += ".*"; index += 1; }
      else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export function parsePlanFileTargets(prompt: string): string[] {
  const section = prompt.match(/^##\s+File Scope\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m)?.[1] ?? "";
  const paths = Array.from(section.matchAll(/`([^`]+)`/g), (match) => normalizePath(match[1]!.trim()))
    .filter((value) => value.length > 0 && !value.includes("\n"));
  return [...new Set(paths)].sort();
}

function taskTargets(task: Pick<Task, "prompt" | "modifiedFiles">): string[] {
  return [...new Set([
    ...parsePlanFileTargets(task.prompt ?? ""),
    ...(task.modifiedFiles ?? []).map(normalizePath),
  ])];
}

function targetMatches(target: string, repository: string, path: string): boolean {
  const qualified = qualify(repository, path);
  const normalizedTarget = normalizePath(target);
  if (normalizedTarget.includes(":")) return globRegex(normalizedTarget).test(qualified);
  return globRegex(normalizedTarget).test(normalizePath(path));
}

function extractPlanSymbols(task: Pick<Task, "prompt" | "declaredSymbols">): string[] {
  const declared = task.declaredSymbols ?? [];
  const inline = Array.from((task.prompt ?? "").matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)`/g), (match) => match[1]!);
  return [...new Set([...declared, ...inline])];
}

function structuralAnchors(task: Pick<Task, "prompt" | "declaredSymbols">, common: OverlapLandedPath[]): string[] {
  const symbols = extractPlanSymbols(task);
  const anchors = new Set<string>();
  for (const change of common) {
    const qualified = qualify(change.repository, change.path);
    if (change.status === "deleted" || change.status === "renamed") anchors.add(`${qualified}:${change.status}`);
    if (!change.diff) continue;
    for (const symbol of symbols) {
      const leaf = symbol.split(".").at(-1)!;
      const escaped = leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const contractLine = new RegExp(`^[+-].*\\b(?:export\\s+)?(?:async\\s+)?(?:function|class|interface|type|const|let|var)?\\s*${escaped}\\b`, "m");
      if (contractLine.test(change.diff)) anchors.add(`${qualified}:${symbol}`);
    }
  }
  return [...anchors].sort();
}

/*
FNXC:OverlapWaitSynchronization 2026-11-26-23:41 (RUFU-1038 — the resume side stopped owning a second estimate):
This function used to re-read `mergeDetails` through its own four branches, and its third branch
(`landedFilesCaptureFallback === "attribution-failed" || landedFiles === undefined`) never set `noOp`. A done
holder that delivered by proving there was nothing to merge therefore arrived here as
`evidence: "unavailable"` with `noOp` absent, `analyzeOverlapResume` saw an unknown delivery, and the waiter
was refused at the starting line by the exact release `overlapPredecessorRelease`'s `delivered` face had
already granted it — permanently, on every dispatch, on the warm-reuse and the cold-acquisition path alike.
The workspace branch had drifted the same way in the other direction: it read only `workspaceLandedShas`, so
a holder carrying `workspaceLandedFiles` with no per-repository sha fell through to repository `"."`.

There is no second reading any more. The evidence IS core's snapshot (`overlapDeliverySnapshots`), plus the
path normalization this file has always applied to landed paths, plus a stable repository order. The one
question core cannot answer stays owned here and stays fail-closed: a holder with no `mergeDetails` yields
`[]` from core, and an empty list handed to `analyzeOverlapResume` would resume an unmet wait silently. That
arm keeps its synthetic `unavailable` row, and RUFU-1079 owns what that arm should eventually mean; this
change alters none of it.

FNXC:OverlapWaitSynchronization 2026-11-27-16:04 (RUFU-1079 landed that meaning): the synthetic row stays the
analysis-level unknown, and the disposition for the one case that can be PROVEN rather than assumed — a
terminal blocker with no artifact, over a checkout that already contains its trunk — is decided by the caller
(`terminalBlockersWithoutEvidence` + `localTrunkContainedInCheckout` in `executor/overlap-resume-gate.ts`).
This file still cannot tell a live blocker from a withdrawn one on its own, which is why the lane is a
parameter of that classifier and never something this file guesses.
*/
export function deliveryEvidenceFromTask(task: Pick<Task, "id" | "lineageId" | "summary" | "mergeDetails">): OverlapDeliveryEvidence[] {
  const snapshots = overlapDeliverySnapshots(task);
  if (snapshots.length === 0) return [{ blockerTaskId: task.id, blockerLineageId: task.lineageId, repository: ".", evidence: "unavailable" }];
  return snapshots
    .slice()
    .sort((a, b) => a.repository.localeCompare(b.repository))
    .map((snapshot) => ({
      ...snapshot,
      paths: snapshot.paths?.map((change) => ({
        ...change,
        path: normalizePath(change.path),
        ...(change.previousPath ? { previousPath: normalizePath(change.previousPath) } : {}),
      })),
    }));
}

/*
FNXC:OverlapWaitSynchronization 2026-11-27-16:04 (RUFU-1079):
The `unavailable` arm above stays fail-closed, but "no artifact" and "no artifact will ever arrive" are two
states and the second one was parking real work permanently: measured 2026-11-27T16:00Z on this board 72
`task_overlap_waits` rows across 32 cards sit in `freshness-pending`, and 27 of those cards wait behind a
blocker that is already in `done` or `archived` (oldest attempt 486). A blocker in a terminal lane can never
publish another commit, so such an edge has no future in which it is satisfied.

Terminality is a LANE fact, so it is received as an explicit map here: `mergeDetails IS NULL` proves neither
liveness nor withdrawal, and a `task.json` mirror is a mirror. Branch presence is never consulted either — a
landed-and-cleaned-up blocker has no ref left to find.

FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232 — the private lane list is gone):
This file used to own `TERMINAL_BLOCKER_COLUMNS = ["done", "archived"]`, a third spelling of terminality beside
the two trait resolvers in core. It compared column IDS, so a board whose finished lane is renamed discharged
its file-scope waits in the reconciliation pass and kept refusing them here — the same card, two answers.
Terminality now comes from the one shared predicate; the optional `lanes` argument carries the caller's
resolved `complete` set, and a caller that resolved nothing gets the shared fallback (`done` + the soft-delete
sentinel), which is exactly what this array used to be. An unreadable lane is never terminal: the predicate
answers from a named column, never from absence.
*/

/** Every delivery this analysis still treats as an unknown, settled or not. */
export function unsettledDeliveries(deliveries: readonly OverlapDeliveryEvidence[]): OverlapDeliveryEvidence[] {
  return deliveries.filter((delivery) => !overlapDeliveryIsSettled(delivery));
}

/**
 * The subset of unsettled deliveries whose blocker sits in a lane that can no longer publish anything.
 *
 * @param lanes The caller's resolved terminal vocabulary. Pass it when the board's `complete` lanes were read;
 *              omit it only when they were not, which falls back to the legacy id plus the soft-delete sentinel.
 */
export function terminalBlockersWithoutEvidence(
  deliveries: readonly OverlapDeliveryEvidence[],
  blockerColumnByTaskId: ReadonlyMap<string, string | undefined>,
  lanes?: TerminalLaneContext,
): OverlapDeliveryEvidence[] {
  return deliveries.filter((delivery) => !delivery.landedSha && !delivery.reconciledSha
    && !overlapDeliveryIsSettled(delivery)
    && isTerminalLaneColumn(blockerColumnByTaskId.get(delivery.blockerTaskId), lanes));
}

/**
 * Deterministic overlap analysis: only concrete delivered paths are matched against B's current
 * plan/work. Unknown delivery evidence never collapses to an empty delivery, and no model is used.
 *
 * FNXC:OverlapWaitSynchronization 2026-11-26-23:41 (RUFU-1038): "unknown" is no longer this file's own guess
 * at landedness — it is the negation of the one settlement predicate in `@fusion/core`, so the release seam
 * and the resume seam cannot answer "is this predecessor delivered?" differently. Everything below the
 * first decision line is unchanged: `commonFiles`, `structuralAnchors` and the `decisionFingerprint` still
 * carry the FN-429 / contract-change semantics they were built for.
 */
export function analyzeOverlapResume(input: {
  task: Pick<Task, "prompt" | "modifiedFiles" | "declaredSymbols" | "lineageId">;
  deliveries: OverlapDeliveryEvidence[];
}): OverlapResumeAnalysis {
  const targets = taskTargets(input.task);
  const unknown = input.deliveries.some((delivery) => !overlapDeliveryIsSettled(delivery));
  const landed = input.deliveries.flatMap((delivery) => delivery.paths ?? []);
  const common = landed.filter((change) => targets.some((target) => targetMatches(target, change.repository, change.path)
    || (change.previousPath ? targetMatches(target, change.repository, change.previousPath) : false)));
  const commonFiles = [...new Set(common.flatMap((change) => [qualify(change.repository, change.path), ...(change.previousPath ? [qualify(change.repository, change.previousPath)] : [])]))].sort();
  const anchors = structuralAnchors(input.task, common);
  let decision: OverlapResumeDecision;
  let reason: OverlapResumeAnalysis["reason"];
  if (unknown) { decision = "freshness-pending"; reason = "delivery-evidence-unavailable"; }
  else if (commonFiles.length === 0) { decision = "resume"; reason = "no-common-files"; }
  else if (anchors.length > 0) { decision = "briefing"; reason = "structural-contract-change"; }
  else if (common.some((change) => change.diff === undefined)) { decision = "briefing"; reason = "contract-evidence-unavailable"; }
  else { decision = "briefing"; reason = "non-structural-overlap"; }
  const identity = JSON.stringify({ lineageId: input.task.lineageId ?? null, targets: [...targets].sort(), deliveries: input.deliveries, decision, commonFiles, anchors });
  return { decision, reason, commonFiles, deliveries: input.deliveries, decisionFingerprint: createHash("sha256").update(identity).digest("hex"), structuralAnchors: anchors };
}
