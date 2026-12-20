/**
 * FNXC:CodeOrganization 2026-07-22-14:00:
 * Task steps, activity/agent logs, attachments, and comments peeled from types.ts.
 */

import type { ColumnId } from "../board/board.js";
/*
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
Imported for the parity assertion ONLY, never re-exported under a second name: `AgentLogLane` must stay the
one vocabulary a log row speaks, and this leaf module (it imports nothing) is the core-side mirror of the
engine's `SessionPurpose`. A type-only import keeps the emitted module graph unchanged.
*/
import type { MockSessionPurpose } from "../../ai/mock-provider-constants.js";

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
   * A Markdown `(depends: N)` token names the authored heading label - the `### Step N` heading in the
   * same document, not a position in any list. `parseStepHeadings` reads the numbering frame from the
   * heading sequence (exactly `0..n-1`, or the legacy exact `1..n`; anything else is unreadable and
   * refused only when a token needs it), translates the label into the persisted index, and validates
   * the translated 0-based edges afterwards. A token of `0` names the first step and refuses only in
   * the legacy fully-1-based frame; a token naming its own label states no prerequisite and collapses
   * onto the preceding step, persisted explicitly. Legacy title-suffix annotations keep their stricter
   * fully-ascending gate. JSON and plugin parser output already use these persisted indices.
   * Authorities: `parseStepHeadings` in `packages/core/src/tasks/step-parsers.ts` and
   * docs/workflow-steps.md.
   *
   * FNXC:WorkflowSteps 2026-06-29-17:52:
   * Absence and emptiness are different planner contracts. Absent means unannotated and therefore implicitly depends on the previous step; an explicit empty array means this step has no dependencies and may run as a parallel root.
   *
   * FNXC:StepDependencyValidation 2026-12-10-22:41 (RUFU-955):
   * This comment must track the parser's coordinate. RUFU-545 made the authored heading label the
   * authoritative dependency coordinate and removed the old position reading; this field's comment
   * was the last tracked surface still teaching the removed one.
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
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
The persisted agent log is ONE per-card stream that a heartbeat session already writes into beside the lane
doing the card's work: durable-agent.ts publishes the shared task-prompt fingerprint into every lane's tool
list, so `fn_task_update`/`fn_task_log`/`fn_task_done`/`fn_task_document_*` are callable from a heartbeat
turn. Before this type the only attribution on a row was `agent`, written by the logger's constructor rather
than by the session producing the row, so every consumer asking "is this row the task's own activity?" had
no fact to read. A heartbeat poll every few seconds therefore kept a dead executor looking alive to every
liveness, silence, and activity clock while the card face stayed frozen, because `TaskDetailModal` re-fetches
on `task:updated`/`task:move` only and a heartbeat writes neither.

The lane is NOT a role. `AgentRole` is the four board roles and carries none of `heartbeat`, `validation`,
`engineer`, `scheduler`, or `custom`, so an idle poll taken by an executor-tagged durable agent is
unspeakable on the role axis. Never widen `AgentRole` to carry a lane, and never derive a lane from a role:
`engineer`, `scheduler`, and `custom` are durable-agent role tags that are not session purposes at all, so a
role-derived default must never name a task lane for them.
*/

/**
 * The session lane that produced a persisted agent-log row. Members are EXACTLY the runtime-resolution
 * session-purpose vocabulary (`SessionPurpose` in the engine, `MockSessionPurpose` in core). Declared here
 * because `AgentLogEntry` lives in core and core cannot import the engine's type; the parity assertion
 * below turns a divergence into a build failure instead of a silently seventh value.
 */
export type AgentLogLane =
  | "executor"
  | "triage"
  | "reviewer"
  | "merger"
  | "heartbeat"
  | "validation";

/** The lanes that name task-lane work — everything the heartbeat poll is not. */
export type TaskAgentLogLane = Exclude<AgentLogLane, "heartbeat">;

/*
FNXC:AgentLogLaneAttribution 2026-12-05-18:44 (RUFU-215):
The closed value set behind {@link AgentLogLane}, for every surface that must VALIDATE an incoming lane
(a tool parameter, a query string) rather than merely type it. A literal list repeated at each validation
site is how a vocabulary drifts: the type would gain a seventh member while the parameter still refused it.
Ordered to match the union so a diff against it is readable.
*/
export const AGENT_LOG_LANES: readonly AgentLogLane[] = [
  "executor",
  "triage",
  "reviewer",
  "merger",
  "heartbeat",
  "validation",
];

/** Compile-time parity: the lane union and the session-purpose vocabulary are one six-member set. */
export type AgentLogLaneSessionPurposeParity = AssertSameStringSet<AgentLogLane, MockSessionPurpose>;

/*
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
A conditional TYPE alias resolves to its error branch without failing compilation, so the alias above is only a
promise someone must cash. This value declaration is the cashing site: if the two vocabularies ever diverge,
`AgentLogLaneSessionPurposeParity` resolves to an object type and this assignment stops the build. Deleting it
would leave the parity assertion as a comment that claims a gate it does not have.
*/
export const AGENT_LOG_LANE_SESSION_PURPOSE_PARITY: AgentLogLaneSessionPurposeParity = true;

type AssertSameStringSet<A extends string, B extends string> =
  [A] extends [B]
    ? [B] extends [A]
      ? true
      : { error: "AgentLogLane and MockSessionPurpose diverged"; laneHas: Exclude<A, B>; sessionPurposeHas: Exclude<B, A> }
    : { error: "AgentLogLane and MockSessionPurpose diverged"; laneHas: Exclude<A, B>; sessionPurposeHas: Exclude<B, A> };

/**
 * Does this row speak for `lane`? THE predicate every consumer of agent-log content calls.
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * Three clauses, in this order, and the order is the contract:
 *  1. an explicit `heartbeat` lane credits NO lane, whatever `agent` says — this is the whole point;
 *  2. an explicit task lane credits exactly that lane, because the label is the write site's own statement
 *     and outranks the constructor's role (a `custom`-role session that labeled itself `heartbeat` still
 *     credits nothing, and one that labels itself `executor` is trusted over its role tag);
 *  3. an UNATTRIBUTED row — every row written before this change — falls back to role matching, the
 *     behavior every reader had before, so a legacy log's liveness and silence are unchanged.
 * A reader that hand-rolls `entry.agent === "reviewer"` or `entry.lane === "heartbeat"` skips clause 3 and
 * mis-scores every legacy row. `agent-log-lane-reader-ratchet.test.ts` is what stops a new reader from
 * starting its own rule: every agent-log read or ingest site must appear in its classification table.
 */
export function agentLogRowCreditsForLane(
  row: Pick<AgentLogEntry, "lane" | "agent">,
  lane: AgentLogLane,
): boolean {
  if (row.lane === "heartbeat") return false;
  if (row.lane !== undefined) return row.lane === lane;
  return row.agent === lane;
}

/**
 * Does this row credit ANY task lane — is it the card's own work rather than an idle poll?
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * The liveness/silence form of {@link agentLogRowCreditsForLane}, for the clocks that ask "did this card do
 * anything recently" without naming a role. Clause 3 of its sibling applies here too: an unattributed row
 * is activity exactly as it was before attribution existed, so no legacy card loses liveness or gains a
 * false silence. That clause lives in this file and nowhere else.
 */
export function agentLogRowCreditsTaskLane(row: Pick<AgentLogEntry, "lane">): boolean {
  return row.lane !== "heartbeat";
}

/** The four lanes a board role may name. `heartbeat` and `validation` are never reachable from a role. */
const TASK_LANES_BY_AGENT_ROLE: ReadonlySet<string> = new Set(["executor", "triage", "reviewer", "merger"]);

/**
 * The lane a writer's own `agent` role implies, or `undefined` when the role names no task lane.
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * This is the FALLBACK a construction site consults when it has no lane of its own to declare — it is never
 * the answer for a heartbeat, which labels itself `heartbeat` at its call site precisely because the same
 * durable agent can be resolved with a task-lane role. The whitelist is the closed set, so the durable-agent
 * role tags `engineer`, `scheduler`, and `custom` (which `AgentRole` does not carry but a cast can still put
 * on the field) derive NO lane and leave the row unattributed — legacy role-matching behavior — rather than
 * silently naming a lane whose session never ran. Returning `undefined` instead of a best guess is what keeps
 * clause 3 of {@link agentLogRowCreditsForLane} true for those rows.
 */
export function agentLogLaneForAgentRole(role: string | null | undefined): AgentLogLane | undefined {
  return typeof role === "string" && TASK_LANES_BY_AGENT_ROLE.has(role) ? (role as AgentLogLane) : undefined;
}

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
   * Which session lane produced this row. Optional and ABSENT for every row written before attribution
   * landed: absence means a legacy row, never a heartbeat row, and it must keep its prior meaning at every
   * reader. Resolve it through `agentLogRowCreditsForLane` / `agentLogRowCreditsTaskLane`, never by hand.
   *
   * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215).
   */
  lane?: AgentLogLane;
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

/*
FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
A comment's author is display metadata; its origin is the authenticated surface class that wrote the row.
The store writes origin from surface identity evidence, never from a request body, CLI flag, or tool parameter.
Legacy rows have no origin and therefore remain unproven for closure authorization; they are not rewritten.
*/
export const TASK_COMMENT_ORIGINS = ["operator-terminal", "board-http", "agent-shell", "agent-session", "external-sync", "unknown"] as const;
export type TaskCommentOrigin = (typeof TASK_COMMENT_ORIGINS)[number];

/** The only comment origins that can carry an operator's closure request. */
export const OPERATOR_COMMENT_ORIGINS = ["operator-terminal", "board-http"] as const;

export function isOperatorAuthenticatedCommentOrigin(origin: TaskCommentOrigin | undefined): boolean {
  return origin === "operator-terminal" || origin === "board-http";
}

/** Coerce an untrusted persisted or caller value without throwing; matching is deliberately case-sensitive. */
export function resolveTaskCommentOrigin(value: unknown): TaskCommentOrigin {
  return typeof value === "string" && (TASK_COMMENT_ORIGINS as readonly string[]).includes(value)
    ? (value as TaskCommentOrigin)
    : "unknown";
}

export interface SteeringComment {
  id: string;
  text: string;
  createdAt: string;
  /*
  FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
  Widened from `"user" | "agent"` so an agent shell can store its OWN agent id on a steering row instead of
  the operator's. Widening the stored vocabulary is backward-compatible; the core write defaults stay the
  canonical operator identity (a daemon or HTTP process has no agent shell, and the dashboard await-input
  gate answer relies on that default).

  FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
  Reader-side classification is no longer a per-reader literal comparison: every comment-author reader
  asks the shared strict predicate `isOperatorCommentAuthor` (`tasks/comment-author.ts`). The write
  default and this type's `string` vocabulary are unchanged.
  */
  author: string;
  origin?: TaskCommentOrigin;
}

export interface TaskComment {
  id: string;
  text: string;
  author: string;
  createdAt: string;
  updatedAt?: string;
  source?: "user" | "agent" | "github-review" | "github-review-comment";
  origin?: TaskCommentOrigin;
  externalId?: string;
  reviewState?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
}

export interface TaskCommentInput {
  text: string;
  author: string;
}

