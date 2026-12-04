/**
 * FNXC:CodeOrganization 2026-07-22-14:00:
 * Task steps, activity/agent logs, attachments, and comments peeled from types.ts.
 */

import type { ColumnId } from "../board/board.js";

export type StepStatus = "pending" | "in-progress" | "done" | "skipped";

/*
FNXC:TaskHistory 2026-08-28-02:23:
Step reports live on the task rather than inside TaskStep because replanning replaces task.steps wholesale. The top-level append-only ledger preserves implementation history across every replan so History never loses an earlier delivery report.
*/
export interface TaskStepReport {
  id: string;
  stepIndex: number;
  stepName: string;
  summary: string;
  recordedAt: string;
  source: "agent";
  attempt: number;
}

export interface TaskStep {
  name: string;
  status: StepStatus;
  /**
   * FNXC:ReviewGatedCoding 2026-08-23-04:52:
   * JSONB task steps need no migration for this additive provenance. Review-gated consumers use
   * this durable field—not a human-readable name—to identify appended remediation work.
   */
  remediation?: {
    wave: number;
    gate: string;
    gateStepId: string;
    findingId?: string;
    filePath?: string;
    line?: number;
    /**
     * FNXC:VerificationRemediation 2026-08-28-16:10:
     * This normalized verification-evidence identity proves whether a deterministic measurement
     * changed between waves. Task steps are JSONB, so additive provenance needs no migration.
     */
    evidenceDigest?: string;
    detail?: string;
    declaredFiles?: string[];
  };
  /**
   * Step-inversion (KTD-11): 0-indexed persisted indices of steps this step depends on.
   * Markdown `(depends:)` tokens are 1-based parsed-heading positions and translate
   * here only after validation; JSON and plugin parser output already use these indices.
   *
   * FNXC:WorkflowSteps 2026-06-29-17:52:
   * Absence and emptiness are different planner contracts. Absent means unannotated and therefore implicitly depends on the previous step; an explicit empty array means this step has no dependencies and may run as a parallel root.
   */
  dependsOn?: number[];
  /**
   * A trailing step re-opened after a review rejection, appended as a fresh pending occurrence instead
   * of rewriting the completed one. JSONB task steps need no migration for this additive provenance,
   * exactly as `remediation?` above did.
   *
   * FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
   * `reopenLastStepForRevision` appends a second row for the trailing step BY DESIGN — a completed step
   * is immutable execution history (FNXC:WorkflowStepReopenAuthority 2026-08-28-15:11) — but it wrote a
   * byte-for-byte copy with no structural marker, so the board could not tell a legitimate replay from
   * corruption. Measured on RUFU-180: 11 identical `Documentation & Delivery` rows, RUFU-172 16, RUFU-177 8.
   * The canonical invariant this makes checkable is `steps = parsed PROMPT.md headings + remediation rows
   * + marked replay occurrences`, which is what the write-side guard and the operator drift audit both apply.
   *
   * This marks FUTURE appends only. The pre-existing unmarked duplicates stay unmarked until the operator
   * runs `scripts/audit-step-drift.mjs --apply`, which is precisely why the write guard validates only what
   * a write introduces: those ~59 live cards must keep accepting ordinary status updates.
   */
  replay?: {
    /** 1-based ordinal among all rows sharing this name; the replayed original row is occurrence 1. */
    occurrence: number;
    /** Persisted index of the row this occurrence replays. Never renumbered by the append. */
    sourceIndex: number;
    /** ISO instant of the append. */
    appendedAt: string;
    /** Which authority appended the row. Only the review-rejection replay exists today. */
    authority: "review-replay";
  };
}

/** Correlation metadata linking a task mutation to the agent run that caused it. */
export interface RunMutationContext {
  /** The heartbeat run ID that initiated this mutation. */
  runId: string;
  /** The agent ID that performed the mutation. */
  agentId: string;
  /** Optional invocation source of the run (e.g., "on_demand", "timer", "assignment"). */
  source?: string;
}

export interface TaskLogEntry {
  timestamp: string;
  action: string;
  outcome?: string;
  /** Durable episode identity used to suppress repeated operator alerts for one recoverable cause. */
  dedupeKey?: string;
  /** Correlation metadata linking this entry to the agent run that produced it. */
  runContext?: RunMutationContext;
}

export type WorkflowTransitionNotificationKind =
  | "manual-merge-hold"
  | "recovery-requeue";

export interface WorkflowTransitionNotificationMarker {
  kind: WorkflowTransitionNotificationKind;
  column: ColumnId;
  transitionId: string;
  nodeId?: string;
  reason?: string;
  createdAt: string;
}

export type ActivityEventType =
  | "task:created"
  | "task:moved"
  | "task:updated"
  | "task:deleted"
  | "task:merged"
  | "task:failed"
  | "task:duplicate-warning-overridden"
  | "task:auto-archived-deterministic-duplicate"
  | "task:auto-archived-near-duplicate"
  | "task:near-duplicate-flagged"
  /*
   * FNXC:ReleaseAuthorizationGate 2026-07-09-01:00:
   * The triage release-authorization planning gate and its `task:release-authorization-required`
   * activity type were removed (FN-7732, following the engine gate removal in b5b0458). Releases
   * are kept out of Fusion by agent instruction (AGENTS.md -> "Releasing"), not by an activity/gate.
   */
  | "task:auto-archived-ghost-bug"
  | "task:auto-archived-duplicate"
  | "task:merge-worktree-reacquired"
  | "settings:updated"
  | "project:isolation-transition";

export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  type: ActivityEventType;
  taskId?: string;
  taskTitle?: string;
  details: string;
  metadata?: Record<string, unknown>;
}

/** The set of agent roles that produce log entries. */
export type AgentRole = "triage" | "executor" | "reviewer" | "merger";

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-10:55 (Phase C convergence — vocabulary hygiene):

A ROLE IS NOT A COLUMN, and the string `"triage"` names both. The planning LANE — the engine
service, its prompt templates, its usage-limit accounting — is called `triage` in the
AgentRole vocabulary, and that name is not going anywhere: U11 removed the `triage` COLUMN
from the default lineage, not the planner lane.

This constant exists so those comparisons stop reading as un-migrated column guards. The
lifecycle-column census greps `=== "triage"`, and `role === "triage"` / `agentType ===
"triage"` matched it — sending reviewers to sites that were never column guards while the
pattern simultaneously MISSED real guards whose locals were named `from` or `originColumn`.
Naming the role makes the two vocabularies distinguishable by grep, which is the only way a
census over a shared string can be trusted.

Use this at every role comparison. If you are comparing a task's COLUMN, you want a lifecycle
role resolved from the workflow IR (`resolveLifecycleColumns`), not this.
*/
export const PLANNER_AGENT_ROLE: AgentRole = "triage";

/*
FNXC:AgentLog-EntryTypes 2026-07-15-11:20:
`text` means a STREAMED DELTA FRAGMENT: renderers re-glue consecutive `text` rows with `join("")` and no separator, because that is the only way to reconstitute a streamed message (the FN-5787/5789/5803 streamed-spacing lineage). `AgentLogger` is the only producer of true deltas.

`status` means a COMPLETE, SELF-CONTAINED engine message (e.g. "Reviewer using model: x/y", "Deterministic merge verification passed") written directly by an engine lane rather than streamed from a model. It exists because engine lanes previously wrote these as `text`, so N consecutive standalone messages were glued edge-to-edge into one run-on string under an accurate-but-misleading "N entries" header.

Never emit `status` for model-streamed output, and never emit `text` for a whole standalone message. Renderers must render each `status` row as its own block and must never `join("")` them. Rows written before this type existed persist as `text`, so read paths that resolve engine markers out of the log must accept BOTH types (see dashboard effective-model-resolution.ts).
*/
export type AgentLogType = "text" | "status" | "tool" | "thinking" | "tool_result" | "tool_error";

/** A single chunk of agent output persisted to disk (JSONL in agent.log). */
export interface AgentLogEntry {
  /** ISO-8601 timestamp of when the entry was recorded. */
  timestamp: string;
  /** The task this log entry belongs to. */
  taskId: string;
  /** The text content (delta for "text"/"thinking", complete message for "status", tool name for "tool"/"tool_result"/"tool_error"). */
  text: string;
  /** The kind of entry — streamed text delta, standalone engine status message, tool invocation marker, thinking block, tool result, or tool error. */
  type: AgentLogType;
  /**
   * For `tool`: human-readable argument summary (for example a file path or command).
   * `tool` and successful `tool_result` detail are persisted by default; an explicit
   * `persistAgentToolOutput: false` omits them, while failed `tool_error` detail always persists
   * as bounded diagnostic signal.
   *
   * FNXC:AgentLogging 2026-07-15-16:05: FN-7995 requires failed tool-call errors to remain available
   * to task transcript renderers even when verbose successful tool output is disabled.
   */
  detail?: string;
  /** Which agent produced this entry. Absent in logs written before this field was added. */
  agent?: AgentRole;
  /** Request/tool processing duration in milliseconds. Absent for legacy rows and entries without bounded timing. */
  durationMs?: number;
  /** Time to first visible model output in milliseconds. Absent after the first visible output and on legacy rows. */
  timeToFirstTokenMs?: number;
  /**
   * Out-of-line pointer for a `detail` too large to live in the JSONL row. `detail` then holds the
   * inline prefix of the SAME redacted payload and `detailSpill.body` holds every byte of it.
   *
   * FNXC:AgentLogDetailSpill 2026-11-06-00:46:
   * RUFU-340 replaced write-time detail truncation (which destroyed the excess in every copy and pasted a
   * prose notice into the row) with an out-of-line body. The pointer is the only persisted representation
   * of it: the resolved body is materialized solely by read surfaces and must never be written back, or
   * the row regrows with the payload and the spill loses its purpose.
   *
   * A pointer belongs to exactly ONE producer directory (`task/<taskId>/` or `run/<agentId>/<runId>/`),
   * which is what lets reclamation resolve its referrer log from path identity alone. Copying a task-side
   * pointer into a run-log row would let a task-log prune delete a body a run log still points at.
   */
  detailSpill?: AgentLogDetailSpill;
}

/** Out-of-line body of an oversized tool `detail`, addressed by the digest of its exact bytes. */
export interface AgentLogDetailSpill {
  /** Absolute path of the spill body file. */
  body: string;
  /** Lowercase hex SHA-256 of the spill body bytes; also its file name. */
  digest: string;
  /** UTF-16 code units in the full redacted detail. */
  chars: number;
  /** UTF-8 bytes in the spill body file, measured with `Buffer.byteLength`. */
  bytes: number;
}

/** How much of `.fusion/tasks/{ID}/agent.log` is copied into cold archive storage. */
export type ArchiveAgentLogMode = "none" | "compact" | "full";

export interface TaskAttachment {
  filename: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export interface SteeringComment {
  id: string;
  text: string;
  createdAt: string;
  author: "user" | "agent";
}

export interface TaskComment {
  id: string;
  text: string;
  author: string;
  createdAt: string;
  updatedAt?: string;
  source?: "user" | "agent" | "github-review" | "github-review-comment";
  externalId?: string;
  reviewState?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
}

export interface TaskCommentInput {
  text: string;
  author: string;
}

