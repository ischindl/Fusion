import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Task, TaskStore } from "@fusion/core";
import type { PostMergeAuditMode } from "@fusion/core";
import { resolveRepoDeclaredScope } from "../worktree/workspace-paths.js";
import { createCommitRangeFilesReader, enforceSquashFileScopeInvariant, FileScopeViolationError } from "./merger-file-scope.js";
import { classifyGitlinkEntries, UndeclaredGitlinkError } from "./merge-gitlink-discrimination.js";
import { detectUnprovenContent, type ContentProvenanceReport } from "./squash-content-provenance.js";
import { mergerLog } from "../logger.js";
import type { RunAuditor } from "../util/run-audit.js";

const execFileAsync = promisify(execFile);

export function resolveRepoDeclaredScopeTransform({ repoRel, repoKeys }: { repoRel: string; repoKeys: readonly string[] }) {
  return {
    transform(scope: string[]): string[] {
      return resolveRepoDeclaredScope(scope, repoRel, repoKeys).scope;
    },
    describe(scope: string[]): "repo-subset" | "unprefixed-fallback" | "foreign-repo-only" {
      return resolveRepoDeclaredScope(scope, repoRel, repoKeys).source;
    },
  };
}

/*
FNXC:AIMerge 2026-08-16-05:28:
The pre-land diff-volume shrinkage gate (checkDiffVolume + merge:diff-volume-blocked audit)
was removed by operator decision: it blocked approved clean-room squashes whose review had
already accepted the diff, with no override path. File scope is the sole pre-land guard now;
the post-squash audit policy remains the shrinkage backstop.
*/
/** Apply the file-scope pre-land guard to the approved clean-room squash. */
export async function enforceAiMergeSquashGates(params: { store: TaskStore; task: Task; taskId: string; mergeRoot: string; branch: string; tipSha: string; squashSha: string; audit: RunAuditor; log: (message: string) => Promise<void>; repoRel?: string; repoKeys?: readonly string[]; postMergeAuditMode: PostMergeAuditMode; contentProvenanceSource?: ContentProvenanceSource; resetCleanRoomOnRefusal?: boolean; clearReconciliationRecordOnRefusal?: boolean; clearStatusOnRefusal?: boolean; emitAuditRow?: boolean }): Promise<void> {
  const resolver = params.repoRel ? resolveRepoDeclaredScopeTransform({ repoRel: params.repoRel, repoKeys: params.repoKeys ?? [] }) : undefined;
  const transform = resolver ? (scope: string[]) => resolver.transform(scope) : undefined;
  /*
  FNXC:MergeLaneGitlink 2026-12-15-10:48 (RUFU-1365, operator decision A):
  The gitlink rule is unconditional - it is not a file-scope policy mode, so it runs
  regardless of the merge trait's fileScope setting. Declared (`.gitmodules`-named) entries
  pass through untouched with their member reachability logged; undeclared 160000 entries
  are a verdict on the candidate itself and raise the typed refusal. A gitlink carried by
  the branch is not repaired by rebuilding on a newer base, so - exactly like
  FileScopeViolationError - the throw leaves the tip-advance rebuild arm untouched and the
  clean room is reset here so a retry cannot re-select the rejected candidate.
  */
  try {
    const gitlinks = await classifyGitlinkEntries({ mergeRoot: params.mergeRoot, tipSha: params.tipSha, squashSha: params.squashSha, taskId: params.taskId });
    if (gitlinks.length > 0) {
      const undeclared = gitlinks.filter((entry) => !entry.declared);
      for (const entry of gitlinks.filter((item) => item.declared)) {
        // Declared entries are never refused on reachability: an uninitialized submodule in
        // a clean-room worktree reads `unknown`, and absence of evidence is not evidence of
        // absence. Report the measurement; land the entry.
        mergerLog.warn(`${params.taskId}: declared submodule gitlink "${entry.path}" recorded ${entry.sha.slice(0, 12)}; member reachability measured as "${entry.reachability}" (logged, not a refusal input)`);
      }
      if (undeclared.length > 0) {
        throw new UndeclaredGitlinkError(params.taskId, undeclared.map((entry) => entry.path));
      }
    }
  } catch (error) {
    if (!(error instanceof UndeclaredGitlinkError)) throw error;
    /*
    Same recovery contract as the FileScopeViolationError arm below: reset the clean room to
    the integration tip, clean it, and drop the durable reconciliation record - the refusal
    is a verdict on the candidate, and FN-090 made that record a second selector, so leaving
    it would make each retry re-enter the gate on the same rejected squash. No board surface
    reads run-audit, so the refusal is surfaced on the card through the existing logEntry seam.
    Best effort: the violation is the caller's answer and must not be masked by a store failure.
    */
    mergerLog.warn(`${params.taskId}: ${error.message}`);
    /*
    FNXC:MergeContentProvenance 2026-12-18-10:31 (RUFU-741):
    The gitlink arm's reset/clear respect the same recovery-lane preservation flags as the
    provenance gate: a lane that is the only carrier of the reviewed candidate (the stranded
    clean-room recovery) must never have its clean room reset or its reconciliation record
    cleared by ANY arm of this shared entry point — the refusal is the caller's answer there.
    */
    if (params.resetCleanRoomOnRefusal !== false) {
      await execFileAsync("git", ["reset", "--hard", params.tipSha], { cwd: params.mergeRoot });
      await execFileAsync("git", ["clean", "-fd"], { cwd: params.mergeRoot });
      try {
        await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
      } catch {
        // The clean-room reset already removed the HEAD-based selector; report the violation.
      }
    } else if (params.clearReconciliationRecordOnRefusal !== false) {
      try {
        await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
      } catch {
        // Best effort; the typed refusal is the caller's answer.
      }
    }
    try {
      await params.store.logEntry(params.taskId, error.message, "AiMerge");
    } catch {
      // Log delivery is best effort; the typed refusal is the caller's answer.
    }
    throw error;
  }
  try {
    await enforceSquashFileScopeInvariant({
      store: params.store,
      taskId: params.taskId,
      rootDir: params.mergeRoot,
      task: params.task,
      resetLabel: "ai-merge file-scope invariant violation",
      auditor: params.audit,
      stagedFilesReader: createCommitRangeFilesReader(params.tipSha, params.squashSha),
      scopeTransform: transform,
      // FNXC:AIMerge 2026-08-15-05:50:
      // A foreign-only workspace declaration is an invariant violation, not an
      // empty scope: repo-b/`repo-a/feature.txt` must not borrow repo-a's scope.
      forceViolation: resolver ? (scope) => resolver.describe(scope) === "foreign-repo-only" : undefined,
    });
  } catch (error) {
    if (!(error instanceof FileScopeViolationError)) throw error;
    /*
    FNXC:AIMergeRecovery 2026-08-15-06:37:
    A rejected approved squash must reset its clean room to the integration tip.
    Preexisting-clean-room recovery discovers candidates by HEAD, so leaving the
    rejected commit in place would make each retry select and reject it again.

    FNXC:AIMergeReviewReconciliation 2026-08-23-22:05:
    Resetting the clean room is no longer enough to stop a retry re-selecting the rejected squash.
    FN-090 made `aiMergeReviewReconciliation` a SECOND selector: `mergeAndReview` skips its merge
    agent entirely while the record still carries a `candidateSha`, and pre-existing clean-room
    recovery admits that same twice-confirmed candidate. A file-scope violation is a verdict on the
    candidate itself, so the durable record must be dropped with the commit — otherwise every retry
    re-enters the gate on a squash the invariant already rejected and never re-merges.
    Best effort: the violation is the caller's answer and must not be masked by a store failure.

    FNXC:MergeContentProvenance 2026-12-18-10:31 (RUFU-741):
    The reset/clear respect the recovery-lane preservation flags — a lane that is the only
    carrier of the reviewed candidate (the stranded clean-room recovery) keeps its clean room
    and reconciliation record byte-identical on refusal (Design Decision #2).
    */
    if (params.resetCleanRoomOnRefusal !== false) {
      await execFileAsync("git", ["reset", "--hard", params.tipSha], { cwd: params.mergeRoot });
      await execFileAsync("git", ["clean", "-fd"], { cwd: params.mergeRoot });
      try {
        await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
      } catch {
        // The clean-room reset already removed the HEAD-based selector; report the violation.
      }
    } else if (params.clearReconciliationRecordOnRefusal !== false) {
      try {
        await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
      } catch {
        // Best effort; the typed refusal is the caller's answer.
      }
    }
    throw error;
  }
  await enforceContentProvenanceGate(params);
}

/*
FNXC:MergeContentProvenance 2026-12-18-09:52:
The content-provenance pre-land guard (RUFU-741). The live merge lane resets + cleans its clean
room on refusal because the merge can rebuild the squash; the recovery lanes pass
`resetCleanRoomOnRefusal: false` / `clearReconciliationRecordOnRefusal: false` because they are
the only carriers of the already-reviewed candidate (Design Decision #2). The gate reuses the
project's existing `postMergeAuditMode` knob — no second setting:
- `off`: no scan, no row, land proceeds.
- `warn`: agent log + audit row with `action: "warned"`, land proceeds.
- `block`: refuse BEFORE the integration ref advances — agent log with the file and both line
  ranges, clean-room reset (when owned by the caller), reconciliation clear (when owned by the
  caller), audit row with `action: "refused"`, `task.status` cleared, then the typed throw. The
  lane ref must never advance on a refusal.

Disposition is refuse-never-repair (Design Decision #1): the detector cannot tell which copy is
authoritative, and rewriting the landed commit would invalidate the approval evidence bound to
`reviewInputFingerprint`. This gate only runs the byte-exact `duplicated-base-content` rule: the
clean room carries no reliable source-branch ref (the squash was built there, and the task
branch may have moved since), so `content-in-neither-parent` — which requires branch evidence —
is not evaluated on this lane. That limitation is deliberate and pinned by the detector's JSDoc.
*/
export type ContentProvenanceSource = "live-land" | "stranded-clean-room-recovery" | "orphan-rehome";

export class ContentProvenanceError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly report: ContentProvenanceReport,
    public readonly action: "refused" | "warned",
  ) {
    super(buildContentProvenanceMessage(taskId, report, action));
    this.name = "ContentProvenanceError";
  }
}

function buildContentProvenanceMessage(taskId: string, report: ContentProvenanceReport, action: "refused" | "warned"): string {
  const fileCount = new Set(report.findings.map((finding) => finding.file)).size;
  return `${taskId}: content-provenance gate ${action} — ${report.findings.length} unproven-content finding(s) across ${fileCount} file(s); the landed block exists in neither parent`;
}

/**
 * The agent-log detail: file name, reason, BOTH line ranges, and what to delete — never the
 * block text, diff, or file contents.
 */
export function formatContentProvenanceAgentLog(report: ContentProvenanceReport): string {
  const lines: string[] = [
    "Unproven landed content (blocks neither parent can prove — the merge invented them):",
  ];
  for (const finding of report.findings) {
    lines.push(`- ${finding.file} [${finding.reason}] block hash ${finding.blockHash}`);
    lines.push(`  landed lines ${finding.landedLineStart}-${finding.landedLineEnd} (${finding.blockLineCount} lines)`);
    if (finding.baseLineStart > 0) {
      lines.push(`  base original at lines ${finding.baseLineStart}-${finding.baseLineEnd}`);
      lines.push(`  Action: delete lines ${finding.landedLineStart}-${finding.landedLineEnd} in ${finding.file} (keep the original).`);
    } else {
      lines.push("  no base occurrence — the text exists in neither parent");
      lines.push(`  Action: delete lines ${finding.landedLineStart}-${finding.landedLineEnd} in ${finding.file}.`);
    }
  }
  if (report.truncated) {
    lines.push(`Scan truncated at ${report.scannedFileCount} files — findings past the cap are unreported.`);
  }
  return lines.join("\n");
}

async function enforceContentProvenanceGate(params: {
  store: TaskStore;
  taskId: string;
  mergeRoot: string;
  tipSha: string;
  squashSha: string;
  audit: RunAuditor;
  log: (message: string) => Promise<void>;
  postMergeAuditMode: PostMergeAuditMode;
  contentProvenanceSource?: ContentProvenanceSource;
  resetCleanRoomOnRefusal?: boolean;
  clearReconciliationRecordOnRefusal?: boolean;
  clearStatusOnRefusal?: boolean;
  emitAuditRow?: boolean;
}): Promise<void> {
  // `off` performs no scan and emits no row — the setting is the only decision surface.
  if (params.postMergeAuditMode === "off") return;

  let report: ContentProvenanceReport;
  try {
    report = await detectUnprovenContent({ rootDir: params.mergeRoot, baseSha: params.tipSha, headSha: params.squashSha });
  } catch (error) {
    // The detector is additive to the lane: a git-read failure must not wedge a landing.
    mergerLog.warn(`${params.taskId}: content-provenance scan failed, proceeding without it: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (report.findings.length === 0) return;

  const mode = params.postMergeAuditMode;
  const action: "refused" | "warned" = mode === "block" ? "refused" : "warned";
  const detail = formatContentProvenanceAgentLog(report);
  const reasons = Array.from(new Set(report.findings.map((finding) => finding.reason)));
  const fileCount = new Set(report.findings.map((finding) => finding.file)).size;

  let cleanRoomReset = false;
  if (mode === "block") {
    await params.store.appendAgentLog(params.taskId, buildContentProvenanceMessage(params.taskId, report, action), "tool_error", detail, "merger");
    if (params.resetCleanRoomOnRefusal !== false) {
      await execFileAsync("git", ["reset", "--hard", params.tipSha], { cwd: params.mergeRoot });
      await execFileAsync("git", ["clean", "-fd"], { cwd: params.mergeRoot });
      cleanRoomReset = true;
    }
    if (params.clearReconciliationRecordOnRefusal !== false) {
      try {
        await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
      } catch {
        // The clean-room reset already removed the HEAD-based selector; report the refusal.
      }
    }
    // RUFU-741: the stranded clean-room recovery lane passes clearStatusOnRefusal: false — a
    // sweep refusal writes no `status`/`error` and moves no column (lifecycle containment).
    if (params.clearStatusOnRefusal !== false) {
      try {
        await params.store.updateTask(params.taskId, { status: null });
      } catch {
        // Best effort: the typed refusal is the caller's answer and must not be masked.
      }
    }
  } else {
    await params.store.appendAgentLog(params.taskId, buildContentProvenanceMessage(params.taskId, report, action), "status", detail, "merger");
  }

  // RUFU-741: the recovery lane suppresses this emission (emitAuditRow: false) and emits its own
  // row only when its deduped History narration reports a newly written line, so a re-run on the
  // same stranded SHA produces neither a second History line nor a second audit row.
  if (params.emitAuditRow !== false) {
    try {
      await params.audit.git({
        type: "merge:content-provenance-violation",
        target: params.taskId,
        metadata: {
          taskId: params.taskId,
          mode,
          action,
          source: params.contentProvenanceSource ?? "live-land",
          reason: reasons,
          findingCount: report.findings.length,
          fileCount,
          scannedFileCount: report.scannedFileCount,
          skippedFileCount: report.skippedFileCount,
          truncated: report.truncated,
          cleanRoomReset,
        },
      });
    } catch (auditErr) {
      mergerLog.warn(`${params.taskId}: failed to emit run_audit event for content-provenance violation: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`);
    }
  }

  if (mode === "block") {
    await params.log(buildContentProvenanceMessage(params.taskId, report, action));
    throw new ContentProvenanceError(params.taskId, report, action);
  }
  await params.log(`${buildContentProvenanceMessage(params.taskId, report, action)} Warning only — continuing merge.`);
  mergerLog.warn(`${params.taskId}: ${buildContentProvenanceMessage(params.taskId, report, action)} (mode=warn)`);
}
