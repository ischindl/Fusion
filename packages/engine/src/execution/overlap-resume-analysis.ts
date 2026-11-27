import { createHash } from "node:crypto";
import { overlapDeliverySnapshots, overlapDeliveryIsSettled, type OverlapWaitDeliverySnapshot, type OverlapWaitLandedPath } from "@fusion/core";
import type { Task } from "@fusion/core";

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
  reason: "no-common-files" | "non-structural-overlap" | "structural-contract-change" | "contract-evidence-unavailable" | "delivery-evidence-unavailable";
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
