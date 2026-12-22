/**
 * Engine run-audit instrumentation helpers.
 *
 * Provides a shared layer for emitting run-audit events from heartbeat execution,
 * task execution, and merge operations. Uses the core TaskStore APIs introduced
 * by FN-1403 for event persistence.
 *
 * ## Run Context
 *
 * Every active run (heartbeat, executor, merger) has an associated run context
 * that enables correlation of mutations back to the specific run that caused them:
 *
 * ```typescript
 * interface EngineRunContext {
 *   runId: string;           // Stable run identifier (heartbeat run ID, or synthetic for executor/merger)
 *   agentId: string;          // Agent performing the mutation
 *   taskId?: string;          // Task being operated on (if applicable)
 *   phase?: string;           // Execution phase: "heartbeat", "execute", "merge-attempt-N"
 *   source?: string;          // Invocation source: "timer", "on_demand", "assignment", etc.
 * }
 * ```
 *
 * ## Usage
 *
 * ```typescript
 * // Create auditor with a run context (no-ops if context is null/undefined)
 * const auditor = createRunAuditor(store, runContext);
 *
 * // Emit audit events for different mutation domains
 * await auditor.git({ type: "branch:create", target: branchName });
 * await auditor.database({ type: "task:update", target: taskId });
 * await auditor.filesystem({ type: "file:write", target: filePath });
 * ```
 *
 * ## Backward Compatibility
 *
 * All audit functions are no-ops when:
 * - The auditor was created with a null/undefined context
 * - The TaskStore doesn't have `recordRunAuditEvent` (not yet migrated)
 *
 * This ensures manual/non-run paths are unaffected by audit instrumentation.
 */

import type { TaskStore, RunAuditEventInput } from "@fusion/core";
import { emitBoundedRunAudit, emitBoundedRunAuditWithOutcome, type BoundedRunAuditResult } from "./emit-bounded-run-audit.js";

/** Structured context for a run correlation ID. */
export interface EngineRunContext {
  /** Stable run identifier. For heartbeat runs, this is the AgentHeartbeatRun.id.
   *  For executor/merger runs, this is a synthetic ID (e.g., "exec-{taskId}-{timestamp}" or "merge-{taskId}-{timestamp}"). */
  runId: string;
  /** Agent ID performing the mutation. */
  agentId: string;
  /** Task ID being operated on (if applicable). */
  taskId?: string;
  /** Immutable task lineage ID for durable cross-history correlation. */
  taskLineageId?: string;
  /** Execution phase for disambiguating sub-operations (e.g., "heartbeat", "execute", "merge-attempt-1"). */
  phase?: string;
  /** Invocation source for heartbeat runs (e.g., "timer", "on_demand", "assignment"). */
  source?: string;
}

// ── Git mutation types ─────────────────────────────────────────────────────────

/**
 * Additional worktree session-start recovery metadata:
 *
 * ```ts
 * // worktree:incomplete-detected
 * metadata: {
 *   classification: "missing" | "incomplete" | "unregistered" | "outside-work-tree";
 *   reason?: string;
 *   source: "pool-acquire" | "resume" | "session-start" | "executor-liveness-gate";
 *   taskId?: string;
 *   retryCount?: number;
 *   maxRetries?: number;
 *   terminalAction?: "requeue-todo" | "park-in-review";
 * }
 *
 * // worktree:auto-recovered
 * metadata: {
 *   classification: "missing" | "incomplete" | "unregistered" | "unknown";
 *   action: "requeue-todo" | "escalate-exhausted";
 *   retries: number;
 *   maxRetries: number;
 *   staleWorktree?: string;
 *   taskId?: string;
 * }
 * ```
 */
export type GitMutationType =
  | "worktree:create"
  | "worktree:remove"
  | "worktree:remove-fallback"
  | "worktree:remove-classified-harmless"
  | "worktree:remove-classification-probe-failed"
  | "worktree:remove-leaked-registered-worktree"
  | "worktree:reuse"
  /*
   * FNXC:WorktreeBaseRefresh 2026-08-01-16:04:
   * Execution-only reused-worktree refresh records outcome-only audit events so operators can
   * distinguish a mechanical C1 advance, a typed block/conflict, compensated persistence failure,
   * and stateless C0-to-C1 reconciliation without recording command output or branch prose.
   */
  /*
   * FNXC:WorktreeBaseRefresh 2026-08-09-23:49:
   * `-skipped` is the ordinary declined-refresh outcome (dirty tree, own-commit conflict, unresolvable base):
   * the checkout kept its existing base and execution continued. `-blocked` is now reserved for the rare
   * unproven tree that genuinely refused execution, so the two are no longer conflated in operator triage.
   */
  | "worktree:base-refreshed"
  | "worktree:base-refresh-skipped"
  | "worktree:base-refresh-blocked"
  | "worktree:base-refresh-conflict"
  | "worktree:base-refresh-persistence-failed-compensated"
  | "worktree:base-refresh-reconciled"
  /*
   * FNXC:TaskPinnedWorktrees 2026-07-16-00:00:
   * Emitted when task-ID worktree acquisition corrects a `task.worktree` cache that
   * disagrees with the derived `<worktreesDir>/<task-id>` path (the FN-7996 stale/foreign-pointer shape).
   * Metadata is ids/paths-only: `{ taskId, previous, derived, source }`.
   */
  | "worktree:pin-rederived"
  /*
   * FNXC:CrossRepoProvisioning 2026-12-13-07:30 (RUFU-847):
   * One bounded row per refused cross-repo declaration at the acquisition chokepoint: a card
   * declared `targetRepository` and the declared repository cannot host its lane. Metadata is
   * ids/fixed enums only { taskId, reason (closed TargetRepositoryRefusalCode), outcome: "refused" } —
   * the refused PATH and the refusal sentence live on the card's History line, never in the row,
   * because an operator-authored absolute host path in the audit store carries the whole deployment
   * layout with it. Deliberately outside the curated delivery-pipeline catalogue; documented as
   * prose in docs/run-audit.md (the RUFU-346 / RUFU-283 exception pattern).
   */
  | "worktree:target-repository-refused"
  | "worktree:incomplete-detected"
  | "worktree:reanchored"
  | "worktree:auto-recovered"
  // FNXC:Workspace 2026-06-21-20:10: workspace per-repo acquisition audit events (U2).
  // -busy: another task holds the same sub-repo's acquisition exclusivity lock (KTD4).
  // -failed: a sub-repo worktree acquisition threw; surfaced + audited, never swallowed.
  | "worktree:workspace-repo-acquire-busy"
  | "worktree:workspace-repo-acquire-failed"
  /** Metadata: { taskId, repoRelPath, holderTaskId, ageMs, outcome: "lease-authority" }; durable lease admission replaced a stale same-kind local cache entry. */
  | "worktree:workspace-repo-acquire-reclaimed"
  /*
  FNXC:Workspace 2026-08-20-00:56:
  Per-repo base decisions carry only { taskId, repoRelPath, stage, source, outcome,
  fallbackReason? }; operator-supplied ref names are excluded from both metadata and target.
  */
  | "worktree:workspace-repo-base-branch"
  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
  The terminal named state that replaced the silent per-dispatch loop, and the repair that replaced the
  false "unusable" verdict. Metadata is { taskId, repoRelPath, code, ownership, presence, column,
  resumeNodeId } / { taskId, repoRelPath, from, to } — ids and fixed enums only. Absolute member paths,
  superproject paths, and git stderr are excluded from both metadata and target: the remedy sentence
  lives on the task block and the History line, where an operator reads it.
  */
  | "worktree:workspace-member-blocked"
  | "worktree:workspace-member-gitlink-synced"
  /* FNXC:Workspace 2026-08-15-07:05: Main-checkout guard reports only ids/counts/fixed outcomes. */
  | "worktree:workspace-main-checkout-edit"
  /*
  FNXC:WorkspaceMemberRestore 2026-12-09-19:40 (RUFU-677 Step 3):
  A reclaimed member checkout was (or could not be) restored. Metadata is ids/fixed enums only
  { taskId, repoRelPath, outcome: "restored" | "refused" | "skipped", refusalCode? }; the restored
  path, the branch ref, and the holder id never enter the row — the path and branch live on the task
  row and the card's History line, and a holder id names another task the row must not carry.
  Deliberately outside the curated delivery-pipeline catalogue; documented as prose in docs/run-audit.md.
  */
  | "worktree:workspace-member-worktree-restored"
  /*
  FNXC:LaneLegGate 2026-11-11-22:50 (RUFU-425):
  A gate refused to measure a workspace leg because the leg is not its own repository. Metadata is
  { taskId, source, code, repository, legCount, entryCount } — the repository KEY from the task record,
  never a filesystem path, because the path is what an operator reads on the card's History line and a
  path in the audit store carries the whole project root with it. Deliberately outside the curated
  delivery-pipeline catalogue; documented as prose in docs/run-audit.md.
  */
  | "worktree:lane-leg-refusal"
  /*
  FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
  One bounded row per candidate-bearing proof pass of the checkout-emptiness prover. Metadata is
  ids/counts/fixed enums only:
  { candidates, reusedCount, provenCount, backoffStage, reprovenReason, freshnessClass } —
  `reprovenReason` is one of the prover's closed re-prove reasons, `mixed` (several causes in one
  pass), or `none` (everything reused); `backoffStage` is the high-water stable-reuse count any
  entry reached. Paths, branch names, ref chains, error text, and checkout content NEVER enter this
  row. Emitted with `domain: "git"` through `emitBoundedRunAudit` from the scheduler and
  self-healing lanes only (the prover owns the counters but holds no store, so it cannot emit),
  target is the fixed non-path literal `checkout-emptiness`, and the runId is a bucketed synthetic
  id over the shared core wedge cooldown - never a copied literal. Deliberately outside the curated
  delivery-pipeline catalogue; documented as prose in docs/run-audit.md.
  */
  | "worktree:emptiness-proof-cadence"
  /**
   * worktrunk run-audit metadata shape:
   *
   * ```ts
   * metadata: {
   *   op: "install" | "create" | "sync" | "prune" | "remove" | "failure" | "fallback-native";
   *   binaryPath?: string; // resolved worktrunk binary path
   *   worktreePath?: string; // target worktree path (create/sync/remove; prune when single-target)
   *   durationMs?: number; // wall-clock duration of the worktrunk invocation
   *   exitCode?: number | null; // only on failure / fallback-native events
   *   stderrPreview?: string; // truncated to 4 KB; only on failure / fallback-native events
   *   installSource?: "release-binary" | "cargo"; // only on successful install events
   *   prunedCount?: number; // only on successful prune events when known
   * }
   *
   * For `worktree:worktrunk-install`, `target` must be the installed `binaryPath`.
   * ```
   */
  | "worktree:worktrunk-install"
  | "worktree:worktrunk-create"
  | "worktree:worktrunk-remove"
  | "worktree:worktrunk-sync"
  | "worktree:worktrunk-prune"
  /**
   * A self-healing sweep refused to run any git command because it could not prove its project
   * root is a Git repository.
   *
   * FNXC:SelfHealingRepoRoot 2026-11-20-06:37 (RUFU-804):
   * Measured on the production daemon, the stale-active-branch reclaim sweep threw and was swallowed
   * on 7 of 7 passes while its success line never appeared once, and `Worktree prune failed` appeared
   * twice — all from a registered project root that is a NON-git workspace folder. Before this event
   * those two states were indistinguishable from "the sweep ran and found nothing": a refused pass
   * wrote no row at all. One event serves both sweeps (sweep identity is a fixed metadata enum), the
   * same single-event style the orphaned-git-child pair uses, so there is one refusal vocabulary.
   *
   * Metadata is a closed set —
   * ```ts
   * metadata: {
   *   sweep: "stale-active-branch-reclaim" | "maintenance-worktree-prune";
   *   reason: "missing-root" | "not-repo" | "dubious-ownership" | "git-missing" | "timeout" | "unknown";
   *   rootState: "present" | "missing";
   *   candidateTaskCount: number; // cards whose stale worktree/branch pointer could not be reclaimed
   *   outcome: "refused";
   * }
   * ```
   * `target` is the fixed sentinel `project-repo-root`, NEVER the root path; the repository path,
   * git's stderr, the detection sentence and the command line never enter target or metadata — the
   * sentence lives in the daemon log, where the operator can act on it.
   *
   * Deliberately outside the curated delivery-pipeline catalogue (`run-audit-catalogue.test.ts` locks
   * that table for-table against docs/run-audit.md); documented as prose in docs/run-audit.md.
   */
  | "worktree:repo-root-refused"
  | "worktree:worktrunk-fallback"
  | "worktree:worktrunk-failure"
  | "worktree:worktrunk-fallback-native"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   success: boolean;
   *   reason: string;
   *   target?: string;
   *   error?: string;
   * }
   * ```
   */
  | "worktree:admin-entry-pruned"
  /*
  FNXC:VerificationLeg 2026-12-18-19:44 (RUFU-1048):
  `verification:leg-refused` records one refused second verification leg of a card: a live leg already
  holds the per-card claim, or the durable record for the path is unreadable (fail closed). Emitted
  through the bounded seam (FN-9175) from the single claim authority in
  packages/engine/src/verification/verification-leg.ts, so every lane that composes the claim inherits
  it. Metadata is ids/counts/fixed enums ONLY: `taskId`, `lane`, `refusalCode` (closed vocabulary in
  verification-leg-refusal.ts), `priorLegAgeMs`, `hadChildPid`. Command text, cwd, holder leg ids, and
  error prose NEVER enter the row. Deliberately OUTSIDE the curated delivery-pipeline catalogue
  (`DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`); documented as prose in docs/run-audit.md.
  */
  | "verification:leg-refused"
  | "worktree:removal-refused-active-session"
  | "worktree:removal-forced-over-active-session"
  /*
  FNXC:VerificationLeg 2026-12-18-21:20 (RUFU-1048):
  `worktree:removal-refused-verification-leg` records a removal the live-leg fence refused: a recorded
  verification leg's pid is alive under the removal target, or the leg record is unreadable (fail
  closed). `worktree:removal-forced-over-verification-leg` records the allowlisted-force disposition:
  the leg's process tree was terminated before the delete. Both are emitted from the central
  removeWorktree gate so every removal call site inherits them. Metadata is ids/fixed enums ONLY:
  `taskId`, `reason`, `legId` (refusal rows), `hadChildPid`, `termination` (forced-over rows). Command
  text, cwd, and error prose never enter the row. Deliberately OUTSIDE the curated delivery-pipeline
  catalogue; documented as prose in docs/run-audit.md.
  */
  | "worktree:removal-refused-verification-leg"
  | "worktree:removal-forced-over-verification-leg"
  /*
  FNXC:WorktreeCleanup 2026-09-01-06:09:
  FN-9233 records defensive preservation and regenerable-output discard outcomes without exposing
  porcelain paths or making audit persistence a worktree-removal lifecycle gate.
  */
  | "worktree:post-landing-ignored-content-discarded"
  | "worktree:removal-discarded-regenerable-content"
  | "worktree:removal-preserved"
  | "worktree:active-session-reconciled"
  | "worktree:stale-lock-detected"
  | "worktree:stale-lock-recovered"
  | "worktree:stale-lock-recovery-failed"
  | "worktree:stale-lock-refused"
  | "worktree:stale-registration-detected"
  | "worktree:stale-registration-recovered"
  | "worktree:stale-registration-recovery-failed"
  | "worktree:branch-collision-recovery"
  | "branch:create"
  | "branch:delete"
  | "branch:checkout"
  | "commit:create"
  | "commit:amend"
  | "reset:hard"
  | "merge:start"
  | "merge:resolve"
  | "merge:file-scope-violation"
  | "merge:file-scope-enforcement-disabled"
  /*
  FNXC:MergeContentProvenance 2026-12-18-09:52 (RUFU-741): the content-provenance pre-land guard
  emits this git-domain event beside merge:file-scope-violation (NOT inside the legacy-only block
  below). Metadata is ids/counts/fixed enums only: taskId, mode, action (refused|warned), source
  (live-land|stranded-clean-room-recovery|orphan-rehome), reason (code list), findingCount,
  fileCount, scannedFileCount, skippedFileCount, truncated, cleanRoomReset. No diff text, no
  block contents, no file contents — the sha256 block hashes and line ranges live in the agent
  log and the audit report, never here.
  */
  | "merge:content-provenance-violation"
  // FNXC:MergerUnification 2026-08-09-12:04: Legacy-only audit events emitted
  // exclusively by soft-deprecated aiMergeTask, never by production runAiMerge.
  | "merge:auto-prerebase:applied"
  | "merge:auto-prerebase:skipped"
  | "merge:auto-prerebase:failed"
  | "merge:layer3:foreign-file-skipped"
  | "merge:layer3:scope-override-bypass"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   file: string;
   *   attribution: "trailer" | "subject-prefix" | "bracketed-prefix" | "own-mention";
   *   commits: string[];   // the own-commit SHAs touching `file` in the merge range
   * }
   * ```
   * Emitted once per ACCEPTED widening — a refused candidate emits no row of this type, so every value
   * of `attribution` here names an OWN commit and reports what was actually observed. RUFU-669 adds
   * `own-mention` (a mid-subject id the pre-canonical classifier in this gate answered as foreign) and
   * fixes the collapse of disagreeing sources, which used to report a literal `"trailer"` nobody had
   * seen. The key set is unchanged: `{ taskId, file, attribution, commits }`.
   */
  | "merge:scope:auto-widen"
  | "merge:ai-clean-room"
  | "merge:ai-no-branch"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   tipSha: string;
   *   reason: "branch-truly-empty" | "merge-agent-no-squash";
   * }
   * ```
   *
   * FNXC:EmptyLandEvidence 2026-10-15-11:49 (RUFU-293 acceptance 4c):
   * `reason` is the closed arm vocabulary. `branch-truly-empty` is the pre-clean-room short-circuit
   * (zero commits ahead of the integration tip with no durable review blockers); `merge-agent-no-squash`
   * is the post-merge arm where the branch WAS ahead but the merge agent produced no squash. The second
   * arm is the one that can carry an unapplied contribution, which is why the RUFU-293 evidence gate
   * re-proves the empty premise at `runAiMerge`'s `outcome === "empty"` handler before any finalize
   * wording is written. Neither arm's row asserts anything about the branch's content — that finding
   * belongs to `task:empty-land-contradiction-detected`.
   */
  | "merge:ai-empty"
  | "merge:ai-review-verdict"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   priorTipSha: string;
   *   liveTipSha: string;
   *   rebuildCount: number;
   *   reason: "tip-advanced" | "ceiling-reached";
   *   outcome: "episode-carried" | "parked";
   * }
   * ```
   *
   * FNXC:AIMergeTipAdvance 2026-11-21-16:15 (RUFU-1100):
   * One row per ACCEPTED rebuild caused ONLY by the integration tip advancing, written after the
   * durable carry is accepted so the counter increment is itself the dedupe witness. Before this event
   * the whole livelock left exactly one log line per cycle and no audit row at all, so 40 passes were
   * indistinguishable from a slow merge. The two tip SHAs are content-addressed identifiers, not text:
   * the reconcile sentence, findings, and diffs never enter a row. `reason`/`outcome` are closed sets:
   * `tip-advanced` + `episode-carried` is a tolerated rebuild, `ceiling-reached` + `parked` is the
   * bounded stop. This member is DELIBERATELY outside the curated `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`
   * catalogue and is documented as prose in `docs/run-audit.md` (precedent:
   * `self-healing/sweep-failure-audit.ts` and the RUFU-462 heap-ceiling row), because the catalogue is
   * locked table-for-table against that document's delivery-pipeline table and this is a merge-window
   * diagnostic, not a delivery-pipeline stage.
   */
  | "merge:ai-tip-advance-rebuild"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   priorTipSha?: string;
   *   liveTipSha: string;
   *   rebuildCount: number;
   *   reason: "overlap-empty" | "overlap-nonempty" | "upstream-unreadable" | "candidate-unreadable"
   *     | "missing-prior-pair" | "replay-conflict" | "replay-empty" | "patch-id-mismatch"
   *     | "fidelity-unmeasurable";
   *   outcome: "reapplied" | "full-rebuild";
   *   overlapFileCount?: number;
   * }
   * ```
   *
   * FNXC:AIMergeTipAdvance 2026-12-12-21:56 (RUFU-1403):
   * One row per cheap tip-advance rebuild DECISION. The sibling `merge:ai-tip-advance-rebuild` row
   * counts the rebuild; this row names what the rebuild COST: `reapplied` is a git-level re-application
   * that skipped the merge-agent pass (the full pipeline's price), `full-rebuild` is the named refusal
   * that paid it. A silent skip is forbidden by the card's contract, so every attempt — granted or
   * refused — lands here, and the granted outcome additionally writes one History sentence on the card.
   * ids/counts/fixed enums only: the tip SHAs are content-addressed identifiers, file NAMES never enter
   * the row (only the bounded overlap count), and no diff, path, or conflict prose is representable.
   * Like its sibling this member is deliberately outside the curated `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`
   * catalogue and is documented as prose in `docs/run-audit.md`.
   */
  | "merge:ai-cheap-rebuild"
  | "merge:ai-review-blocked"
  | "merge:ai-review-landed-with-concerns"
  | "merge:ai-local-sync"
  | "merge:ai-landed"
  | "merge:ai-deps-sync"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   mergeRoot: string;
   *   phase: "git-remove" | "fs-rm";
   *   success: boolean;
   *   error?: string;
   *   code?: string;
   * }
   * ```
   */
  | "merge:ai-worktree-cleanup"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   path: string;
   *   success: boolean;
   *   reason?: "stale" | "active-session" | "git-remove-failed" | "fs-rm-failed" | "not-directory" | "stat-failed"
   *     // RUFU-290 registration-driven leg (see worktree-nested-registrations.ts):
   *     | "nested-registration"          // reaped a registration nested inside a clean-room tree
   *     | "outside-containment"          // registration found under `.ai-merge` but outside every scratch authority
   *     | "registration-residue-pruned"  // directory already gone; `git worktree prune` cleared the record
   *     // RUFU-544: values listed because a sweep emits them, so a query can name them:
   *     | "young"                        // nested leg: entry under the reap floor. There is no aggregate row
   *                                      // for age (see `worktree:merge-temp-nested-deferred`), so this per-path
   *                                      // row is the only trace a sub-age child was seen at all.
   *     | "resume-reserved"              // nested leg: a CLI session can resume this worktree, so it is not garbage.
   *                                      // Emitted by the scratch-sweep lane ONLY — the landing lane passes no
   *                                      // resume predicate (see `cleanupRegistrationsUnderRemovedWorktree`).
   *     | "done-task-stale"              // enumeration half: removed on the post-completion grace floor
   *     | "deleted-task"                 // enumeration half: removed on the early floor because the named card is gone
   *     | "lookup-error"                 // enumeration half: the task lookup threw, the conservative floor applied,
   *                                      // and the entry was then removed (a lookup error alone writes no row —
   *                                      // the reason rides the removal row it ended up on)
   *     | "git-prune-failed"             // enumeration half: the trailing `git worktree prune` itself threw
   *   error?: string;
   * }
   * ```
   * Every value above is written by a named site in `self-healing.ts`: the enumeration half composes
   * `reason` from its `cleanupReason` selector (`stale` / `done-task-stale` / `deleted-task` /
   * `lookup-error`) plus its per-guard values, and the nested leg forwards the decision's own verdict
   * (`nested-registration`, `git-remove-failed`, or its `deferredReason`: `young` / `active-session` /
   * `resume-reserved`).
   *
   * FNXC:RunAudit 2026-11-24-21:59 (RUFU-544):
   * This union was completed from measurement, not from the code's imagination: a throwaway real-git
   * pass produced `young`, `done-task-stale` and `deleted-task` rows that this comment had never
   * declared, so an operator could query a real value only by guessing it. The same card removed the
   * mirror-image defect from the sibling row below. Every value here must stay tied to an emitting
   * path — a documented value no emitter writes is a query that silently returns nothing, and an
   * emitted value missing here is a query nobody knows to run.
   */
  | "worktree:tempdir-sweep"
  /**
   * RUFU-290: aggregate counters for the registration-driven nested pass. Metadata shape:
   * ```ts
   * {
   *   authority: "clean-room-root" | "tmpdir" | "task-worktree";
   *   foundCount: number;
   *   removedCount: number;
   *   failedCount: number;
   * }
   * ```
   * Emitted through the bounded best-effort seam, so an absent, throwing, or hanging sink cannot
   * change what was reaped. Paths live only on the per-path `worktree:tempdir-sweep` rows.
   *
   * This row has NO `outcome` field and never has (RUFU-544), and it is written only when something
   * was actually removed or attempted and failed (`removedCount > 0 || failedCount > 0`). Deferrals are
   * never reported here — they are their own `worktree:merge-temp-nested-deferred` row — so a query for
   * an outcome value on this event is always empty by construction, not because nothing was deferred.
   *
   * FNXC:RunAudit 2026-11-24-21:59 (RUFU-544):
   * RUFU-290's code review left this row with an `outcome: removed | partial | failed | deferred`
   * vocabulary. The provenance trace settles what shipped: `git log -S` finds no commit on any ref —
   * in `run-audit.ts` or in `docs/run-audit.md` — that ever wrote that union, and the landing blob
   * `de320c35bf` already carried the counter-only shape quoted above. The finding was real about the
   * review-era tree and void about the product, so the fix is this sentence rather than a deletion.
   * The rejected alternative — emitting `outcome: "deferred"` here when a pass deferred without writing
   * a deferred row — was rejected because the only deferrals that reach that branch are sub-age ones,
   * whose silence is the deliberate design recorded on the row below, and because it would redefine a
   * removal row to sometimes mean "nothing removed" for the queries that already read it.
   */
  | "worktree:merge-temp-nested-removed"
  /**
   * RUFU-290: a nested scratch registration was found but deliberately left in place. Metadata shape:
   * ```ts
   * {
   *   authority: "clean-room-root" | "tmpdir" | "task-worktree";
   *   deferredCount: number;
   *   deferredReason: "active-session" | "resume-reserved";
   * }
   * ```
   * Sub-age entries are counted, not announced: one row per pass per fresh worktree would be noise,
   * and the enumeration sweep stays silent for the same class. That silence is exactly this aggregate
   * row — a sub-age child still gets its per-path `worktree:tempdir-sweep` row (`reason: "young"`), so
   * "not announced" never means "untraceable".
   *
   * `resume-reserved` is emitted by the scratch-sweep lane alone: `sweepNestedTempRegistrations` is the
   * only caller that supplies a resume-reservation predicate, so a `task-worktree`-attributed deferred
   * row is always `active-session`.
   */
  | "worktree:merge-temp-nested-deferred"
  /**
   * RUFU-290: one pass over the worktree registrations left behind by a landing that removed its task
   * worktree. A forced parent removal deletes the parent tree recursively without deregistering a nested
   * child, so this is the only row that can show a landed card still leaking registrations. Metadata shape:
   * ```ts
   * {
   *   foundCount: number;
   *   removedCount: number;
   *   residuePrunedCount: number;
   *   residueRemainingCount: number;
   *   failedCount: number;
   *   deferredCount: number;
   *   deferredReason?: "active-session";
   *   outcome: "cleared" | "partial" | "deferred";
   * }
   * ```
   * `residuePrunedCount` counts records whose directory already vanished with the parent and that prune
   * then cleared, and `residueRemainingCount` is what the re-read still finds. Nested cleanup never
   * changes the merge outcome, so a non-`cleared` outcome means a leak an operator can act on, not a
   * failed landing. Paths, branch names, and error text are never recorded.
   *
   * This is the ONLY RUFU-290 row carrying an `outcome` at all, and therefore the only one an operator
   * can query `outcome = 'deferred'` against (RUFU-544): the aggregate
   * `worktree:merge-temp-nested-removed` row is counter-only, so the same query there is empty by
   * construction rather than empty because nothing was deferred.
   */
  | "worktree:post-landing-nested-registration"
  | "merge:reuse-handoff-acquired"
  | "merge:reuse-handoff-refused"
  | "merge:reuse-handoff-released"
  | "merge:reuse-handoff-deferred-to-worktrunk"
  | "merge:reuse-handoff-autostash"
  | "merge:cwd-integration-fallback-removed"
  | "merge:reuse-fallback-new-worktree"
  | "merge:reuse-fallback-pruned-stale-registration"
  | "merge:reuse-fallback-reused-existing-registration"
  | "merge:reuse-worktree-fresh-acquire"
  | "merge:reuse-worktree-fresh-acquired"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   integrationBranch: string;
   *   integrationMode: "reuse-task-worktree" | "cwd-integration";
   *   integrationRootDir: string;
   *   taskWorktreePath: string | null;
   *   userCheckout: {
   *     worktreePath: string;
   *     dirty: boolean;
   *     untrackedCount: number;
   *     dirtyPathSample: string[];
   *   } | null;
   *   dirtyFingerprint: string | null;
   * }
   * ```
   */
  | "merge:integration-worktree-state"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   integrationBranch: string;
   *   refusedGate: string;
   *   refusedReason: string;
   *   requestedMode: "reuse-task-worktree" | "cwd-integration";
   *   taskWorktreePath: string | null;
   *   parkOutcome: "in-review-failed";
   * }
   * ```
   */
  | "merge:cwd-integration-fallback-refused"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   integrationBranch: string;
   *   refName: string;
   *   fromSha: string | null;
   *   toSha: string;
   *   advanceMode: "merge-ff-only" | "fast-forward" | "non-fast-forward" | "update-ref" | "not-attempted";
   *   worktreePath?: string;
   *   aiResolved?: boolean;
   *   succeeded: boolean;
   *   error?: string;
   * }
   * ```
   *
   * `advanceMode` names the lane that ran: `merge-ff-only` when a worktree owns the branch, so ref,
   * HEAD, index and working tree moved together there; `update-ref` for the checked-out-nowhere
   * compare-and-swap; `not-attempted` when the landing guard refused before any ref moved. One
   * codepath backs every landing: `merger-ref-update-advance.ts` (STAS-292).
   */
  | "merge:integration-ref-advance"
  /**
   * RUFU-662: the landing guard refused because the checkout that owns the integration branch carries
   * abandoned staging, which refuses EVERY later merge in that project. One row per merge attempt that
   * hit the guard (never deduped); the card History line is the windowed-deduped half.
   *
   * Metadata shape — five keys, ids/counts/enums only:
   * ```ts
   * {
   *   taskId: string;
   *   worktreePath: string;               // the checkout at fault, never a staged file's path
   *   stagedFileCount: number;
   *   driftSign: "rewinds-durable-content" | "carries-new-work" | "mixed"
   *            | "content-neutral" | "unmeasurable";
   *   outcome: "surfaced" | "suppressed-duplicate";   // did this attempt add the History line
   * }
   * ```
   *
   * Staged file names, staged paths, diff text, line totals, `headTree`/`indexTree`, and the refusal
   * sentence never enter this row: the refusal that already carries them is on the card. Documented as
   * prose in `docs/run-audit.md`, deliberately outside the curated delivery-pipeline catalogue.
   *
   * Producer: `merge/landing-index-drift.ts` through `emitBoundedRunAudit`, domain `git` (RUFU-430 —
   * an out-of-enum domain silently destroyed every row of an event).
   */
  | "merge:landing-index-drift"
  /**
   * HISTORICAL — no producer since STAS-292 (FNXC:LandingAdvance 2026-10-11). The auto-sync hook was
   * deleted because it was a second refresh codepath that ran only AFTER the ref had already moved
   * outside the owning checkout, which is exactly what left that checkout's index rewound. Landing now
   * refreshes the owning worktree itself or refuses loudly. The event type and the dashboard's
   * `autoSyncOutcome` readers stay so already-stored events keep rendering; nothing writes new ones.
   *
   * Emitted by the retired auto-sync hook for each other
   * worktree it attempts to fast-forward (typically the user's project-root
   * checkout). Records the per-worktree outcome of the
   * `mergeAdvanceAutoSync` pipeline (`stash → ff → pop`, or pure `ff-only`).
   * Per-worktree `pull:fast-forward`, `stash:push`, `stash:pop`, and
   * `stash:pop-conflict` events are still emitted in addition, with
   * `metadata.autoSync = true` so downstream consumers can attribute them.
   *
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   integrationBranch: string;
   *   mode: "ff-only" | "stash-and-ff";
   *   newSha?: string;
   *   worktreePath?: string;
   *   outcome:
   *     | "clean-sync"                  // worktree was clean against previousSha; reset --hard HEAD snapped it forward
   *     | "synced-with-edits-restored"  // real edits captured as patch, snapped to HEAD, patch re-applied cleanly
   *     | "synced-with-pop-conflict"    // patch failed to reapply OR untracked file collided with newly-tracked path
   *     | "skipped-dirty"               // ff-only mode + real edits → no-op (banner surfaces for manual handling)
   *     | "skipped-not-on-branch"       // worktree's HEAD is on a different branch than integrationBranch
   *     | "skipped-head-not-at-new-sha" // concurrent advance moved HEAD past newSha between guard and reset
   *     | "failed"                      // git command exited non-zero; see stage + error
   *     | "enumeration-failed"          // `git worktree list --porcelain` failed in the project root
   *     | "exception";                  // syncWorktreeToHead threw outside its own try/catch
   *   stashedFiles?: string[];          // tracked-file edits captured into patchPath
   *   patchPath?: string;               // /tmp/fusion-worktree-sync-<id>/edits.patch (preserved when outcome surfaces a conflict)
   *   conflictedFiles?: string[];       // paths git apply --3way couldn't reconcile; falls back to patch-header parsing when the index has no unmerged entries
   *   untrackedRestored?: string[];     // untracked files copied back into the worktree after the snap
   *   untrackedSkippedAsTracked?: string[]; // untracked files whose paths collided with newly-tracked files at HEAD; left in the stage dir
   *   stage?: "snapshot" | "reset" | "apply" | "untracked-restore"; // only on outcome === "failed"
   *   error?: string;
   * }
   * ```
   *
   * Per-step `pull:fast-forward`, `stash:push`, `stash:pop`, and
   * `stash:pop-conflict` events that flow through the merger's auditor as
   * part of this auto-sync carry `metadata.autoSync = true` so consumers can
   * filter them apart from user-triggered git operations.
   */
  | "merge:auto-sync"
  /**
   * Emitted when contamination recovery detects a foreign commit attributable
   * to a `done` task that is not reachable from the integration branch — an
   * orphan produced by a pre-fix non-FF ref advance. `merger:orphan-rehome-ff`
   * fires after a successful fast-forward rehome; `merger:orphan-rehome-refused`
   * fires when the orphan diverges from the integration tip and would require
   * a cherry-pick (refused as too high-blast-radius for automated recovery).
   *
   * Metadata shape:
   * ```ts
   * {
   *   taskId: string;
   *   integrationBranch: string;
   *   orphanSha: string;
   *   integrationTipSha?: string;
   *   previousTipSha?: string;
   *   newTipSha?: string;
   *   reason?: "non-fast-forward";
   *   cherryPickHint?: string;
   * }
   * ```
   */
  | "merger:orphan-rehome-ff"
  | "merger:orphan-rehome-refused"
  | "merge:audit-failure"
  | "branch:auto-reclaim"
  | "branch:auto-canonicalize-case"
  | "branch:stale-active-reclaim"
  | "branch:stale-active-reclaim-deferred"
  | "branch:orphan-prune"
  // reserved; refusal currently thrown pre-audit
  | "project:bootstrap-refused-linked-worktree"
  /**
   * FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
   * One row per actual engine start of a project stored as `child-process` on a host that cannot honor it.
   * `central.projects.isolation_mode` accepts the value everywhere, but only `ProjectManager.addRuntime()`
   * builds a `ChildProcessRuntime`, and it runs exclusively under `HybridExecutor`, which the gate refuses
   * on a local-only single-node install. Before this row the switch produced no process, no log line, and
   * no error, so an operator who changed the mode had no evidence either way. Emitted by
   * `ProjectEngineManager.createAndStart()` through the bounded engine seam, never awaited before the
   * start: telemetry must not gate a boot. One row per start, never per 30 s reconciliation tick.
   *
   * FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0: "cannot honor" is measured, not read
   * off the row. The start asks `shouldUseHybridExecutor` — the same predicate `serve.ts` / `daemon.ts` /
   * `dashboard.ts` consult before constructing an executor — and writes nothing when it reports `enabled`,
   * because on that host `HybridExecutor` is building this project's `ChildProcessRuntime` as the sentence
   * would be spoken, and a false row would leave this event unable to distinguish "not applied" from
   * "applied". A probe that cannot answer resolves to `enabled: false` (the gate's own `central-unavailable`
   * direction), so an unreadable registry keeps the row rather than restoring the silence.
   *
   * Deliberately absent from `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS` and from the `docs/run-audit.md` table:
   * it is a boot-time host-capability advisory, not a delivery-pipeline event, and that catalogue is locked
   * table-for-table against the doc by `run-audit-catalogue.test.ts`. It is documented in that doc as prose
   * ("The isolation-mode refusal a boot used to swallow"), the placement every other out-of-catalogue boot
   * advisory uses.
   *
   * Metadata shape (ids/enums only; no prose, paths, gate reason, or error text — the gate's own reason token
   * rides the HTTP refusal bodies as `gateReason` and never enters this row):
   * ```ts
   * {
   *   projectId: string;
   *   projectName: string | null;
   *   requestedIsolationMode: "child-process";
   *   effectiveIsolationMode: "in-process";
   *   reason: "host-cannot-honor-child-process";
   * }
   * ```
   */
  | "project:isolation-mode-refused"
  | "branch:reanchor"
  | "branch:attribution-anomaly"
  | "branch:auto-reattach-authoritative"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId?: string;
   *   worktreePath: string;
   *   stashSha: string;
   *   stashLabel: string;
   *   untrackedIncluded: true;
   * }
   * ```
   */
  | "stash:push"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId?: string;
   *   worktreePath: string;
   *   stashSha: string;
   *   stashLabel: string;
   *   manualResolution?: boolean;
   * }
   * ```
   */
  | "stash:pop"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId?: string;
   *   worktreePath: string;
   *   integrationBranch: string;
   *   remote?: string;
   *   fromSha: string;
   *   toSha: string;
   *   durationMs: number;
   *   succeeded: boolean;
   *   error?: string;
   *   behind?: number;
   *   ahead?: number;
   * }
   * ```
   */
  | "pull:fast-forward"
  /**
   * `push:origin` is polymorphic — two producers emit it with different shapes:
   *
   * 1. Dashboard Smart Push (interactive):
   * ```ts
   * {
   *   integrationBranch: string;
   *   remote: "origin";
   *   localSha: string;
   *   remoteSha: string | null;
   *   aheadCount: number;
   *   behindCount: number;
   *   forceWithLease: boolean;
   *   outcome: "ok" | "rejected-non-ff" | "rejected-other" | "no-upstream" | "no-remote" | "merge-locked" | "failed";
   *   stderrPreview?: string;
   *   durationMs: number;
   * }
   * ```
   *
   * 2. Automated post-merge push (merger-ai.ts pushAfterMergeToRemote):
   * ```ts
   * {
   *   integrationBranch: string;
   *   remote: string | null;   // the target ACTUALLY offered; null when nothing was offered
   *   remoteConfigured: string; // the configured publish remote, or the literal "unset"
   *   targetBranch?: string;   // omitted on the shutdown-abort path
   *   refAdvanced?: boolean;   // divergence rebase rewrote the landed squash
   *   outcome: "success" | "refused" | "failed" | "aborted";
   *   reason?: "publish-remote-unset"; // present on "refused"
   *   stderrPreview?: string;  // present on "failed"
   * }
   * ```
   * `outcome: "aborted"` (Tchori-Labs/Fusion#5) marks a shutdown signal after
   * finalization: the merge stays landed and its divergence recovery branch is
   * retained (see `push:recovery-branch`), but the target push did not complete.
   *
   * FNXC:MergePush 2026-11-08-17:55 (RUFU-366):
   * `remote` used to be filled from `settings.pushRemote ?? "origin"`, so the row said `origin` whether
   * an operator chose that remote or nothing was configured at all — the record could not distinguish
   * intent from a missing setting, and a missing setting meant a real push to a server nobody picked.
   * `remote` is now the resolved target (null on refusal) and `remoteConfigured` records what
   * configuration named, so the two questions "which server did this touch" and "did an operator choose
   * it" are answered separately. `outcome: "refused"` + `reason: "publish-remote-unset"` is a
   * configuration refusal that ran ZERO git commands, not a transport failure; the merge still
   * finalizes. The EVENT NAME `push:origin` is deliberately retained — it is the query key every
   * existing operator query, dashboard surface, and doc uses, and renaming it would break historical
   * continuity for a naming purity gain. The name describes the lane, not the target.
   */
  | "push:origin"
  /*
   * FNXC:MergePush 2026-07-22-18:55:
   * Tchori-Labs/Fusion#5 records the best-effort lifecycle of the remote pre-rebase safety ref. Metadata is ids/outcomes-only: `{ taskId, remote, recoveryBranch, sha, outcome }`, where outcome is `success`, `failed`, `deleted`, or `delete-failed`.
   */
  | "push:recovery-branch"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   taskId?: string;
   *   worktreePath: string;
   *   stashSha: string;
   *   stashLabel: string;
   *   conflictedFiles: string[];
   *   autostashOutcome: "conflict-needs-manual" | "failed";
   *   advice?: string;
   * }
   * ```
   */
  | "stash:pop-conflict";

/*
FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
Closed `source` vocabulary for the EXISTING `worktree:pin-rederived` event. The event already means
"acquisition corrects a persisted cache that disagrees with the derived path", so a project-path
migration repair adds NO new mutationType and NO docs/run-audit.md table row — only this new closed
source value:
- `"acquire"` — the singular pinned-worktree pointer repair in `acquireTaskWorktree` (pre-existing).
- `"workspace-member-acquire"` — a workspace MEMBER entry whose persisted path sat outside the current
  project root and was re-derived by `acquireWorkspaceRepoWorktree` (RUFU-569). Its row carries only
  `{ taskId, source }`: no paths in the row (the old and derived paths live on the task log), no extra
  metadata keys.
*/
export const WORKTREE_PIN_REDERIVED_SOURCES = ["acquire", "workspace-member-acquire"] as const;
export type WorktreePinRederivedSource = (typeof WORKTREE_PIN_REDERIVED_SOURCES)[number];

// ── Database mutation types ────────────────────────────────────────────────────

export type DatabaseMutationType =
  | "task:create"
  | "task:update"
  | "task:move"
  /*
  FNXC:AgentTextCharsetAudit 2026-12-09-01:11 (RUFU-886):
  The PROMPT.md write lane (fn_task_prompt_write) is the ONE guarded agent-text surface that SAVES instead
  of refusing: a refusing guard there dead-locks any card whose stored description carries disallowed code
  points, because the plan contract requires the planner to preserve that text verbatim. So the content
  persists, the tool response appends a WARNING naming every offending code point, and this row makes the
  retained text queryable instead of silent. Emitted from agent-tools.ts through emitBoundedRunAudit (the
  FN-9175 bounded seam, never a direct recordRunAuditEvent), so a dead or hanging audit sink cannot alter
  the published plan.

  Metadata key set, exactly as the emit site writes it:
    { source: "fn_task_prompt_write", field: "content",
      disallowedCodePointCount: number, disallowedCodePoints: string[] (capped at 20), persisted: true }
  Code points are recorded ONLY as `U+XXXX` notation - never the raw characters, which would put the
  contamination back in front of the operator who has to read the row.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue: this is plan-authoring telemetry with no
  delivery surface, and the catalogue is locked table-for-table against docs/run-audit.md by
  run-audit-catalogue.test.ts. It is documented as prose there instead, and pinned by
  __tests__/agent-text-charset-audit-contract.test.ts so the union, the doc, the catalogue exclusion, and
  the emit seam cannot drift apart.
  */
  | "task:agent-text-charset-warned"
  | "task:log-entry"
  | "task:comment:add"
  | "task:steering-comment:add"
  | "task:assign"
  | "task:checkout"
  /*
  FNXC:EventDrivenDispatch 2026-09-18-00:40:
  FN-519. Metadata: { taskId?, nodeId?, wakeOrigin, phase, outcome, observedMs?, reasonCode? } — ids,
  bounded enums, and one duration only. `wakeOrigin` names WHAT woke the lane (local publication,
  remote notification, capacity release, owner cleanup, catch-up read, periodic backstop) and
  `outcome` says whether the pass reached a claim or was refused, with `reasonCode` naming a refusal
  from a fixed set. Purpose: before this event, "why did this card sit queued?" was unanswerable
  after the fact — the binding gate lived only in a log line persisted nowhere — and the answer must
  distinguish an added wait from a real gate, necessary I/O, and provider latency.

  Deliberately EXCLUDED: prompts, titles, task content, reviewer prose, error text, blocker prose,
  connection URLs, and secrets. `observedMs` is a wall-clock observation within ONE process; it is
  never a duration computed between two unsynchronized clocks.

  Emitted through `emitBoundedRunAudit` and never awaited before a claim or a handoff: a stalled
  telemetry sink must not be able to delay the dispatch it describes.
  */
  | "task:dispatch-latency-observed"
  /* FNXC:ExternalBlock 2026-08-28-04:08: external-block telemetry contains ids and fixed classifications only; raw obstacle prose stays on the task. */
  | "task:external-block-parked"
  | "task:external-block-cleared"
  /** Metadata: { taskId, column, trigger, outcome, completedStepCount } */
  | "task:step-session-abort-contained"
  /*
  FNXC:ReviewGateImplementationAdmission 2026-12-10-00:50 (RUFU-905):
  One bounded row per withheld pre-merge content-review dispatch: the card's step-execute ledger still
  has a non-terminal expected instance, so the reviewer was never called and no approving row was
  written. Metadata is ids/counts/fixed outcome only (`taskId`, `workflowStepId`, `missingInstanceCount`,
  capped `missingInstanceIds`, `outcome: "withheld"`); never reason prose, review content, or step titles.
  Emitted through `emitBoundedRunAudit` (FN-9175 bounded seam): an absent, throwing, rejecting, or
  hanging sink cannot alter the withhold, the History line, or the traversal. Deliberately OUTSIDE the
  curated delivery-pipeline catalogue — documented as prose in docs/run-audit.md, not as a table row.
  */
  | "task:review-gate-withheld"
  /*
  FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
  One row per witnessed no-usable-model lane outage: the reviewer lane's escalation seam (source
  "reviewer-escalation") and the dispatch sweep's deduped backoff deferral (source
  "dispatch-sweep-deferral"). The cause is infrastructure — every candidate model answered the same 400
  "Model is unavailable" — and this class exists so the class is COUNTABLE: one outage episode is one row,
  not an unbounded log population.

  Metadata is ids/counts/fixed enums ONLY: `taskId`, `source` (the two-value closed enum above), `outcome`
  (`escalated` for the reviewer escalation, `deferred` for the sweep deferral), optional `reviewerAgentId`,
  optional `witness` (`recorded` | `absent` — a missing ledger row is the honest absence the sweep's
  never-dispatched path owns), `witnessedAttempts` (count of terminal witnessed rows at emit time), and
  optional `backoffMs` (the sweep's current backoff horizon). Model identifiers, provider prose, the cause
  sentence, and prompt text NEVER enter the row (FN-7998 / FN-9175 convention).

  Emitted through `emitBoundedRunAudit` only: an absent, throwing, rejecting, or hanging sink cannot alter
  the escalation, the exemption, the backoff, or the review outcome. Deliberately OUTSIDE the curated
  delivery-pipeline catalogue — documented as prose in docs/run-audit.md, not as a table row, so
  run-audit-catalogue.test.ts stays green table-for-table.
  */
  | "task:review-no-usable-model"
  /** Metadata: { taskId, blockerTaskIds, episodeCount, commonFileCount, decision, freshness } — paths and prose stay in the transactional receipt. */
  | "task:overlap-wait-released"
  /*
  FNXC:OverlapWaitSynchronization 2026-09-15-19:20:
  FN-429. Metadata: { taskId, blockerTaskId, repository, fromSha, toSha, proof, episodeCount } — a delivered
  predecessor commit rewritten by an integration-branch rebase was proven equivalent to a commit the execution
  checkout does contain. Ids and fixed outcomes only: paths, diffs, and summaries stay in the receipt.
  */
  | "task:overlap-delivery-reconciled"
  /*
  FNXC:OverlapAcquisitionPark 2026-11-04-01:25 (RUFU-373):
  Metadata: { taskId, nodeId?, reason, missingEvidence, episodeIds[], blockerTaskIds[], repositories[],
  episodeCount, strikeBudgetConsumed, registrationRelease } — one bounded record that worktree acquisition
  refused to start execution because a file-scope predecessor had not delivered, and the proof-gated verdict
  on releasing the registration that refusal used to leak. Ids, counts and fixed enums only: the refusal
  sentence, delivered paths, diffs and reviewer prose never enter run-audit.

  FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
  The row gains `registrationReleaseCode`, present ONLY when a release was attempted and FAILED
  (`registrationRelease: "failed"`). It is derived from the thrown error's class and shape, never its
  message text, from the closed vocabulary: `worktrunk-operation-failed`, `worktrunk-binary-missing`,
  `worktrunk-timeout`, `worktrunk-sync-conflict`, `worktrunk-unsupported-operation` (the
  `WorktrunkOperationError` code domain), `checkout-path-missing` (ENOENT), `checkout-path-denied`
  (EACCES/EPERM), `settings-read-failed`, `pointer-clear-failed`, `release-raised` (escaped the
  classifier), `unknown`. `preserved` and every `refused-*` / `retained-wip-lease` verdict grow no code
  key — the absence IS the "not applicable" answer. The underlying error text stays on the card's
  History line and the daemon log; the card face carries one sentence naming the code.
  */
  | "task:overlap-acquisition-parked"
  /** Metadata: { taskId, artifactKeys, owner, source, action, attempt, maxAttempts, nodeId? } */
  | "task:required-artifact-missing"
  /*
  FNXC:WakeDeltaPhantomIds 2026-11-05-07:18 (RUFU-455):
  A heartbeat was about to publish an assigned-task row that the authoritative by-id lookup
  (`getTask` -> `TaskNotFoundError`) cannot resolve, so the guard withheld it from the wake payload, the
  wake gate, and the persisted `wakeCursor`. Measured 2026-09-30 (run `run-d5f354ac`, `agent-5683bf15`):
  two such ids were named to the agent as `ready_todo (tier 1)` assignments with an owner, and an
  operator issued a routing command against a third — before it existed. This row is the operator's
  answer to "which id, which agent, why withheld, and which store binding refused it".

  Metadata: { taskId, agentId, outcome, source, withheldCount, storeBound }.
  `outcome` is the closed two-value enum `absent` | `tombstone` — the only two a presence read can
  produce. There is deliberately NO `scope-mismatch` value: `Task` carries no project identity, so no
  predicate can distinguish "foreign project's row" from "no row under this binding", and a value that
  no test can produce from real rows would be a claim rather than a measurement. `storeBound` (whether
  the emitting store's data layer was project-bound) is what lets an operator read those two causes
  apart honestly: `false` names the binding, `true` names a read-shape/cache/timing divergence.
  Withheld payload text, owner prose, steering text, and error strings never enter run-audit.
  */
  | "task:wake-delta-unresolvable-assignment"
  /*
  FNXC:ReviewConvergence 2026-08-22-16:17:
  FN-149 records review convergence as bounded best-effort telemetry. These events contain only
  task/gate identifiers, counts, and fixed outcomes; reviewer feedback and dispute rationale stay in task records.
  */
  | "task:review-finding-disputed"
  | "task:review-convergence-escalation"
  /** FNXC:ReviewVerdictNotes 2026-08-28-22:45: Records ids and fixed note-repair outcomes only; reviewer prose never enters run-audit. */
  | "task:review-notes-repaired"
  /** FNXC:ReviewVerdictAuthority 2026-09-03-05:40: Records ids, the fixed repair outcome, and an authored repaired verdict only; reviewer prose never enters run-audit. */
  | "task:review-verdict-repaired"
  /** FNXC:ReviewEmptyContent 2026-08-28-13:14: Records the ids-only terminal close for a provably empty Code Review input. */
  | "task:review-empty-content-parked"
  /*
  FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
  `task:review-input-base-drift` is written once per (card, gate, recorded/resolved base pair) episode
  when the base the merge door resolves for a head DIFFERS from the base frozen with its review approval
  (`reviewInputBaseSha`), or the recorded base no longer resolves. Metadata is ids/SHAs/fixed enums only:
  `taskId`, optional `workflowStepId`, `recordedBaseSha`, optional `resolvedBaseSha`, optional
  `resolvedProvenance` (the resolver's fixed enum), and `outcome` (`base-moved` |
  `recorded-base-unresolvable`). No diff, no file list, no error prose, no remote URL. Emitted through
  `emitBoundedRunAudit`, so an absent/throwing/rejecting/hanging/late-settling sink cannot change the
  door's answer, delay it, or wedge the card. Deliberately OUTSIDE the curated delivery-pipeline
  catalogue (same placement as RUFU-531's `task:review-verdict-recorded`), documented as prose in
  `docs/run-audit.md`.
  */
  | "task:review-input-base-drift"
  /*
  FNXC:HeartbeatReviewVerdict 2026-11-12-20:36 (RUFU-531):
  `task:review-verdict-recorded` is written once per heartbeat-lane verdict that actually persisted a
  pre-merge `code-review` row. Metadata is `taskId`, `reviewerAgentId`, `verdict`, the fixed
  `fingerprintState` enum (`fingerprint` / `empty` / `absent-revise`), and `ledgerClosed` - never the
  fingerprint digest, the summary sentence, findings, or an error string. Declared deliberately OUTSIDE the
  curated delivery-pipeline catalogue (the same placement as RUFU-279's `memory:*` trio and RUFU-462's
  `runtime:heap-ceiling`), and documented as prose in `docs/run-audit.md`.
  */
  | "task:review-verdict-recorded"
  /*
  FNXC:ReviewVerdictSurface 2026-11-28-07:05 (RUFU-1243):
  One row per review-lane wake whose `code-review` verdict surface was WITHHELD and whose class the classifier
  says must be named: metadata is `taskId`, `reviewerAgentId`, `withheldCode`, `ownerCode`, `attemptRound`, and
  `attemptRoundSource`. The withheld class and the owning lane are closed vocabularies from
  `review/review-verdict-surface.ts`; `attemptRound` is the reviewer-run ledger's own `reworkRound` - the attempt
  number the DISPATCH authority charged for this wake - so a burned attempt is attributable to the class that
  consumed it, which is what makes "why did attempts 1-3 produce no gate row?" a query instead of a total. It is
  `null` beside `attemptRoundSource: "row-only-fallback"` when no live ledger row proved a round; a round is
  never guessed as 1. The sentence an operator reads lives on the card's History, never here. Written only when
  the paired `logEntryOnce` History write actually appended, so the row count IS the number of announced episodes
  (at most four per card per `WEDGE_RENOTIFY_COOLDOWN_MS`), not the number of wakes.

  Purpose: before this, a withheld surface left nothing attributable. RUFU-657's owed-verdict class produced 26
  wakes on 2026-11-27 that each ended in a task document plus self-authored prose, so the three-attempt park at
  `DEFAULT_REVIEW_MAX_ATTEMPTS = 3` could not be traced to a cause from board state at all. The sibling
  `task:review-verdict-recorded` reports the surface being used; this pair reports it being declined, which is
  what makes the two branches of AC1 countable against each other.

  Declared deliberately OUTSIDE the curated delivery-pipeline catalogue, which `run-audit-catalogue.test.ts`
  locks table-for-table against `docs/run-audit.md`: a wake-side candidacy refusal is a tool-availability
  verdict, not a delivery-pipeline step. Documented as prose in `docs/run-audit.md`.
  */
  | "task:review-verdict-surface-withheld"
  /*
  FNXC:ReviewNothingToReview 2026-12-16-04:38 (RUFU-1263):
  One row per ANNOUNCED `nothing-to-review` withhold on the dispatch sweep's delivery arm: metadata is
  `taskId`, `deliveryCensus` (the closed `proven-zero`/`has-delivery`/`unknown` enum), `stepCensus` (the
  count of non-superseded step-result rows), optional `gateCount` and `branchPresence`, and `outcome`
  (`announced`). Ids/counts/fixed enums only: never diff text, git stderr, an error message, a branch tip
  sha, or reviewer prose. Written only when the paired `logEntryOnce` History write actually appended, so
  the row count IS the number of announced episodes (RUFU-382's marker rule), not the number of ticks.

  Purpose: before this, a card that delivered literally nothing (branch at the integration tip, zero own
  commits, zero recorded step results) answered every structural review question satisfactorily, so the
  review lane dispatched reviewer wakes for it again and again (measured: RUFU-1242, three reviewer sessions
  burned on 2026-11-30) and no board surface named the state. The row makes the population countable.

  Declared deliberately OUTSIDE the curated delivery-pipeline catalogue (the placement RUFU-1243's
  `task:review-verdict-surface-withheld` immediately above also uses); documented as prose in
  `docs/run-audit.md`, because the catalogue's parity test requires a docs TABLE row per catalogued event
  and this is a review-lane candidacy diagnostic, not delivery-pipeline telemetry.
  */
  | "task:review-nothing-to-review"
  | "task:review-arbitration"
  | "task:review-convergence-human-escalation"
  /*
  FNXC:ReviewLaneDeclineAttribution 2026-11-19-22:55 (RUFU-478):
  One row per project episode in which `ReviewDispatchSweep` had review-lane cards waiting and NO enabled
  reviewer to hand them to. The decline itself was already honest — `E4: no enabled reviewer agent exists` —
  but it existed only as a cooldown-limited `log.warn`, so after log rotation the question that started this
  card ("which of my projects can nobody review, and for how long?") had no answer and a configuration state
  was filed as a host-wide engine failure. Measured: 12 of 24 projects on the deployed node have no enabled
  reviewer, and 214 identical warn lines over ~7 hours carried no project id.

  Metadata is ids, counts and one fixed reason code: { reasonCode, enabledReviewerCount, waitingCount,
  candidateTaskIds } (ids capped at 20). `reasonCode` has exactly ONE live value, `no-enabled-reviewer` —
  `multiple-enabled-reviewers` was never emitted and is retired by RUFU-530's pool routing, which dispatches
  to every enabled reviewer, so a reader must not re-add it as a missing arm. Reviewer names, roster
  contents, warn sentences and error text never enter this row.

  Declared OUTSIDE the curated delivery-pipeline catalogue (the placement RUFU-531's
  `task:review-verdict-recorded`, RUFU-279's `memory:*` trio and RUFU-462's `runtime:heap-ceiling` also use);
  documented as prose in `docs/run-audit.md`, because the catalogue's parity test requires a docs TABLE row
  per catalogued event and this event is not delivery-pipeline telemetry.
  */
  | "task:review-dispatch-declined"
  /*
  FNXC:ReviewDispatchBudgetEpoch 2026-11-28-14:20 (RUFU-532 step 2):
  The two decisions `ReviewDispatchSweep` makes when a card's reviewer-attempt ledger is spent while the card
  still holds no verdict: the one bounded automatic epoch close (`-revived`) and the terminal refusal that follows
  once it is spent (`-exhausted`). Before them the exhausted state left no durable trace but a `log.warn`, while
  the park itself was unescapable — the only retire path was `dispatch()`'s supersession, unreachable from a
  parked card.

  Declared OUTSIDE the curated delivery-pipeline catalogue (the placement RUFU-478's `task:review-dispatch-declined`
  immediately above also uses); documented as prose in `docs/run-audit.md`, because the catalogue's parity test
  requires a docs TABLE row per catalogued event and these are review-lane diagnostics, not delivery telemetry.
  */
  | "task:review-dispatch-budget-revived"
  | "task:review-dispatch-budget-exhausted"
  /*
  FNXC:WorkflowStepTimeoutLane 2026-11-19-05:38 (RUFU-684):
  `task:workflow-step-timeout` is written once per PROMPT-MODE workflow-step session attempt that ran out
  of its per-attempt budget — the moment the engine disposes that session. Before it existed the class was
  recorded ONLY as a task-log line, and `tasks.log` is capped with the overflow deleted, so the question
  "how often does the review lane time out, and in which step?" was unanswerable after retention. Measured
  on this board: 456 retained timeout lines across the review/plan/verification lanes against ZERO durable
  rows, while 54 persisted gate episodes exceed one armed 900 s budget by wall time alone — a floor on the
  true rate, because a timed-out attempt that its secondary then rescued left nothing behind at all.

  Metadata is the closed set { taskId, lane, workflowStepId, attemptKind, budgetMs, phase, outcome }
  (+ `repoRelPath` on the per-repository workspace review path, which opens one session per repository and
  therefore legitimately emits several rows in one episode). `lane` is the shared vocabulary of
  `packages/core/src/workflows/workflow-step-timeout-lane.ts`, so this row, the budget decision, and
  `scripts/workflow-step-timeout-census.mjs` name the same population. `outcome` is fixed:
  `attempt-remaining` when the timed-out attempt was the primary (one of the two documented attempts is
  still unspent — it is NOT a promise that a second session was created, a graph cancellation can still
  intervene) and `budget-exhausted` when the timed-out attempt was already the secondary, i.e. the
  fail-closed two-attempt bound is spent. Prompt text, model output, review notes, findings, fingerprints,
  and the engine's own timeout sentence never enter the row.

  Declared deliberately OUTSIDE the curated `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS` catalogue, which
  `run-audit-catalogue.test.ts` locks table-for-table against `docs/run-audit.md` (the same placement as
  RUFU-531's `task:review-verdict-recorded`, RUFU-279's `memory:*` trio and RUFU-462's
  `runtime:heap-ceiling`); documented as prose in `docs/run-audit.md` instead. Emission is through
  `emitBoundedRunAudit` and is detached, so an absent, throwing, rejecting, hanging, or late-settling sink
  cannot alter the timeout disposition, the session disposal, or the secondary-attempt decision.
  */
  | "task:workflow-step-timeout"
  /**
   * Planning admission was withheld because no top-level slot was reservable.
   * Metadata: { blockedBy, maxConcurrent, claimed, projectRoom, eligibleCount, eligibleTaskIds,
   * processingCount, processingTaskIds, semaphoreActiveCount?, semaphoreLimit?,
   * semaphoreAvailableCount?, semaphoreWaitingCount? } — ids/counts/outcomes only.
   * Deduped on the gate signature, so a sustained stall emits one row, not one per poll.
   *
   * FNXC:ConcurrencyAdmission 2026-10-11-02:05 (RUFU-382):
   * The dedupe marker now proves an EMISSION, not just this row. It is assigned only after this event
   * lands AND every named eligible card carries its mirrored History line (written through
   * `logEntryOnce`, deduped per signature over RUFU-273's refresh floor), so a stalled write leaves the
   * marker unset and the next poll re-announces. Consequence, accepted deliberately: a card mirror that
   * keeps failing repeats this CENTRAL row once per poll — write amplification bounded by the failure, the
   * same shape as the audit-retry cost FN-8600 already accepted, and the cards themselves cannot be
   * spammed because their mirror is deduped by the store. Before this, the marker was assigned before the
   * mirrors were even started, so a card could carry nothing while the central row made the stall look
   * reported (RUFU-365: 45 rows over six hours, zero mirrored lines).
   */
  | "task:plan-admission-throttled"
  /*
  * FNXC:PlanReplanSessionBudget 2026-09-21-10:45 (RUFU-251):
  * One planner session was charged to, or refused by, the Plan Review replan budget.
  * Metadata: { taskId, revisionKey, attempt, cap, remaining, outcome } where outcome is the fixed
  * enum `consumed` | `exhausted` | `spec-complete-recycled`. Revision key, attempt, cap and
  * remaining are the shared budget ledger's own values; reviewer feedback, PROMPT.md content and
  * error prose are never recorded here.
  */
  | "task:plan-replan-session-failure-budget"
  /*
  FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
  The planner's own output was refused for the same reason over provably unchanged bytes, so the card
  parked at the second identical rejection instead of burning the filesystem-twin cadence and then the
  whole re-seed-cycle budget (RUFU-482: three identical refusals, three clean sessions, a failed badge
  naming only an on-disk edit, and no automated claimant). Deliberately OUTSIDE the curated
  delivery-pipeline catalogue — the same precedent as `task:planning-reseed-cycle` and
  `task:planning-admission-stalled` — so `docs/run-audit.md` documents it in prose and keeps it out of
  the tables locked to `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  Metadata is ids/counts/fixed enums only: `{ taskId, rejectionCount, outcome: "parked" }`. The
  diagnostic sentence, the spec fingerprint, and the rejected spec content never enter run-audit — they
  live on the card's History line and its episode, which is where an operator reads them.
  */
  | "task:deterministic-spec-rejection-parked"
  /*
  FNXC:SpecShapeRepair 2026-12-16-18:05 (RUFU-752):
  One row per spec-shape repair attempt at either seam, so a planning-lane duplicate-section repair
  is queryable and the card that keeps needing it is not an ordinary `failed` row. Deliberately
  OUTSIDE the curated delivery-pipeline catalogue — the same precedent as
  `task:deterministic-spec-rejection-parked` — so `docs/run-audit.md` documents it in prose and keeps
  it out of the tables locked to `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  Metadata is ids/counts/fixed enums only: `{ taskId, site: "finalization" | "lock-catch",
  outcome: "repaired" | "no-op" | "refused" | "write-failed", mergedSectionCount, mergedSectionNames
  (fixed section keys, capped), regionRebound, episodeCount }`. No spec text, no paths, no error
  strings — the merged section names are the lock's own fixed keys, and the operator's prose and the
  repaired document stay on the card.
  */
  | "task:planning-spec-shape-repaired"
  /*
  FNXC:DeterministicSpecRejection 2026-11-08-04:05 (RUFU-485):
  The owner half of the same park. `task:reconcile-deterministic-spec-rejection-parks` records the ONE
  re-admission a changed spec earns; `-no-action` records why a candidate was left parked, so "why is
  this card still failed?" is one query instead of a guess. Deliberately outside the curated
  delivery-pipeline catalogue, like the park row above. Metadata is ids/column/fixed enums only:
  `{ taskId, column, outcome, reason? }`. The on-disk fingerprint, the diagnostic sentence, and the spec
  content never enter run-audit - the fingerprint lives on the card's episode, where an operator reads
  it, and a digest in the audit store would still not tell anyone what changed.
  */
  | "task:reconcile-deterministic-spec-rejection-parks"
  | "task:reconcile-deterministic-spec-rejection-parks-no-action"
  /*
  FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
  The planning lane published the same oversized specification until it ran out of planner, not out of
  attempts. On RUFU-1044 the runtime refused `fn_task_prompt_write` 226 times in 13.5 hours because a
  59 973 B body cannot fit in one assistant message, and because the writer never ran there was no refusal
  reason, no budget charge, and no owner - the card was simply re-dispatched, while RUFU-402 waited on its
  file scope. This row is the pass that stopped the loop. Deliberately OUTSIDE the curated delivery-pipeline
  catalogue, the same precedent as `task:deterministic-spec-rejection-parked` and
  `task:merge-gate-reroute-budget-parked` - a loop-stop diagnostic, not a delivery stage - so
  `run-audit-catalogue.test.ts`'s table-for-table lock stays green.
  Metadata is ids/counts/digests/fixed enums only: { taskId, truncationCount, attemptLimit, specFingerprint,
  outcome: "parked" }. The runtime's sentence, the specification content, and any error prose never enter
  run-audit; the sentence stays on the card's agent log, which is where an operator reads it.
  */
  | "task:prompt-write-output-budget-parked"
  /*
  FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
  The owner half of that park. `task:reconcile-prompt-write-output-budget-parks` records the ONE re-admission
  a changed specification earns; `-no-action` records why a candidate was left parked, so "why is this card
  still failed and who is going to move it?" is one query instead of a guess. Same closed metadata as the
  deterministic owner pair: { taskId, column, truncationCount, withheldAgeMs, outcome }.
  */
  | "task:reconcile-prompt-write-output-budget-parks"
  | "task:reconcile-prompt-write-output-budget-parks-no-action"
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:35 (RUFU-1069):
  One planning-continuation dispatch pass examined due rows and dispatched none of them. Before this
  event existed that state was unanswerable without SQL: the operator boosted five cards, waited six
  minutes, watched eight unboosted cards get claimed, and the board carried no record that the five
  had been looked at at all, because four arms of `admitPlanningContinuation` answered "handled" while
  writing nothing. Deliberately OUTSIDE the curated delivery-pipeline catalogue, the same precedent as
  `task:planning-admission-stalled`, so `docs/run-audit.md` documents it in prose and
  `run-audit-catalogue.test.ts` stays locked table-for-table.
  Metadata is the closed counters object of `PlanningWindowOutcome`: `{ limit, examinedCount,
  dispatchedCount, capacityDeferredCount, plannerLiveDeferredCount, claimRefusedCount,
  supersededCount, inFlightLeakCount, pausedSkipCount, approvalSkipCount, orphanCount, throwCount,
  windowHeadTaskId, windowHeadItemId, dueSetTruncated, examinedTaskIds }`. It is emitted only when
  `examinedCount > 0 && dispatchedCount === 0`, at most once per `WINDOW_OUTCOME_REFRESH_FLOOR_MS` per
  accounting instance (one per runtime/project) — the bound is on the stalled CLASS and never on the
  window head, which the pass itself rotates by arming every row it examined (RUFU-442: a bound whose
  key changes each cycle is not a bound). The head ids are metadata describing the recorded pass; the
  row carries the head card as its `taskId` so retention, which deletes run-audit rows through
  `task_id`, can collect it (RUFU-344's taskless-row trap). Per-card legibility is the separate History
  line, written for every examined card and reason. No error text, no branch names, no paths, no task
  titles.
  */
  | "task:planning-window-outcome"
  | "agent:auto-recover-error-state"
  | "agent:reset-error-state-on-startup"
  | "agent:error-retry-exhausted"
  | "agent:error-parked-unrecoverable"
  /*
  FNXC:ProviderThrottleIsTransient 2026-09-30-13:37 (RUFU-286):
  Records that a provider throttle envelope armed a bounded heartbeat re-probe cooldown. Metadata stays
  ids/counts/outcomes-only (`agentId`, `attempt`, `limit`, `backoffMs`, fixed `source`); the provider error
  text, model identifiers, and retry-after headers never enter run-audit.
  */
  | "agent:throttle-cooldown-armed"
  /*
  FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
  Records that the assignment-wake lane refused to start a second session for a delta it had already
  delivered to that agent inside the suppression window. Metadata is ids / counts / fixed enums only —
  `outcome` (`"unchanged-delta"`), `taskId`, `arm` (`immediate` | `drain`), `priorFiredAt` (ISO instant of
  the delivery being repeated) and `suppressedCount` (how many arrivals this one collapsed row stands for).
  Comment ids, card titles, prompt text, and the rendered wake delta never enter the row. One row per
  suppression EPISODE, never zero: "why did my agent not wake?" has to stay answerable.
  */
  | "agent:assignment-wake-suppressed"
  /*
  FNXC:RunAudit 2026-07-15-00:00:
  FN-8004 records a heartbeat move that lost a concurrent soft-delete using identifiers and timestamps only. Never place the failed run text or agent lastError in this event because the race is benign and audit metadata must remain structured.
  */
  | "agent:heartbeat-move-skipped-soft-delete"
  /*
  * FNXC:RecoveryCompletionFreshnessGate 2026-10-15-08:46 (STAS-308):
  * An `unresponsive-recovery` episode, or the recovery wake it queued, stood down because run history
  * proved the agent is alive again. Recovery that skips itself has to be as auditable as recovery that
  * fires, or the defect it prevents cannot be falsified. Metadata shape:
  * ```ts
  * {
  *   agentId: string;
  *   stuckRunId: string;                                  // the tick that stopped ticking
  *   completingRunId: string;                             // the later run that closed completed
  *   completedAt: string | null;                          // that run's endedAt (ISO)
  *   reason: "episode-start" | "queued-wake-fire-time";   // which of the two gate halves fired
  * }
  * ```
  * Run ids and timestamps only — no prompt content, no session transcript, no error prose.
  */
  /*
  * FNXC:HeartbeatRecoverySettleProof 2026-11-25-15:55 (RUFU-524):
  * One row per unresponsive-recovery episode, naming the settle disposition the engine acted on. Before this
  * the event existed only in prose: recovery that fired left no durable trace at all, so "recovery re-dispatched
  * beside an execution that had not stopped" (two live heartbeat writers under one agent identity,
  * `run-55fcf46c` 1,533 rows interleaved with `run-55b78955` 1,627 rows) was unfalsifiable after the fact.
  * Metadata shape:
  * ```
  * {
  *   agentId: string;
  *   runId: string;                                      // the run recovery terminated
  *   outcome: "resumed" | "held-unsettled";               // dispatched now / dispatch deferred to the settle
  *   elapsedMs: number;                                  // measured silence off the liveness clock
  *   timeoutMs: number;                                  // the effective per-agent heartbeat timeout
  *   graceMs: number;                                    // how long the settle proof was awaited
  * }
  * ```
  * Ids, counts and fixed enums only — no error prose, no session content, no transcript.
  */
  | "agent:unresponsive-recovery"
  | "agent:unresponsive-recovery-cancelled"
  | "task:release"
  | "task:pause"
  | "task:unpause"
  | "task:resume-step"
  | "task:dependency:add"
  | "merge:request-enqueued"
  | "merge:dependency-parity-diff"
  | "merge:lease-parity-diff"
  | "merge:request-dequeued-shadow"
  | "mergeQueue:lease-target-unavailable"
  | "mergeQueue:enqueue-rejected"
  /*
  FNXC:MergeLandedRefVerdict 2026-11-28-05:10 (RUFU-1112):
  One row per merge-pump pass that withheld a failure verdict from a card whose delivery is already
  proven. Metadata is EXACTLY taskId, outcome, branchPresence, landedEvidence, column — ids and fixed
  enums. The merge error sentence is deliberately NOT recorded here: it lives on the card's History
  line, and a row that repeated git's wording would put the false-verdict text back where an operator
  queries real failures. Deliberately outside the curated delivery-pipeline catalogue, documented as
  prose in docs/run-audit.md.
  */
  | "merge:landed-ref-verdict-withheld"
  | "mergeQueue:stale-lease-on-column-exit"
  | "mergeQueue:auto-cleanup-stale-row"
  /*
  FNXC:MergeSingleFlight 2026-11-21-17:40 (RUFU-1148):
  The two halves of the durable integration-landing claim, recorded in the DATABASE domain because the
  fact they record is one row of the durable lease table — who may move an integration ref right now —
  not a git command that ran. Git-domain siblings (`merge:ai-clean-room`, `merge:integration-ref-advance`)
  describe repository mutations; these describe the board's ordering decision, so a query for
  "who was writing, and who was made to wait" must not have to join two domains.

  Metadata is EXACTLY `{ taskId, holderTaskId, outcome }` for both events — ids and one fixed enum.
  `outcome` is `acquired` | `reentrant` | `reclaimed-expired` on the acquired row and `conflict` on the
  contended row; `holderTaskId` is null on an uncontended acquire and the owning card's id on a
  conflict. No lease key, no path, no ref tip, no error sentence — `target` already names the lease
  key. Purpose: the question was previously answerable only by interleaving two cards' agent logs,
  which is how RUFU-702's lost approved squash had to be reconstructed after the fact.
  A store with no durable lease layer emits NOTHING: the absent row is the signal that this board has
  only its in-process single-flight, and a row claiming a wait that never happened is a false measurement.

  Deliberately OUTSIDE `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`: `run-audit-catalogue.test.ts` locks that
  array table-for-table against the doc's table rows, and a claim acquisition is a concurrency guard,
  not a delivery-pipeline step. Documented as a heading plus prose in `docs/run-audit.md`.
  */
  | "merge:integration-land-acquired"
  | "merge:integration-land-contended"
  | "task:auto-recover-already-merged"
  /*
  FNXC:TaskWedgeNotifications 2026-08-10-19:12:
  Generic terminal recovery records only durable identifiers and bounded outcomes.
  The apply token is a fencing capability, so audit rows must never persist it or task error prose.
  */
  | "task:auto-recover-finalize-already-on-main"
  /** Metadata: { taskId, previousColumn, targetColumn, commitSha, status, blockedBy, overlapBlockedBy, reason } */
  | "task:auto-merge-finalize-column-mismatch-reconciled"
  /** Metadata: { taskId, previousColumn, targetColumn, commitSha, status, blockedBy, overlapBlockedBy, reason } */
  | "task:auto-merge-finalize-column-mismatch-no-action"
  | "task:auto-merge-skipped-already-done"
  /** Metadata: { taskId, commitSha, failedCommand, exitCode, errorTail } */
  | "task:post-finalize-verification-no-op"
  /*
  FNXC:RunAudit 2026-07-26-00:00:
  Replaces the deleted `verification:followup-created`/`verification:followup-deduped` pair. Those
  two existed only for the automated recovery follow-up engine (verification-followup-dedup.ts) and
  had no other emitters or readers once it was removed. The autostash-orphan path is the one caller
  whose signal had to survive: a `live`-classified orphan is a merger stash holding REAL UNCOMMITTED
  WORK, and its parent task may already be `done` and merged, so nothing else on the board would
  mention the stash. This event gets a truthful name rather than a borrowed "followup" one.
  Metadata: { taskId, sha, stashLabel, detectedByTaskId, sourcePhase } — ids/outcomes only; the
  stash label is an opaque recovery identifier, never description prose.
  */
  | "task:autostash-orphan-live-detected"
  | "mission:stranded-feature-triaged"
  /* FNXC:MissionAutoReconcile 2026-08-11-02:39: Periodic reconcile records only IDs, source enums, and bounded counters. */
  | "mission:reconcile-pass"
  | "task:auto-recover-branch-misbound"
  /** Metadata: { taskId, source, branch, baseBranch, mergeSha, mergeStrategy, ownershipProof } — identifiers and fixed outcomes only. */
  | "task:reconcile-absent-branch-landed"
  /** Metadata: { taskId, source, branch, baseBranch, reason } — identifiers and fixed outcomes only. */
  | "task:reconcile-absent-branch-unproven"
  /*
  FNXC:StallParkMergeRecovery 2026-12-08-18:26 (RUFU-403):
  One row per merge recovery attempt on a SINGULAR card the engine's own in-review stall park was
  holding while its worktree was gone. Metadata: { taskId, source, branch, baseBranch, outcome } —
  ids, the recorded branch identifier, and a fixed outcome enum only; refusal sentences, verdicts,
  and worktree paths never enter the row. `outcome` is the closed set
  `landed-finalized` | `cleared-requeued` | `signature-drift` | `gate-refused` | `auto-merge-off`
  | `worktree-recreate-failed` | `worktree-recreate-unwired` | `enqueue-refused`.
  Deliberately OUTSIDE the curated delivery-pipeline tables of docs/run-audit.md (the FN-9304
  `task:reconcile-absent-branch-*` siblings and the RUFU-357 workspace row are the precedent),
  documented there as prose. `worktree-recreate-unwired` is declared for the fallback-seam shape
  and is unreachable while the recovery lane calls `acquireTaskWorktree` directly.
  */
  | "task:reconcile-absent-branch-park-repaired"
  /*
  FNXC:StatusNoneIdleReviewRearm 2026-12-14-17:31 (RUFU-1466):
  One row per recovery attempt on a status-none idle review card: a review-lane card whose steps are
  all done/skipped, whose approved gate rows carry a reviewInputFingerprint, whose recorded worktree is
  gone, and which carries no park, no error, no live owner, and no scheduled merge continuation — so
  nothing ever enqueues its merge and the card idles indefinitely holding its file-scope lease.
  Metadata: { taskId, source, branch, baseBranch, outcome } — ids, the recorded branch identifier, and
  a fixed outcome enum only; refusal sentences, verdicts, and worktree paths never enter the row.
  `outcome` is the closed set `rearmed` | `door-still-blocked` | `worktree-recreate-failed`
  | `enqueue-refused` | `attempt-budget-exhausted`. The merge door's unprovable-content semantics are
  UNCHANGED: the arm restores the checkout so the descriptor becomes computable, consults the SAME
  door after restoration (the RUFU-403 lane consults BEFORE re-creating and cannot admit this shape),
  and re-enqueues only a cleared blocker — the existing door re-compares the standing
  reviewInputFingerprint (match merges; mismatch refuses stale-content; absent identity keeps refusing
  unprovable-content, by name; `door-still-blocked` is that named refusal recorded instead of a
  merge-lane dispatch that would refuse the same card). Deliberately OUTSIDE the curated delivery-pipeline tables of
  docs/run-audit.md (RUFU-403's `task:reconcile-absent-branch-park-repaired` is the precedent),
  documented there as prose.
  */
  | "task:reconcile-status-none-idle-review-rearm"
  /*
  FNXC:WorkspaceLandedReconcile 2026-11-01-08:27 (RUFU-357):
  One row per workspace commit-free discharge from the landed-review reconcile fence.
  Metadata: { taskId, source, repoCount, dischargedCount, repoBasis (repo → "zero-ahead"|"landed"),
  basisSource, outcome: "discharged" } — ids/counts/fixed outcomes only; refusal writes no row. Deliberately
  outside the curated delivery-pipeline tables of docs/run-audit.md (RUFU-390/RUFU-346/RUFU-768
  precedent), documented there as prose.

  FNXC:ZeroCommitWorkspaceDelivery 2026-11-14-02:10 (RUFU-599):
  The same row now has a second writer — the recorded-delivery closeout for a workspace card the land lane
  already finalized commit-free — so the basis vocabulary widens to `zero-ahead`|`absent`|`landed` and every
  writer states `basisSource` explicitly: `"probed"` when this pass measured the repositories itself, `"recorded"`
  when the basis words are the land lane's recorded ancestry observations. The distinction is the row's only
  honest answer to "was this delivery measured now or read off the row", and a reader must never infer it
  from which basis words appear or from a key being absent.
  */
  | "task:reconcile-workspace-landed-review"
  | "task:auto-recover-misrouted-foreign-commit"
  | "task:auto-recover-foreign-only-contamination"
  | "task:auto-recover-foreign-only-contamination-skipped"
  /*
  FNXC:BranchConflictRecovery 2026-09-13-02:20:
  RUFU-231: zero-loss proof recorded the moment the foreign-only classifier accepts a branch
  (zero own commits, foreign content landed on a trusted integration identity), before any git
  mutation. Metadata is ids/counts/fixed enums only (taskId, kind, trustedRefCount).
  */
  | "task:branch-conflict-zero-loss-proven"
  /*
  FNXC:BranchConflictRecovery 2026-09-13-01:20:
  RUFU-231: terminal park emitted once when a branch-conflict refusal site's bounded
  recovery budget (`recoveryRetryCount` vs `autoRecovery.maxRetries`) is spent. Metadata is
  ids/counts/fixed-source only (taskId, attempt, maxRetries, source, terminal); refusal
  prose and error text never enter run-audit.
  */
  | "task:branch-conflict-recovery-parked"
  | "task:auto-recover-node-unreachable"
  | "task:auto-recover-worktree-metadata-rebound"
  | "task:auto-recover-worktree-metadata-cleared"
  | "task:auto-recover-worktree-metadata-skipped-active"
  // FNXC:Lifecycle FNXC_LOG 2026-06-20-00:00: FN-6782 — audit type for a global pause/resume park that was cleared and requeued by self-healing.
  | "task:auto-recover-paused-abort-park"
  // FNXC:Lifecycle FNXC_LOG 2026-06-20-00:00: audit type for reaping a leaked worktree/lease/semaphore slot whose holder left in-progress.
  | "task:reap-leaked-concurrency-slot"
  // Historical compatibility metadata: { findings: Array<{ construct: { kind: string; raw: string; filePath?: string; line?: number }; matched: boolean; probeError?: string; output?: string }>; reason: string }
  // FNXC:GhostBugPreflight 2026-09-07-17:01: Auto-delete visibility records IDs, counts, and fixed outcomes only: { taskId, reason, constructCount, definitiveCount, missingCount, controlOutcome }.
  | "task:auto-deleted-ghost-bug"
  | "task:auto-archived-ghost-bug"
  // FNXC:GhostBugPreflight 2026-09-17-00:00: detached, best-effort visibility emitted alongside the
  // task:auto-archived-ghost-bug activity row. Metadata is ids/counts/fixed-outcomes only:
  // { taskId, reason, constructCount, definitiveCount, missingCount, controlOutcome }. Never raw
  // finding prose (that lives only in the task's logEntry, not run-audit).
  | "task:auto-archived-ghost-bug-visibility"
  | "task:auto-archived-duplicate"
  /*
   Metadata: { taskId, source: "live-column" | "cold-storage", movedCount, restoredCount, outcome, reason? }.
   Cadence (RUFU-695): an unchanged retained no-op decision is reported once per (source, taskId)
   episode per carrier and re-announced only when the decision changes; moved, restored, live-won, and
   every state change always emit. `reason` is present whenever the store outcome carries one (e.g.
   "user-paused", "malformed-snapshot").
   */
  | "task:reconcile-archived-into-done"
  /** Metadata: { taskId, attempts, maxAttempts, reason: "lineage-children" | "task-live" | "dependents" | "not-found" | "unknown" } */
  | "task:auto-archive-failure-budget-exhausted"
  | "task:auto-reconciled-self-defeating-dep"
  | "task:soft-delete-column-reconciled"
  | "task:dependency-cycle-rejected"
  | "task:dependency-cycle-detected"
  | "task:auto-reconciled-dependency-cycle"
  | "task:dependency-cycle-unrepaired"
  /**
   * Metadata shape for node:handoff:* and node:lease:* events:
   * ```ts
   * {
   *   taskId: string;
   *   ownerNodeId: string | null;        // task.checkoutNodeId at decision time
   *   ownerNodeHealth: "offline" | "error" | "online" | "unknown";
   *   localNodeId: string;
   *   handoffPolicy: "block" | "reassign-to-local" | "reassign-any-healthy" | undefined;
   *   decisionReason: string;             // HandoffDecision.reason (e.g. "handoff_blocked_by_policy")
   *   source: "scheduler.dispatch" | "mesh-lease.recover";
   *   epoch?: number;                     // for node:lease:recovered: the post-recovery checkoutLeaseEpoch
   *   recoveryReason?: string;            // for node:lease:recovered: caller-provided reason + isLeaseRecoverable reason
   * }
   * ```
   */
  | "node:handoff:parked"
  | "node:handoff:reassign-local"
  | "node:handoff:reassign-any"
  | "node:lease:recovered"
  | "task:auto-recover-lease-released"
  | "task:auto-recover-lease-already-healed"
  | "task:auto-recover-lease-foreign-owner"
  | "task:auto-recover-lease-central-unavailable"
  | "task:auto-recover-lease-partial-write"
  | "task:auto-recover-lease-reconciled"
  | "task:auto-recover-completion-fanout"
  | "task:auto-recover-completion-handoff-limbo"
  | "task:auto-recover-completion-handoff-limbo-exhausted"
  | "task:auto-recover-post-done-noncontinuable-wedge"
  | "task:auto-recover-post-done-noncontinuable-wedge-exhausted"
  | "task:auto-recover-worktree-session-exhausted"
  /**
   * FNXC:MissingWorktreeRecovery 2026-07-26-08:35:
   * The preserve-vs-clear decision unusable-worktree recovery makes, as ids/outcomes-only facts.
   * Without it the decision existed only in human log prose, so an agent could see a card's
   * status/column change but never why its worktree/branch metadata was dropped.
   * Metadata: { source, classification, recordedWorktreeStillUsable, clearedWorktreeMetadata, clearedBranch, retainedNonCanonicalBranch }
   */
  | "task:auto-recover-worktree-session-metadata"
  | "task:resume-limbo-escalated"
  /** Metadata: { taskId, executionAgeMs, graceMs, staleBindingAgeFloorMs, checkedOutBy, agentPresent, lastActivityMs, hasRecentRunAudit, worktree, branch, worktreeExists, signalReason } */
  | "task:reclaim-phantom-executor-binding"
  /** Metadata: { shiftedTaskIds: string[], downtimeMs, reason } */
  | "task:reconcile-engine-downtime-active-timing"
  /** Metadata: { shiftedTaskIds: [], downtimeMs, reason } */
  | "task:reconcile-engine-downtime-active-timing-no-action"
  /* FNXC:Workspace 2026-06-22-09:30 (Phase D U1) — workspace-mode self-healing run-audit events. */
  /** Metadata: { taskId, landedRepos: string[], unlandedRepos: string[], failedRepos: string[], action: "re-enqueue" | "re-enqueue-noop" | "re-enqueue-dropped" | "park-failed", reason, parkCleared?: boolean } */
  | "task:reconcile-workspace-partial-land"
  /** Metadata: { taskId, repo, resolution: "landed" | "not-landed" } */
  | "task:reconcile-workspace-land-intent"
  /** Metadata: { taskId, reason: "auto-merge-off" | "user-paused" | "live-worktree", livePaths: string[] } */
  | "task:reconcile-workspace-partial-land-no-action"
  /** Metadata: { taskId, path, kind: "workspace-repo-land", registeredAt, ageMs, staleBindingAgeFloorMs, ownerColumn, ownerTerminalReason: "missing" | "complete" | "deleted" | "failed" } */
  | "task:reclaim-phantom-workspace-land-lease"
  /** Metadata: { taskId, path, kind: "workspace-repo-acquire", registeredAt, ageMs, staleBindingAgeFloorMs, ownerColumn, ownerTerminalReason }. */
  | "task:reclaim-phantom-workspace-acquire-lease"
  /*
  FNXC:Workspace 2026-08-15-05:13:
  Metadata: { taskId, repo, worktreePath, success, reason, lane, worktreeOutcome, pruned, branch,
  branchOutcome, attempt }. Values are ids/counts/fixed outcomes only; branch cleanup is auditable
  without recording repository prose.

  FNXC:WorkspaceTeardownEvidence 2026-11-18-01:22 (RUFU-476):
  One row per examined entry. The fixed `reason` vocabulary is the whole point of the row, because the
  production shape of this event contradicted itself: an entry whose path was gone, whose branch was
  proven absent and whose prune succeeded was written as `success:false, reason:"git-teardown-failed"`,
  and because that non-verdict never settled, the same entry was re-examined with real git and DB work on
  every maintenance pass (measured ~56 rows in 30 idle minutes across six cards).

  FNXC:WorkspaceTeardownPath 2026-11-27-22:45 (RUFU-537):
  The vocabulary below is the SHIPPED set and is restated in `AGENTS.md` and `docs/run-audit.md`; the three
  must agree, because a doc that describes the pre-change set disguises a missing admission arm as a design
  decision. `WorkspaceTeardownReason` in `self-healing.ts` is the source of truth this list mirrors.
  - `reason: "settled"` - goal reached AND this pass removed something (worktree removed or branch deleted).
  - `reason: "already-clean"` - goal reached with nothing left to remove (path already gone, branch proven
    absent or not deletable, prune succeeded). `success:true`, and the entry's disposable `worktreePath` is
    blanked durably, which is what stops any later pass from examining it again.
  - `reason: "retained-unsettled"` - the pass did its git work but the entry deliberately stays
    addressable (a duplicate branch claim, or a path that outlived a successful remove). Not a failure.
  - `reason: "git-teardown-failed"` - the worktree list/remove/prune phase threw.
  - `reason: "branch-evidence-failed"` - the worktree phase succeeded and the branch land-proof chain threw.
  - `reason: "branch-evidence-unknown"` - the `show-ref` presence probe could not be answered.
  - `reason: "path-reanchored"` - the recorded pointer named a superseded project root and was re-based onto
    the checkout the CURRENT root derives. Nothing was deleted and nothing was removed at the old address;
    `reanchoredTo` carries the new path. The next pass runs the ordinary teardown against it.
  - `reason: "stale-path-retired"` - the pointer's directory is gone, so the pointer was released as metadata
    plus one `git worktree prune` of the surviving clone (`pruned: true`) to drop its stale administration
    entry. Zero removals: the sweep never runs `git worktree remove` at an address that is not there.
  - `reason: "ambiguous-claim"` - the path is claimed by another repository's registration, so nothing was
    removed. Deliberately NOT charged to the retry budget: it clears on its own once the sibling row goes.
  - `reason: "shared-repository-address"` - the pointer names the workspace root or a member's SOURCE checkout
    (the RUFU-390 reuse shape), which is the user's own clone and never this card's to delete.
  - `reason: "out-of-root-existing"` / `reason: "repo-root-missing"` - the two parkable path verdicts. Both
    touch nothing; after `WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS` passes the entry parks.
  - `reason: "task-directory"` - the candidate's second row; see below.
  `success` is exactly "the entry settled", so every failure class and every deliberate retention reports
  false, and `attempt` grows only on a real failure.
  A parked entry writes ONE row for the whole episode with `outcome: "parked"`, `success: false`, and
  `stallCount`/`stallFirstAt` carrying how many passes it took and when the refusal began; the passes before
  the bound emit nothing, because an unchanged refusal re-measured is not a state change. That single row is
  per REPOSITORY entry, not per card: the stall register is keyed by `repoRel`, so a multi-member card parks
  each member independently and says each one exactly once.
  `branchOutcome` is the closed enum `not-evaluated` | `absent` | `deleted` | `retained-unlanded` |
  `retained-non-canonical` | `retained-duplicate-claim` | `evidence-unknown` | `evidence-failed`. Presence
  comes only from the canonical tri-state probe, so `not-evaluated` (no branch recorded) and
  `evidence-unknown` (git could not be asked) are never readable as `absent`, and neither settles an entry.
  The second row of a candidate carries `repo:"task-directory"` plus `taskDirectoryOutcome`, and is now
  emitted only for an actionable disposition the entry rows do not already explain: `removed`, `retained`
  (a non-empty leftover this sweep refused to delete), or `retained-legacy-layout`. `not-applicable` and
  `retained-unsettled-entry` emit nothing, and a repeated identical disposition is recorded once per
  process, so an idle already-clean workspace board costs this sweep no git calls and no audit rows.
  */
  | "task:reconcile-orphaned-workspace-worktree"
  /*
  FNXC:WorktreePathRebase 2026-12-16-06:31 (RUFU-538):
  `reconcileStaleWorktreePaths` rewrites a DEAD Fusion-managed worktree pointer (the singular
  `task.worktree` column or one `workspaceWorktrees[repo].worktreePath` entry) to the same location
  under the CURRENT project root, once per rebase. It writes pointers and nothing else: no column,
  status, error, pause, or externalBlock write, no lifecycle move, and zero git subprocesses.

  Metadata is ids/outcomes-only: `{ taskId, surface, repoRelPath?, outcome, priorState, newState }`.
  - `surface` is the closed enum `task` | `workspace-repo`.
  - `repoRelPath` is present only for `workspace-repo` (the configured member name, never a path).
  - `outcome` is the single value `rebased` today; a refusal writes NO row (it is an engine-log warn).
  - `priorState` / `newState` are closed enums over the pointer's relation to the current root:
    `out-of-root-dead` -> `in-root`. No path, pointer, root prefix, or error prose ever enters the
    row - the paths belong in the engine log and the card's History line only.

  Deliberately OUTSIDE the curated `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS` catalogue and out of the
  `docs/run-audit.md` event tables (prose-only home), matching its RUFU-537 siblings.
  */
  | "task:reconcile-stale-worktree-path"
  /**
   * FNXC:AgentTaskStateDrift 2026-06-23-08:50:
   * Self-healing must leave file-scope lease queues intact while recording when stale durable Agent.taskId/state drift is cleared. Metadata: { agentId, taskId, taskColumn, agentState, status, blockedBy, overlapBlockedBy, hadFreshRun, hadActiveExecution, reason }.
   */
  | "task:reconcile-stale-agent-assignment"
  /** Metadata: { taskId, canonicalId, canonicalColumn, canonicalDeleted, priorPausedReason } */
  | "task:reconcile-stale-duplicate-decision"
  /*
  FNXC:ApprovalHoldMoveClear 2026-09-25-11:12 (RUFU-297 defect B):
  `reconcile-orphaned-non-convergence-holds` clears a drifted approval hold in place when no
  pre-merge step result carries the `failed`/`advisory_failure` evidence the escalation was
  parked on. Metadata: { taskId, column, priorStatus, reasonCode, outcome } — ids, the lane,
  the cleared status, the fixed reason code, and a fixed outcome; never hold prose or reviewer text.

  FNXC:ApprovalHoldMoveClear 2026-10-07-17:03 (RUFU-314 finding 1): the declaration is unchanged;
  what widened is which holds the sweep admits. Both stage-one non-convergence parks are now
  covered — `code-review-non-convergence` and `plan-review-replan-cap` — and `reasonCode` is the
  key that says which one was cleared, so one mutation type still distinguishes the two shapes.
  The event name, the domain, and the five-key set stay exactly as RUFU-297 shipped them.
  */
  | "task:reconcile-orphaned-non-convergence-hold"
  /*
  FNXC:OrphanGateRowRetirement 2026-11-27-19:05 (RUFU-1071):
  `reconcile-orphaned-pre-merge-gate-rows` owns the review-lane card whose merge is refused by a
  `failed`/`pending` pre-merge step-result row whose gate the card's own required identity no longer
  names. `selectTaskWorkflowImpl` rewrites `enabledWorkflowSteps` and never touches
  `workflow_step_results`, so a removed gate leaves its verdict behind forever and no existing lane
  disowns it (FN-295 restores only `remediationArchivedAt` carriers, FN-279 rewrites only rows missing
  `reviewInputFingerprint`, RUFU-217 re-seeds only gates inside the required identity). The repair
  stamps `supersededAt`; it never deletes a row, never moves a card, and never touches a row whose gate
  is still required. Metadata is `taskId`, `column`, `retiredGateIds` (gate ids, never row prose),
  `retiredRowCount` and a fixed `outcome`; the `-no-action` sibling carries `workflowStepId` and the
  fixed `code` from `ORPHAN_GATE_ROW_REFUSAL_CODES` instead. Reviewer findings, verdict text, blocker
  sentences and error strings never enter either row.
  */
  | "task:reconcile-orphaned-gate-row-repaired"
  | "task:reconcile-orphaned-gate-row-no-action"
  /*
  FNXC:ReviewLaneQueueGap 2026-11-27-19:05 (RUFU-1071):
  `reconcile-review-lane-merge-queue-gap` owns the finished card that sits in a resolved review lane
  with NO `merge_queue` row and no live merge session, so no merge is ever attempted. The existing
  owner of that hole (`recover-completion-handoff-limbo`) cannot reach it: it requires a "Task marked
  done by agent" History line that a manual move never authors, and it refuses on any merge blocker —
  which is exactly what an orphaned gate row writes. The repair enqueues the queue row and re-emits
  auto-merge; it moves no column and burns no retry budget, and the bound lives in the card's own
  `sourceMetadata` episode. Metadata is `taskId`, `column`, `reEnqueueCount`, the fixed
  `mergeBlocker` enum (`none`/`gate-not-run`/`other`) and a fixed `outcome`; the `-no-action` sibling
  carries the fixed `code` from `REVIEW_LANE_QUEUE_GAP_REFUSAL_CODES` plus `withheldAgeMs` only when an
  age was provable. Blocker sentences and error strings never enter either row.
  */
  | "task:reconcile-review-lane-queue-gap-repaired"
  | "task:reconcile-review-lane-queue-gap-no-action"
  /*
  FNXC:TerminalBranchConflictPark 2026-11-02-15:11 (RUFU-439):
  `reconcile-terminal-branch-conflict-parks` owns the terminal-lane card still wearing
  `paused=true` + `pausedReason=branch-conflict-unrecoverable` after the premise of that park died on
  disk. The reclaim sweep that writes this park reads only the hold, WIP and review lanes, so a card
  that carried the badge into `done` had no automated relief at all — six such cards sat frozen ~23.4
  days naming a worktree that no longer existed anywhere in git. Fires once per card whose premise this
  sweep RE-PROVED dead (branch ref `absent` from a tri-state probe AND no registered worktree in a
  FULL `git worktree list --porcelain` read; a failed probe is never absence). Metadata is
  { taskId, column, priorStatus, outcome } — ids, the lane it stayed in, the cleared status, and the
  fixed outcome `stale-park-cleared`. Deliberately absent: the branch name, the park's error sentence,
  the worktree path, and any task prose. `outcome` has exactly one value because a withheld card emits
  no row here at all — the clear is the only observable this sweep produces, and the closed set must
  not imply a delivery verdict: `stale-park-cleared` states that the BADGE's premise died, never that
  the card's work landed (measured: zero commits carry a `Fusion-Task-Id` trailer naming any of the six).
  */
  | "task:reconcile-terminal-branch-conflict-park"
  /*
  FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
  `reconcileWorkflowDriftParks` owns the card the engine itself parked for a workflow-definition change.
  The refusal claimed "Stale IR pin cleared" while `workflowIrPin` stayed on the row, so both recovery
  consumers refused it and no lane could discharge the badge - the delivery block was the `failed`
  marker, not any review verdict. This pair makes the named owner's decision queryable.

  The `-park` row is written for an ACCEPTED clear only: `taskId`, `column`, the fixed `outcome`
  (`stale-pin-and-badge-cleared` | `badge-cleared-pin-kept`), the fixed `pinClass`
  (`absent` | `stale` | `live`) and the window `clearCount`. The `-no-action` companion is written once
  per withheld candidate and carries `taskId`, `column`, the closed `code`, and `clearCount`.

  Deliberately absent from both: the refusal sentence, the pin content hash, any node or column id, the
  workflow id, and every piece of task prose. A node id would be the drift this card removes - the
  premise is re-derived from a fresh graph read, and a row that recorded the prose instead of the
  measurement could not tell a cleared premise from a guessed one. Deliberately outside the curated
  delivery-pipeline catalogue, documented as prose in `docs/run-audit.md`, which
  `run-audit-catalogue.test.ts` locks table-for-table.
  */
  | "task:reconcile-workflow-drift-park"
  | "task:reconcile-workflow-drift-park-no-action"
  /*
  FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
  `reconcileUnclaimedGraphWork` owns the card whose graph row is claimable in principle and claimed by no
  one in fact. The row records WHICH shape was found and WHICH authority took the hand-off, because the
  defect this sweep closes is precisely a state that every existing surface could describe and none could
  act on. Metadata is ids/counts/fixed enums only (`taskId`, `column`, `code`, `action`, `itemId`,
  `nodeSeam`, `owner`, `outcome`, `redriveCount`); the release sentence, the row's error text, and any
  reviewer prose never enter run-audit. Deliberately outside the curated delivery-pipeline catalogue and
  documented as prose in `docs/run-audit.md`, which `run-audit-catalogue.test.ts` locks table-for-table.
  */
  | "task:reconcile-unclaimed-graph-work"
  /*
  FNXC:WorkItemClaimLease 2026-11-26-10:20 (RUFU-1222):
  `reconcile-expired-work-item-claims` owns the claim whose lease stopped being renewed. The row answers
  the two questions nothing else could: how long the lease had already been expired when the pass looked
  (`leaseStalenessMs`, `null` for a claim that never carried an expiry), and WHICH proof dispositioned it
  (`proof` from the closed set `delivery-contained | gate-verdict-recorded | lane-leg-clean |
  unmerged-branch-work | proof-unavailable`) with the action taken (`outcome` from `retired-clean |
  retired-requeued | parked | already-parked | live-session | lease-renewed | already-settled |
  candidate-gate | measurement-failed`). Metadata is ids/counts/fixed enums only (`taskId`, `workItemId`,
  `nodeId`, `leaseOutcome`, `leaseStalenessMs`, `proof`, `outcome`, `source`); the refusal sentence lives
  on the card's History line and the Mailbox notice, and no leg path, branch name, or git output enters
  the row. Deliberately outside the curated delivery-pipeline catalogue and documented as prose in
  `docs/run-audit.md`, which `run-audit-catalogue.test.ts` locks table-for-table.
  */
  | "task:work-item-claim-reconciled"
  /*
  FNXC:UnclaimedGraphWork 2026-11-17-02:47 (RUFU-1050 code-review remediation, P1-2):
  The withheld half of the pair above. `task:reconcile-unclaimed-graph-work` is written only for a verdict
  the pass was allowed to ACT on, so the cards this sweep exists to explain — the 136 that every authority
  refuses — produced NO row at all: the pass had a `withheld` tally in a return value both registrations
  discarded, and the next frozen board was diagnosed by hand-written SQL. This row is that missing half:
  one record per (card, withheld code) per 6 h re-announcement window, bounded by the card's own durable
  episode rather than by process memory, so a restart mid-stall neither loses the bound nor re-announces
  the board. Healthy work emits nothing (`not-aged`, `live-session`, `not-planning-lane`, `operator-held`,
  `auto-merge-off` are excluded by the shared predicate), because naming healthy work is the RUFU-273/372
  mistake. Metadata is the same closed set as the acted row plus the two wait measurements (`taskId`,
  `column`, `code`, `action` fixed to `none`, `itemId`, `nodeSeam`, `owner`, `outcome` fixed to `withheld`,
  `stalenessMs`, `retryAfterMs`, `redriveCount`); no row prose, no error text, no reviewer text. Deliberately
  outside the curated delivery-pipeline catalogue and documented as prose in `docs/run-audit.md`.
  */
  | "task:reconcile-unclaimed-graph-work-no-action"
  /*
  FNXC:PlanningFenceRecovery 2026-10-02-02:27 (RUFU-288):
  `reconcile-planning-fence-park` owns the planning-lane card that the durable principal fence refused
  into a terminal park. The mutation row fires once per automatic re-queue (the card goes
  `needs-replan` and re-enters planning); the `-no-action` row fires once per examined park that was
  deliberately left alone, so the ratio between the two is the operator's read on whether a fence
  outage is still degrading planning rather than a pile of unexplained silence. Metadata is identical
  for both rows: { taskId, column, stalenessMs, requeueCount, requirement, outcome } — ids, the lane,
  one duration, one counter, a fixed requirement enum (`lock-transport` | `store-unavailable` |
  `cause-unknown`), and a fixed outcome enum (`requeued` | `fence-still-unavailable` | `live-session`
  | `operator-held` | `auto-merge-off` | `workflow-unresolvable` | `lane-vocabulary-unreadable` |
  `left-planning-lane` | `requeue-budget-exhausted` | `raced`). The refusal sentence, the carried cause
  text, the branch tip, and any error message are deliberately absent: the requirement enum exists so
  the cause is queryable without the cause string being stored.
  */
  | "task:reconcile-planning-fence-park"
  /*
  FNXC:PlanningLifecycleOrphanReclaim 2026-11-11-17:35 (RUFU-600 Step 5):
  One row per holder session a reclaim pass acted on (`-reclaimed`) or deliberately left alone
  (`-withheld`). Metadata is ids/counts/fixed enums only: `taskId`, `holderLabel` from the closed
  application-name vocabulary, `pid`, `holderState`, PostgreSQL's own `ageMs`, and `outcome` from
  `reclaimed` / `already-free` / `holder-moved` / `session-live` / `card-live` / `terminate-refused` /
  `release-unproven`. Why the pair exists: ending a session is the only lever PostgreSQL offers over a
  foreign advisory holder, so the operator must be able to ask which sessions were ended and which were
  refused, without that being reconstructable from a card that merely stopped erroring. Session
  `application_name` beyond the label, connection strings, and any error text never enter the row.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue (the precedent is RUFU-462's
  `runtime:heap-ceiling`): documented as prose in `docs/run-audit.md`, which `run-audit-catalogue.test.ts`
  locks table-for-table.
   */
  | "task:planning-lifecycle-orphan-reclaimed"
  | "task:planning-lifecycle-orphan-withheld"
  /** Deduped companion row for a fence park this pass examined and deliberately left alone. Same metadata. */
  | "task:reconcile-planning-fence-park-no-action"
  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
  `reconcileUnownedQueuedMarkers` owns the planning-lane card stranded on `status: "queued"` that names no
  clearer. The marker is written by six scheduler sites and three dispatch gates; four of those sites stamp it
  with neither `blockedBy` nor `overlapBlockedBy`, and the only code that clears that shape fires on the
  BLOCKER'S movement — so a marker written with no blocker named has no clearing authority, and the reported
  card carried one for 42 days with an approved spec behind it. Mirrored from `@fusion/core`'s
  `RunAuditMutationType` (the mutation is authored in the engine lane, the pair is one contract).

  Metadata is the same closed set for both rows: { taskId, column, code, outcome, ageMs, thresholdMs } —
  `code` from `marker-cleared | not-aged | off-planning-lane | receipted | pending-overlap-wait |
  dependency-waiting | workspace-card | executing | recovery-scheduled | triage-claimed | capacity-refused |
  raced | age-unmeasurable`, `outcome` from `cleared | no-action`. The ownership codes after
  `pending-overlap-wait` are what let one query answer "why is this card still queued": each names the lane
  still holding it. `ageMs`/`thresholdMs` are measured before the pass's own write, never after (RUFU-350).
  The refusal sentence, the branch, the worktree path, and any error text never enter the row — they belong to
  the card's History line, which is the surface an operator can act on.
  */
  | "task:reconcile-unowned-queued-marker"
  /** Deduped per (card, refusal reason) companion row for a candidate this pass deliberately left standing. Same metadata. */
  | "task:reconcile-unowned-queued-marker-no-action"
  /*
  FNXC:AcquisitionConflictRevalidation 2026-11-01-13:46 (RUFU-356):
  The stale-worktree-acquisition-conflict sweep re-derives a terminally failed card's conflict from
  LIVE git and releases it in place when the premise is provably gone. Metadata is a closed set of
  ids and fixed enums — { taskId, column, priorStatus, code, outcome } — where `code` is
  `premise-cleared | live-registration | foreign-unmerged | probe-unknown | wrong-lane | paused |
  workspace-task | probe-threw` and `outcome` is `cleared | no-action`. The branch name, the worktree
  path, the refusal sentence, and any commit sha are deliberately absent: this event exists precisely
  because a stored sentence was being trusted as evidence, so it must never carry one.
  */
  | "task:reconcile-stale-acquisition-conflict"
  /** Deduped per (card, refusal reason) companion row for a candidate the sweep deliberately left parked. Same metadata. */
  | "task:reconcile-stale-acquisition-conflict-no-action"
  /*
  FNXC:TipAdvanceParkOwner 2026-12-08-00:31 (RUFU-1374):
  The tip-advance exhaustion sweep re-arms a card the merge lane terminalized with
  `AiMergeIntegrationTipAdvanceExhaustedError` once the rebuild-counting window has expired — the
  park's own premise ("the trunk kept moving") is self-negating there, because
  `carryEpisodeAcrossTipAdvance` resets the counter to 1 by construction after the window. Metadata
  is a closed set of ids, counts, and fixed enums — { taskId, column, priorStatus, rebuildCount?,
  outcome } — where `outcome` is `rea-armed`. The tip SHAs, the error sentence, and the branch never
  enter the row: the park's remedy sentence already lives on the card.
  */
  | "task:reconcile-tip-advance-exhaustion-park"
  /** Deduped per (card, refusal reason) companion row for a candidate the sweep examined and left parked. Same shape; `code` is `window-live | premise-unreadable | operator-held | auto-merge-off | workspace-task | row-drifted` and `outcome` is `no-action`. */
  | "task:reconcile-tip-advance-exhaustion-park-no-action"
  /*
  FNXC:OrphanedFileScopeHold 2026-11-26-15:50 (RUFU-1232):
  A `held` continuation waiting on `file-scope:<blockerId>` has an owner only while the blocker can still
  deliver. The event-driven release runs solely with an explicit release list, so a blocker that already
  landed, was deleted, or is itself waiting left its waiters held with no claimant — measured 2026-11-26 as
  9 waiters behind a blocker ALREADY IN `done` (oldest card 2026-09-23), 1 behind a soft-deleted blocker, and
  169 behind a blocker that is itself `overlapBlockedBy`.

  `task:reconcile-orphaned-file-scope-hold` records one release; the `-no-action` companion records one
  examined hold this pass deliberately left standing. Metadata is a CLOSED set of ids and fixed enums —
  { taskId, itemId, blockerTaskId, code, outcome } — where `code` is
  `blocker-missing | blocker-deleted | blocker-terminal | blocker-itself-waiting | blocker-operator-held |
  blocker-progressing | waiter-not-releasable | marker-already-released | lease-held | reason-unreadable |
  transition-failed` and `outcome` is `released | withheld`. The blocker's column label, commit sha, error
  sentence, and any file path never enter the row: they belong to the card's History line, and a sweep that
  decides from prose is the defect this pair exists to remove. Deliberately outside the curated
  delivery-pipeline catalogue; documented as prose in docs/run-audit.md.
  */
  | "task:reconcile-orphaned-file-scope-hold"
  /** Deduped companion row for a held row this pass examined and deliberately left held. Same metadata. */
  | "task:reconcile-orphaned-file-scope-hold-no-action"
  /*
  FNXC:MergeNodeReArm 2026-11-21-10:35 (RUFU-834):
  The merge re-arm family: the grant, its ceiling, and the sweep's per-card discovery verdict. A merge
  re-arm writes NO lifecycle row, so the grant row is the only durable record that the re-entry happened
  and on what evidence — the same reason RUFU-308's pair exists.

  `task:merge-rearmed` metadata is ids/counts/fixed enums only — { taskId, nodeId, reason, attempt,
  attemptLimit, evidence, outcome } — where `evidence` is the closed prover enum expressed as the granting
  value. `task:merge-rearm-exhausted` adds refusal/refusalLimit/column and its `outcome` is `exhausted`.
  The worktree path, the diff, the branch tip, the merge blocker sentence, and any error text are absent:
  the fixed enum is the whole contract, and a path in the row would name someone's checkout.

  `task:reconcile-inert-merge-node` and its `-no-action` companion carry { taskId, column, nodeId, code,
  outcome }, where `code` is the closed admission vocabulary (`not-review-lane | active-work-exists |
  live-session | no-failed-merge-item | failure-belongs-to-gate | gate-not-approved |
  merge-blocker-present | human-merge-hold | auto-merge-withheld | already-landed | no-own-work |
  lease-held-by-other | workspace-owned-elsewhere | suppressed-paused | too-young |
  sentinel-already-parked`) and `outcome` is `rearmed | raced | parked | refused`. Refusals dedupe per
  (card, code), the RUFU-356 shape, so a sustained refusal stays countable without re-announcing.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue, exactly like `task:execution-rearmed` —
  which `run-audit-catalogue.test.ts` locks table-for-table — because this is a recovery-loop diagnostic,
  not a delivery-pipeline stage.
  */
  | "task:merge-rearmed"
  | "task:merge-rearm-exhausted"
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  The merge lane re-routed one card's review gate 21 times in a day (four reviewer attempt rows in five
  minutes on RUFU-588) because the re-seed it performs had no per-card bound. This row is the pass that spent
  the bound and parked the card, so the stop is queryable rather than inferred from the absence of further
  re-route rows. Deliberately OUTSIDE the curated delivery-pipeline catalogue, exactly like
  `task:deterministic-spec-rejection-parked` — a loop-stop diagnostic, not a delivery stage — so
  `docs/run-audit.md` documents it in prose and `run-audit-catalogue.test.ts`'s table-for-table lock stays green.
  Metadata is ids/counts/fixed enums only: { taskId, workflowStepId, rerouteCount, windowMinutes,
  outcome: "parked" }. The blocker sentence, the gate's output, any verdict, and any path never enter it —
  those live on the card's History line, which is where an operator reads them.
  */
  | "task:merge-gate-reroute-budget-parked"
  /*
  FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
  One row per stuck-detector kill that reaches the shared charge seam, on every lane. Card GEDA-1092
  accumulated 138 executor sessions over 6 days with a persisted stuck-kill count of 0, because the
  only counters were planning-lane increments inside `triage.ts`; this row is what makes the new
  shared budget queryable. Metadata is ids/counts/fixed enums only: { taskId, lane, count, limit,
  source: "stuck-detector", reason, outcome } where `reason` is the detector classification
  (`inactivity | loop | no-progress-churn`) and `outcome` is `charged | charged-and-parked |
  charge-failed`. Error prose, model identifiers, and step keys never enter it. Deliberately OUTSIDE
  the curated delivery-pipeline catalogue, exactly like `task:execution-rearmed`, so
  `run-audit-catalogue.test.ts` stays green and `docs/run-audit.md` documents it in prose.
  */
  | "task:stuck-kill-charged"
  /*
  FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
  The owner half of a review-lane card that had no runnable continuation: `…-revived` records the ONE
  automatic episode reopening this lane grants per card and gate (RUFU-532's sibling), and `…-parked`
  records the terminal disposition after that single reopening is spent — a card that stops being reviewable
  stops being silent. Deliberately OUTSIDE the curated delivery-pipeline catalogue, exactly like
  `task:merge-gate-reroute-budget-parked` — a loop-stop diagnostic, not a delivery stage — so
  `docs/run-audit.md` documents them in prose and `run-audit-catalogue.test.ts`'s table-for-table lock stays
  green. Metadata is ids/counts/fixed enums only: revived = { taskId, gateId, revivalAttempt, revivalLimit,
  outcome: "revived" }; parked = { taskId, gateId, revivalCount, outcome: "parked", notice }.
  Reviewer prose, verdict text, error strings, and paths never enter either row.
  */
  | "task:review-continuation-stranding-revived"
  | "task:review-continuation-stranding-parked"
  | "task:reconcile-inert-merge-node"
  /** Deduped per (card, code) companion row for a candidate the sweep examined and left alone. Same metadata. */
  | "task:reconcile-inert-merge-node-no-action"
  /*
  FNXC:PlanningLaneWorktreeIdentity 2026-11-18-18:55 (RUFU-893):
  The planning-lane half of the worktree/branch identity lane REFUSED to clear a card's pointers. Before
  this event existed the refusal was invisible: the pre-change pass cleared unconditionally, so a card that
  kept its pointers looked identical to a card nothing needed to touch, and the operator's alternative
  reading was "nothing here needs repair". Metadata is a closed set of ids and fixed enums —
  { taskId, column, code, outcome } — where `code` is `ref-divergent | probe-unknown |
  unmanaged-path-present | workspace-card | operator-branch | held-or-live | lane-vocabulary-unreadable`
  and `outcome` is `withheld`. The branch name, the worktree path, the commit count, and the refusal
  sentence live on the card's History line and NEVER in this row: the row says which class of proof was
  missing, the card says what to do about it. Deduped per (card, code) on a manager-held set, mirroring
  RUFU-356's shape above.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue (the precedents are RUFU-462's
  `runtime:heap-ceiling` and RUFU-279's `memory:*` trio): documented as prose in `docs/run-audit.md`, which
  `run-audit-catalogue.test.ts` locks table-for-table.
   */
  | "task:reconcile-planning-lane-worktree-identity-no-action"
  /*
  FNXC:WorktreePointerState 2026-11-18-03:32 (RUFU-1054):
  One row per card whose recorded working directory was proven gone — the directory absent, git registering
  nothing at that path and nothing for this branch — and whose `worktree` pointer was therefore cleared
  while `branch` was kept. Metadata is a closed set of ids, counts and fixed enums:
  { taskId, column, state, outcome, passCount }, where `state` is the classifier verdict that decided the
  pass and `outcome` is `repaired`. The dead path, the branch name, the tip sha and any error sentence are
  deliberately absent: this field's whole history is lanes that trusted a stored string about a path, so the
  row that reports the repair must not carry one. This event and its `task:reconcile-worktree-pointer-no-action`
  sibling are BOTH catalogued - listed in `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS_LITERALS`, given a note in
  `DELIVERY_PIPELINE_RUN_AUDIT_EVENT_NOTES`, and tabled one row each in `docs/run-audit.md` - beneath the
  table-for-table lock-step of `run-audit-catalogue.test.ts`, so this comment may never claim an exclusion
  that shipped gate has already disproved.

  FNXC:WorktreePointerState 2026-11-28-03:15 (RUFU-1111):
  This block's closing claim used to place the pair outside the curated catalogue, which RUFU-1054's own
  catalogue step had already made untrue. Keep the wording above matching the table it names.
  */
  | "task:reconcile-worktree-pointer"
  /**
   * Deduped per (card, verdict) companion row for a candidate this pass examined and deliberately did not
   * repair. Same five keys; `state` is the classifier's refusal code, one of its three positive states, or
   * a `gate-*` token naming the candidate gate that refused, and `outcome` is `no-action`,
   * `owned-elsewhere` (an `unclaimed-live-tree` row, whose adopted path the metadata reconcile's rebind arm
   * is the only writer of) or `write-refused` (the live row drifted under the fenced write).
   */
  | "task:reconcile-worktree-pointer-no-action"
  /*
  FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
  The dormant retained-worktree release pair. `task:reconcile-dormant-retained-worktrees` records one
  card whose retained checkout was PROVEN disposable (content the removal door itself can discard plus
  a branch ref that resolves in the main repository) and released; `…-no-action` records one card the
  sweep examined and deliberately kept, naming the fixed refusal code. Metadata is ids/counts/fixed
  enums only - never paths, branch names, ignored entry names, git output, or error prose. Both are
  catalogued: listed in DELIVERY_PIPELINE_RUN_AUDIT_EVENTS_LITERALS, noted in
  DELIVERY_PIPELINE_RUN_AUDIT_EVENT_NOTES, and tabled in docs/run-audit.md under the table-for-table
  lock-step of run-audit-catalogue.test.ts.
  */
  | "task:reconcile-dormant-retained-worktrees"
  | "task:reconcile-dormant-retained-worktrees-no-action"
  /*
  FNXC:LegacyAdoption 2026-07-19-04:30 (U9b / R10 / KTD-8):
  Startup legacy-row adoption through the KTD-8 adoption table. Metadata is
  ids/counts/outcomes-only: { taskId, action, priorStatus, column, backfilledStepCount,
  reason }, where `reason` is a fixed adoption-table note — never row prose.
  */
  | "task:reconcile-legacy-adoption"
  // FNXC:WorkflowColumns 2026-07-26-18:30: a row re-homed out of a column its workflow no longer declares.
  | "task:reconcile-undeclared-column"
  /**
   * An UNMAPPABLE legacy status: the row is parked `paused` for a human with its status
   * deliberately left in place so the operator can see what it carried. Same metadata shape.
   */
  | "task:reconcile-legacy-adoption-unmappable"
  /*
  FNXC:OrphanedPendingSteps 2026-07-22-16:35 (FN-8492):
  Startup/periodic rewrite of orphaned `pending` workflow-step results (no live session
  behind them) to `failed`, so the merge gate stays closed and failed-pre-merge-steps
  recovery owns the re-run. Metadata ids/counts-only:
  { taskId, column, orphanedCount, resultCount }.
  */
  /*
  FNXC:ReviewLaneDispatch 2026-10-05-00:24 (RUFU-559):
  `reconcile-stranded-reviewer-runs` owns the reviewer attempt that outlived its session. Before it, a row could
  sit `status='running'` forever (measured: 275 rows, none live, oldest 19 days) and the card behind it was
  un-dispatchable while every guard was individually correct. The row fires once per examined candidate, so the
  `-no-action` cases are outcomes of the same pass, not a second sweep: `closed` (session provably gone, attempt
  terminalized), `already-settled` (a verdict landed first and the one-way guard kept it), `live-session` (the
  liveness triple vetoed the write), `unparseable-start` (no provable age, so no action). Metadata is
  ids/counts/fixed enums only: { taskId, reviewerRunId, reworkRound, stalenessMs, outcome, source }. The reason
  sentence, the reviewer's output, and any error text never enter run-audit.
  */
  | "task:reconcile-stranded-reviewer-runs"
  /*
  FNXC:ReviewLaneDispatch 2026-11-30-01:50 (stranded-reap-noaction):
  The `-no-action` companion, so "the sweep never ran" and "the sweep ran and its scan returned nothing"
  stop being the same observation. Measured on production 2026-11-30: after the 01:10Z engine restart
  `task:reconcile-stranded-reviewer-runs` produced ZERO rows while six reviewer attempt rows sat `running`
  with `started_at` 01:03–01:29 — older than the 30-minute floor — and no `agent_task_sessions` row behind
  them. The engine journal showed the maintenance pass 381 times since 01:10Z and never mentioned this
  step, and every one of those passes wrote no row of any kind, so the silence had no owner.
  Emitted once per pass (window-bounded) that ended without a per-candidate row: the scan returned nothing,
  every scanned row was pre-filtered (deleted / userPaused / disappeared), the pass was withheld by
  global/engine pause, or the scan threw. Metadata is ids/counts/fixed enums only:
  { scannedCount, candidateCount, floorMs, limit, outcome } where `outcome` is
  `no-candidates` | `global-paused` | `engine-paused` | `scan-failed`, and `scannedCount`/`candidateCount`
  are null — never a guessed zero — on the two arms that never reached a scan. No run id, no card title,
  no error text, no path. Deliberately OUTSIDE `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`: that catalogue is
  locked table-for-table against the doc's table rows, and this is documented as prose in
  `docs/run-audit.md`, exactly like RUFU-273's and RUFU-318's `-no-action` pairs.
  */
  | "task:reconcile-stranded-reviewer-runs-no-action"
  /**
   * Rewrites orphaned `pending` step results to `failed`. Metadata is ids/counts/outcomes-only:
   * { taskId, column, orphanedCount, resultCount, lifecycleStatus, needsOperatorBypass }.
   * `lifecycleStatus` (STAS-299) is the status the card ends the sweep with — `failed` only where a
   * hold-lane card was stamped, otherwise the status it already reported, or null.
   */
  | "task:reconcile-orphaned-pending-step-results"
  /* FNXC:TaskQueueBoostEncoding 2026-12-21-23:35: bounded shape-only queue-rank repair; outside the curated catalogue. */
  | "task:reconcile-queue-boost-encoding"
  /**
   * FNXC:OrphanedPendingAdmission 2026-12-04-15:33 (RUFU-402):
   * The sweep DECLINED an FN-8492 rewrite — this row records a declined rewrite, never a repair and
   * never an approval. It fires only where a rewrite was genuinely due (an orphaned `pending` row was
   * found) and was withheld because the card can no longer be protected by the merge gate: it rests in
   * a complete-role lane, or it carries a durable merge record. Without this partner the decline was
   * an invisible write-less decision — the same observability gap RUFU-276 closed for the merge-retry
   * deferral.
   * Metadata is ids/counts/fixed-enum only:
   * { taskId, column, reason: "terminal-column" | "durable-merge-record", pendingCount }.
   * `pendingCount` is the orphanedCount the sweep declined to write; terminal wins when both vetoes apply.
   * No gate names, no step output, no commit SHAs, no error prose.
   */
  | "task:reconcile-orphaned-pending-step-results-no-action"
  /** Receipt-backed automatic waiver of an orphaned required singular code-review callback. */
  | "task:stale-review-callback-waived"
  /**
   * Rewrites already-persisted singular content approvals that lack review-input proof to failed.
   * Metadata is ids/counts/outcomes-only:
   * { taskId, column, workflowStepId, repairedCount, resultCount, needsOperatorBypass }.
   */
  | "task:reconcile-unproven-review-approval"
  /* FNXC:StalledCardWatchdog 2026-07-26-19:40: detect-only backstop — a non-terminal card with no
     live session and no queued continuation that has not moved past the stall floor. */
  | "task:stall-watchdog-detected"
  /**
   * FNXC:MergeQueue 2026-07-15-10:05:
   * Wedged single-flight merge reclaim. Metadata ids/outcomes-only:
   * { taskId, reason, silenceMs?, limitMs, status?, column? }.
   */
  | "task:reconcile-wedged-active-merge"
  /** Metadata: { taskId, branch, worktree, checkedOutBy, executionStartedAt, executionAgeMs, graceMs, liveWorktreeBoundBranch, reason } */
  | "task:reclaim-self-owned-branch-conflict-no-action"
  | "task:orphan-detected-no-action"
  /*
  FNXC:OrphanWipSlotRelease 2026-12-15-18:36 (RUFU-1209):
  The GRANTED/routed disposition of the proof-gated orphan-WIP owner
  (`recoverOrphanedExecutions`). The withheld half keeps its existing meaning on
  `task:orphan-detected-no-action` (now carrying a closed `refusal` code). Metadata is
  ids/fixed enums only: { taskId, disposition, outcome, authorityVerdict? }, where
  disposition is `failed-park` | `execution-rearm`, outcome is `granted` | `refused`,
  and authorityVerdict is the re-arm authority's own outcome token (never paraphrased).
  Paths, branch names, error prose, and the park sentence never enter the row; the
  operator sentence lives on the card's own row and History line.
  */
  | "task:orphan-wip-slot-released"
  | "task:reattach-orphaned-execution"
  /** Metadata: { taskId, cycleCount, windowMs, lastMoveSource } */
  | "task:dispatch-oscillation-terminalized"
  /** Metadata: { taskId, cycleCount, maxCycles, progressSignature, failureValue } */
  | "task:execution-dispatch-loop-terminalized"
  /*
  FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
  The merge lane's bounded no-progress verdict — the FN-7863 analogue for merges. Written once per
  terminal park when consecutive merge attempts produced no forward progress at the ceiling. Metadata
  is ids/counts/fixed enums only; the work signature is the bounded progress JSON the evaluator
  computed, and the operator sentence lives on the card's own row and History line, never in the row.
  */
  | "task:merge-no-progress-terminalized"
  /** Metadata: { taskId, blocker, source, priorColumn, priorStatus } */
  | "task:completed-blocked-parked"
  /** Metadata: { taskId, priorColumn, priorStatus, source } */
  | "task:completed-blocked-advanced"
  /*
  FNXC:TaskVerificationRequest 2026-12-14-13:20 (RUFU-1442):
  The detached verification owner (`execution/detached-verification-runner.ts`, registered as the
  `reconcile-stale-verification-requests` sweep). `task:detached-verification-run` records one claimed
  and run request, `task:detached-verification-rejected` one terminal rejection (no usable checkout,
  missing task row, or a dead runner's stale reclaim). Metadata is ids/fixed enums only
  (`taskId`, `requestId`, `outcome` passed|failed / `reason`); the command text, stdout, stderr, and
  paths never enter the row. Deliberately OUTSIDE the curated delivery-pipeline catalogue; prose
  documented in docs/run-audit.md.
  */
  | "task:detached-verification-run"
  | "task:detached-verification-rejected"
  /* FNXC:TaskQueueOrder 2026-09-17-12:07: historical compatibility only. FN-509 retired the starved
     refinement priority nudge with the priority system, so no live engine path emits this event;
     the union member is kept so persisted rows remain readable. */
  | "task:auto-recover-starved-refinement"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   rawDiffFileCount: number;
   *   attributedFileCount: number;
   *   foreignCommitCount: number;
   *   foreignCommitShas: string[];   // capped at 5; positively-attributed FOREIGN cards only
   *   nonAttributedCommitCount: number;
   *   source: "post-session" | "unspecified" | "scope-leak-guard";
   * }
   * ```
   * RUFU-669 records the third bucket separately and pins what `foreignCommitShas` may hold: commits
   * that name no card at all are counted in `nonAttributedCommitCount` and are NEVER listed in
   * `foreignCommitShas`, because that array is the operator's answer to "whose work is on this branch".
   * A card's own commits appear in neither — an own commit must never be reported as contamination, and
   * when unattributed commits are the only non-own work the row still fires (the file gap is real) but
   * reports `foreignCommitCount: 0`. The only array key stays `foreignCommitShas`, capped at 5 items and
   * holding commit SHAs, never subjects.
   */
  | "task:worktree-contamination-detected"
  /** Metadata: { taskId, pausedAgeMs, blockedFollowerIds: string[], previousPausedReason: string | null } */
  | "task:auto-rebound-paused-scope-decay"
  /*
   * FNXC:RunAudit 2026-07-26-16:50:
   * The four `task:auto-archive*-meta-*` event types were removed with the meta-task auto-archive
   * sweeps that emitted them (title-regex classification archived live cards). Historic rows may
   * still exist in old databases; readers must tolerate unknown stored types rather than have these
   * names reinstated in the union.
   */
  /** Metadata: { holderIds: string[], followerCount: number, windowMs: number, blockedGrowth: number } */
  | "task:auto-board-stall-broken"
  /** Metadata: { holderIds: string[], followerCount: number, windowMs: number, ntfyDispatched: boolean } */
  | "task:auto-board-stall-unrecovered"
  /** Metadata: { errors: string[], lastCheckedAt: string | null, notificationDispatched: boolean } */
  | "task:auto-db-corruption-detected"
  /**
   * Per-lane runtime/provider/model selection telemetry, emitted once per
   * `createResolvedAgentSession` call. Target is the resolved runtime id
   * (e.g., `"pi"`, `"mock"`, `"hermes"`).
   *
   * Metadata shape:
   * ```ts
   * {
   *   sessionPurpose: SessionPurpose;        // canonical lane label
   *   runtimeId: string;                     // resolved runtime id (same as target)
   *   wasConfigured: boolean;                // runtime was explicitly configured (vs default fallback)
   *   provider: string | null;               // resolved AI provider id (null when not yet set)
   *   modelId: string | null;                // resolved model id (null when not yet set)
   *   mockProviderActive: boolean;           // isMockProviderId(provider) — convenience flag for test-mode assertions
   *   testModeActive: boolean;               // isTestModeActive(settings) at resolution time
   *   runtimeHint?: string;                  // raw runtime hint when present
   * }
   * ```
   */
  | "session:runtime-resolved"
  /**
   * FNXC:GrokCliRouting 2026-07-22-15:10:
   * A deferred grok-cli fallback engaged at prompt time: the primary model failed with a
   * retryable model-selection error and the session swapped onto the Grok CLI runtime with
   * the deferred fallback model. Metadata is ids/outcomes-only:
   * `{ sessionPurpose, primaryProvider, primaryModelId, fallbackModelId, triggerPoint, failureCategory }`
   * — never error prose.
   */
  | "session:grok-cli-fallback-engaged"
  /**
   * FNXC:CliRuntimeRouting 2026-08-16-01:25:
   * A configured cross-runtime CLI fallback engaged once after a retryable primary failure.
   * Metadata is ids/outcomes-only: `{ sessionPurpose, primaryProvider, primaryModelId,
   * fallbackProvider, fallbackModelId, triggerPoint, failureCategory, contextTransferred }`.
   * It never stores the primary error or transferred conversation text.
   */
  | "session:cross-runtime-fallback-engaged"
  /**
   * FNXC:AgentReflectionTelemetry 2026-06-27-00:00:
   * Agent performance reflection attempts must emit durable telemetry for every generated, skipped, or failed outcome. Metadata carries ids, trigger taxonomy, counts, and outcomes only; never persist reflection summaries, insight strings, suggested-improvement text, triggerDetail, or prompt text.
   *
   * Metadata shape for `reflection:generated`:
   * ```ts
   * {
   *   agentId: string;
   *   trigger: "manual" | "periodic" | "post-task" | "user-requested";
   *   taskId?: string;
   *   reflectionId: string;
   *   tasksCompleted?: number;
   *   tasksFailed?: number;
   *   avgDurationMs?: number;
   *   commonErrorCount: number;
   *   insightCount: number;
   *   suggestedImprovementCount: number;
   * }
   * ```
   * Metadata shape for `reflection:skipped`:
   * ```ts
   * {
   *   agentId: string;
   *   trigger: "manual" | "periodic" | "post-task" | "user-requested";
   *   taskId?: string;
   *   reason: "no-history";
   * }
   * ```
   * Metadata shape for `reflection:failed`:
   * ```ts
   * {
   *   agentId: string;
   *   trigger: "manual" | "periodic" | "post-task" | "user-requested";
   *   taskId?: string;
   *   errorClass: string;
   * }
   * ```
   *
   * FNXC:AgentReflection 2026-07-04-00:00:
   * FN-7528 adds a deterministic, non-LLM post-task performance capture (AgentReflectionService.captureTaskPerformance),
   * distinct from the LLM-backed generateReflection above. `reflection:captured` fires once per completed task and stays
   * ids/counts/outcomes-only: no free-form verificationScopeReason text, insight/summary prose, or prompt text.
   * Metadata shape for `reflection:captured`:
   * ```ts
   * {
   *   agentId: string;
   *   trigger: "post-task";
   *   taskId?: string;
   *   reflectionId: string;
   *   retryReworkCount?: number;
   *   filesTouchedCount?: number;
   *   packagesTouchedCount?: number;
   *   verificationFileScoped?: boolean;
   *   durationMs?: number;
   * }
   * ```
   * Metadata shape for a skipped capture (emitted via `reflection:skipped` with `reason: "not-completed"` or `"no-history"`):
   * ```ts
   * {
   *   agentId: string;
   *   trigger: "post-task";
   *   taskId?: string;
   *   reason: "no-history" | "not-completed";
   * }
   * ```
   */
  | "reflection:generated"
  | "reflection:skipped"
  | "reflection:failed"
  | "reflection:captured"
  /*
   * FNXC:MemoryAgent 2026-08-11-09:41:
   * Memory consolidation telemetry is ids/counts/outcomes only. Completed metadata forwards the
   * closed graphRecoveryReason enum so a manifest-last inconsistent-artifact rebuild loop is
   * diagnosable; skipped reasons and failure stages are closed enums. No memory content, paths,
   * node ids, error class/message, prompt text, or reasoning may be recorded. No-op ticks emit no row.
   */
  | "memory:consolidation-completed"
  | "memory:consolidation-skipped"
  | "memory:consolidation-failed"
  /*
   * FNXC:MemoryAgent 2026-08-11-10:55:
   * FN-8933 semantic and capture telemetry remains ids/counts/outcomes-only. `memory:semantics-inferred`
   * carries edge/proposal counts; `memory:semantics-skipped` carries a closed reason; capture events
   * carry a recall record id (when created), origin, and fixed outcome/error class only. Never record
   * edge or node labels, recalled prose, prompt text, model output, or model reasoning in metadata.
   */
  | "memory:semantics-inferred"
  | "memory:semantics-skipped"
  | "memory:capture-recorded"
  | "memory:capture-failed"
  /*
   * FNXC:MemoryBudget 2026-09-29-23:56:
   * RUFU-279: long-term `MEMORY.md` grew to 594,273 bytes / 306 entries with zero `memory:*` rows in
   * the store, because every memory row was gated behind the opt-in Memory Keeper runtime lane and no
   * code path consolidated the file at all. These three rows are emitted by the default-on maintenance
   * sweep (`runLongTermMemoryMaintenance`) instead, so breach evidence no longer depends on a toggle.
   * Metadata is scope/ids/counts/fixed enums only: `scope` (project|agent), `agentId` (agent scope
   * only), byte sizes, entry counts, `budgetBytes`, `overByBytes`, boolean findings, and the closed
   * `stage` enum (read|too-large|backup|backup-scope|concurrent-write|write|verify). File paths, entry
   * text, headings, diff text, and error class/message are never recorded; the file path lives on the
   * engine log line, not in the audit row.
   */
  | "memory:long-term-over-budget"
  | "memory:long-term-consolidated"
  | "memory:long-term-consolidation-failed"
  | "task:in-review-stall-deadlock-disposed"
  | "task:in-review-stall-terminal-provider-error"
  /**
   * FNXC:StallParkReleaseBound 2026-11-23-04:05 (RUFU-877):
   * One guarded automatic arm refused to lift this card's own `in-review-stall-deadlock` park, because the
   * card has re-parked `STALL_PARK_NO_ATTEMPT_PARK_LIMIT` times with no merge attempt between the parks.
   * A withheld release is otherwise invisible - the card simply stays where it was, with the badge it
   * already had - so the refusal needs its own row or the bound reads as a quiet freeze.
   *
   * Metadata is ids/counts/fixed enums only: `{ taskId, arm, code, noAttemptParkCount, limit, notice,
   * withheldAgeMs? }`. The stall reason sentence embeds blocker prose and never enters the row; the arm
   * vocabulary is census-tested in `stall-park-release-notice.test.ts`. Declared here (not cast in) for
   * RUFU-263's reason: a row written under a name no schema lists cannot be queried with confidence.
   */
  | "task:stall-park-release-withheld"
  | "task:finalize-unproven-blocked"
  /**
   * FNXC:RunAudit 2026-08-20-02:02:
   * Records one terminal park when a workflow merge boundary cannot be proven, at the retry
   * boundary or graph-terminal park. Metadata is { taskId, nodeId, failureValue, source,
   * reasonCode?, missingInstanceCount?, priorColumn, priorStatus, outcome }; it is strictly
   * ids/counts/outcomes-only and never includes reason prose, instance IDs, or error text.
   * This is best-effort telemetry: an absent, failed, or hung write must not alter, block, or
   * stall the terminal park.
   */
  | "task:merge-boundary-unproven-parked"
  /** FNXC:WorkflowMergeRecovery 2026-09-20-19:38: Self-healing resumes a historic proofless park only after durable unfinished work and lifecycle ownership are re-verified. Metadata is ids/outcomes-only. */
  | "task:merge-boundary-evidence-recovered"
  /**
   * FNXC:ZeroCommitLandingProof 2026-09-25-12:20 (RUFU-274):
   * One finalization lane refused to finalize a card whose branch carried zero commits while a checkout
   * still held work (or could not be classified). Metadata is { taskId, source, code, pathCount,
   * contentBasis, aheadCommitCount, pointersPreserved } — ids/counts/fixed enums only, never file paths
   * or content. Emitted best-effort: a hostile audit sink cannot change the refusal.
   */
  | "task:zero-commit-landing-proof-refused"
  /** FNXC:ZeroCommitLandingProof 2026-09-25-12:20 (RUFU-274): zero-ness or content could not be proven, so the lane deferred rather than finalizing. Metadata is ids/counts/fixed enums only. */
  | "task:zero-commit-landing-proof-deferred"
  /**
   * FNXC:StoredTextCharset 2026-12-15-14:20 (RUFU-1098):
   * One report-only stored-text census pass over the local task mirrors and memory files. Metadata is
   * ids/counts/fixed enums only: { scanned, cardsWithFindings, byField, distinctCodePoints, outcome,
   * source }. The scanned prose, offending characters, file contents and per-card findings never enter
   * the row — findings travel on the card History line and the mailbox notice, which is where the
   * operator reads. Emitted through the FN-9175 bounded seam: a hostile sink changes no announcement,
   * moves no column and changes no status. Deliberately OUTSIDE the curated delivery-pipeline
   * catalogue; documented as prose in docs/run-audit.md (RUFU-462's shape).
   */
  | "task:stored-text-nonlatin-census"
  /**
   * FNXC:CompletionClaimEvidence 2026-12-03-09:05 (RUFU-484):
   * A completion claim cited a commit SHA or a file path that the repository could not corroborate, at
   * claim intake (`fn_task_done`) or at delivery finalization. Metadata is { taskId, source, outcome,
   * claimFingerprint, citedShaCount, citedPathCount, per-finding-code counts,
   * shaOnIntegrationRefCount, squashCorroboratedCount, blockingFindingCount, refusedShas (<=10),
   * refusedPaths (<=10), integrationRef, reason, notice } — ids/counts/fixed enums/capped citation lists
   * only; claim prose, diff text, and commit messages never enter run-audit. A refusal is a human wait:
   * no status, no column move, no merge side effect. SHA corroboration is a ladder (ref ancestry ->
   * recorded landed commit -> the canonical `Fusion-Task-Id` squash-landing proof plus commit ownership),
   * because a `git merge --squash` land leaves quoted pre-squash commits non-ancestral by construction.
   */
  | "task:completion-claim-evidence-refused"
  /** FNXC:ZeroCommitLandingProof 2026-09-25-12:20 (RUFU-274): a re-probe showed the cause of a durable uncommitted-work hold is gone and the hold was cleared. Metadata is { taskId, source, priorCode } only. */
  | "task:zero-commit-landing-proof-cleared"
  /**
   * FNXC:DefaultBranchLandingProof 2026-11-05-16:44 (RUFU-702):
   * A landing authority refused to finalize a card whose recorded delivery its resolved DEFAULT branch
   * cannot substantiate. Metadata is { taskId, source, integrationBranch, recordedSha, refusalCode,
   * conflictCount, ancestryOutcome, patchEquivalentOutcome } — ids/counts/fixed enums only; the refusal
   * sentence lives on the card's History row, review findings and diff content never enter run-audit.
   */
  | "task:finalization-landing-proof-refused"
  /** FNXC:DefaultBranchLandingProof 2026-11-05-16:44 (RUFU-702): integration ref or landing evidence unreadable, so the door deferred rather than refusing. Metadata is { taskId, source, integrationBranch, integrationRefReadable, recordedSha, reason } only. */
  | "task:finalization-landing-proof-deferred"
  /**
   * FNXC:LandedTruthCensus 2026-11-05-16:44 (RUFU-702):
   * The startup + periodic census found a card sitting in a complete-role lane whose delivery the
   * default branch cannot substantiate. Metadata is { taskId, integrationBranch, recordedSha,
   * branchRef, refusalCode, proofKind, conflictCount, landedShaOnIntegration, repairExecuted, repair }
   * — ids/counts/fixed enums only; commit subjects, touched files, and task prose never enter run-audit.
   */
  | "task:done-landing-unproven"
  /**
   * FNXC:LandedTruthReopen 2026-11-06-09:55 (RUFU-702):
   * An operator reopened exactly ONE card out of a terminal lane through the landing-proof seam, after the
   * default branch refused its recorded delivery. The only backward move this family can make, and it is
   * human-attributed — lifecycle containment (FN-207/FN-217) forbids an automatic one. Metadata is
   * { taskId, fromColumn, toColumn, integrationBranch, recordedSha, branchRef, refusalCode, conflictCount,
   * outcome } — ids/columns/fixed enums/counts only; the refusal sentence lives on the card's History row.
   */
  | "task:landing-unproven-reopened"
  /** FNXC:MergeExecutionExclusion 2026-08-23-08:25: FN-180 records live-execution admission deferrals with ids and fixed signal/source/outcome enums only. */
  | "task:merge-admission-deferred-live-execution"
  /**
   * FNXC:MergePublishBeforeFinalize 2026-10-10-00:45 (RUFU-346):
   * The merge lane offered its durable landing to the remote from INSIDE finalization, because required
   * post-merge evidence blocks the `done` move (RUFU-337 F-6: publish used to run strictly after
   * `finalizeTask`, so every blocked or deferred arm returned before it). One row per attempt that
   * reached the push step. Metadata is ids/fixed enums/booleans only
   * (`taskId`, `outcome` `pushed`|`not-pushed`, `landingProof` `lane`|`recorded`); the push itself keeps
   * writing its own `push:origin` row, so this row explains WHY a push exists on a card that never
   * completed, never the transport detail. Best-effort: a hostile sink cannot change the publish.
   */
  | "task:merge-publish-before-finalize"
  /**
   * FNXC:MergePublishBeforeFinalize 2026-10-10-00:45 (RUFU-346):
   * A pre-finalization publish was withheld, which is the half that matters for "why is landed work not
   * on the remote?": the card is blocked on evidence AND nobody offered the push. Names the fixed hold
   * code (`hold` from the `MergePublishHold` vocabulary: `policy-disabled`, `global-pause`, `task-paused`,
   * `auto-merge-off`, `destination-changed`, `landing-proof-unproven`, `task-unavailable`,
   * `authorization-unavailable`, `merge-aborted`, `push-failed`) plus `landingProof`, `landingProven`, and
   * `reachedPush`. Never a remote URL, ref tip, error message, or spec prose; `push-failed` says only that
   * the push step ran and threw — its detail stays in the engine log and the `push:origin` row.
   */
  | "task:merge-publish-before-finalize-unavailable"
  /**
   * FNXC:MergePublish 2026-10-31-22:57 (RUFU-338 F-4):
   * The project's own publish policy withheld publication of landed work, and no other record would say
   * so. RUFU-337 F-4 measured the silence: `pushAfterMerge` defaults to false, so an ordinary merge with
   * publishing off reached its terminal lane having written ZERO rows — the `-unavailable` pair above is
   * recorded only on the arms that refuse completion on required post-merge evidence, and `push:origin`
   * is written only by a push that ran. So "publish disabled by config" was indistinguishable from a
   * merge-lane dispatch failure without reading the policy source. This row is that missing trace: one
   * per withheld publish, on every lane, emitted at the decision point. Metadata is ids/fixed enums only
   * (`taskId`, `lane` `single-repo`|`workspace`, `reasonCode` `setting-disabled`|`merge-strategy-suppressed`)
   * — never a remote URL, ref tip, branch, or error text. It is deliberately NOT emitted alongside the
   * evidence-blocked arm's `-unavailable` row for the same policy fact: the bound is one policy row per
   * withheld publish, never zero and never two. Deliberately outside the curated delivery-pipeline
   * catalogue (same shape as RUFU-346's pair), documented as prose in `docs/run-audit.md`.
   */
  | "task:merge-publish-policy-skipped"
  /** FNXC:ConfirmedMergeFinalization 2026-08-23-08:25: FN-180 records counts-only reconciliation of stale checklist state after durable merge proof. */
  | "task:reconcile-confirmed-merge-checklist"
  /**
   * FN-5490/FN-5517/FN-5526/FN-5540 lost-work guard: the merger or self-heal
   * sweep refused to finalize a task as no-op because its record claimed
   * `modifiedFiles` while no commit landed. Task is moved back to todo with
   * progress preserved instead of silently clearing modifiedFiles to [].
   * Metadata: { modifiedFilesCount, classification, baseRef? }
   */
  | "task:finalize-lost-work-blocked"
  /**
   * FNXC:Lifecycle 2026-06-14-20:16:
   * FN-6461 records every no-op finalize lane that refuses to mark a no-commits task done because incomplete/skipped steps outweigh completed work.
   * Metadata: { reason, doneCount, incompleteCount, classification?, baseRef?, lane }
   */
  | "task:no-commits-finalize-blocked-incomplete-steps"
  /**
   * FNXC:Lifecycle 2026-07-16-00:00:
   * FN-8141: the AI empty-merge lane refused to finalize a commit-expected task `done` because its
   * branch had no net changes vs the integration tip AND no positive proof the work already landed
   * (commits reverted/lost). The task is moved back to `todo` with progress preserved for operator review.
   * Metadata: { reason, branch, integrationBranch, lane, baseCommitSha?, hadPriorNoOpProof? }
   */
  | "task:empty-merge-finalize-blocked-no-landed-proof"
  /**
   * FNXC:EmptyLandEvidence 2026-09-25-10:55:
   * RUFU-293: an "empty land" verdict (the merge agent committed nothing) was contradicted by
   * read-only branch evidence — the branch still contributes unapplied content, so the merge lane
   * malfunctioned and the work is NOT reverted/lost. Emitted by whichever door caught it
   * (`lane`: ai-empty-merge | ai-empty-merge-workspace | self-healing-stall-deadlock).
   * Metadata: { taskId, lane, evidence, aheadCount?, filesChanged?, insertions?, deletions?, repoCount?, landedCount? }
   */
  | "task:empty-land-contradiction-detected"
  | "task:integrity-reconcile-modified-files"
  | "task:integrity-warning"
  /** FN-5092 watchdog: stale `status: "merging"` / `"merging-pr"` cleared on a workflow Complete task. Metadata: { previousColumn, previousStatus, ageMs, mergeConfirmed?: boolean } */
  | "task:auto-recover-stale-merger-status"
  | "auto-recovery:classify-decision"
  | "auto-recovery:retry-issued"
  | "auto-recovery:ai-session-spawned"
  | "auto-recovery:pause-because-destructive-ambiguity"
  /** FNXC:RecoveryOwnership 2026-10-06-15:14: FN-9512 surfaces a consumed bounded recovery budget separately from a deliberate hold. */
  | "auto-recovery:retry-budget-escalated"
  | "contamination:retry-issued"
  | "contamination:irreducible-pause"
  | "message-delivery:retry-issued"
  | "message-delivery:park"
  | "branch-worktree:auto-requeue"
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-13:25 (#2797 review):
  Emitted when the branch-worktree auto-requeue cannot resolve a rebound destination from the task's
  own workflow. The requeue is SKIPPED rather than aimed at the legacy `todo`, because `moveTask`
  rejects a column the board does not declare and the resulting throw left the task parked with no
  record at all. Metadata stays ids/outcomes-only.
  */
  | "branch-worktree:auto-requeue-skipped"
  | "branch-worktree:ai-session-spawned"
  | "branch-worktree:irreducible-pause"
  | "branch-worktree:foreign-branch-discarded"
  | "document:write"
  | "workflow-step:result"
  | "agent:create:requested"
  | "agent:create:approved"
  | "agent:create:denied"
  | "agent:delete:requested"
  | "agent:delete:approved"
  | "agent:delete:denied"
  | "task:pr-conflict-reclaim"
  /**
   * Metadata shape:
   * ```ts
   * {
   *   path: string;
   *   existingHolder: string;
   *   requestingTaskId: string;
   *   phase: "acquire" | "rehydrate" | "release";
   * }
   * ```
   */
  | "worktree:pool-double-lease-detected"
  | "room:ambiguity:branch"
  | "room:coordination:branch"
  /**
   * FN-5627: Auto-merge fast-path refused to promote in-review → done because
   * `task.mergeDetails.commitSha` is not reachable from the integration branch
   * tip, indicating the merger persisted `mergeConfirmed: true` before the
   * ref-advance actually landed (TOCTOU window in merger.ts ~9762 vs ~9845).
   * Emitted on TERMINAL refusal only — when `mergeRetries` has reached
   * `MAX_AUTO_MERGE_RETRIES` and the task is parked in in-review with
   * `status: "failed"` for manual review.
   * Metadata: { taskId, commitSha, integrationBranch, reason, diagnostic, mergeRetries, budgetExhausted }
   */
  | "merger:fast-path-blocked-foreign-commit"
  /**
   * FN-5627: Auto-recoverable variant of the fast-path refusal. The gate cleared
   * the poisoned mergeDetails fields (commitSha/mergedAt/landedFiles/etc.) and
   * re-enqueued the task for a fresh `aiMergeTask` attempt. Emitted on each
   * recoverable refusal until `mergeRetries` reaches
   * `MAX_AUTO_MERGE_RETRIES`, at which point the next refusal switches to
   * `merger:fast-path-blocked-foreign-commit` and parks as failed.
   * Metadata: { taskId, commitSha, integrationBranch, reason, diagnostic, mergeRetries, maxRetries }
   */
  | "merger:fast-path-auto-recovered"
  /**
   * FN-5627 follow-up: self-healing recovered an `in-review` task that was
   * stuck at `mergeRetries >= MAX_AUTO_MERGE_RETRIES` with `status='failed'`
   * due to a TRANSIENT merge failure class (`target-not-queued` lease
   * handoff race, or spurious same-SHA concurrent-advance left over from
   * pre-FN-5627 code). The sweep reset `mergeRetries` to 0, cleared
   * `status`/`error`, incremented `mergeDetails.transientRecoveryCount`,
   * and re-enqueued the task via `requeueForAutoMerge`. Bounded by
   * `MAX_TRANSIENT_MERGE_RECOVERIES` (2). Once exhausted, the task stays
   * parked as `failed` for manual review.
   * Metadata: { taskId, transientClass, mergeRetries, recoveryCount, errorSnippet }
   */
  | "merger:transient-failure-auto-recovered"
  /** Metadata: { taskId, transientClass, recoveryCount, maxRecoveries, errorSnippet } */
  | "merger:transient-failure-budget-exhausted"
  /** Goal anchoring observability events (FN-5655). */
  | "goal:injection-applied"
  | "goal:injection-skipped"
  | "goal:retrieval-invoked"
  /**
   * Goal injection diagnostic event (FN-5658).
   * Metadata: { lane, outcome, goalCount, goalIds, truncated, reason?, errorClass?, runId?, agentId?, taskId? }
   */
  | "prompt:goal-injection"
  /**
   * FNXC:PlannerOverseer 2026-07-04-15:00:
   * FN-7514 no-action event: the planner overseer's per-task oversight loop
   * (`PlannerRecoveryController.tick`) withheld ALL action (no steering,
   * retry, targeted-fix, or pending confirmation) because the task is either
   * user-paused or ineligible for auto-merge processing per the FN-5147
   * `autoMerge:false` / PR-based human-review terminal contract
   * (`allowsAutoMergeProcessing`). Emitted at most once per
   * (taskId, withheld reason) transition — not on every poll while the
   * withheld state persists unchanged.
   * Metadata: { taskId: string; reason: "user-paused" | "auto-merge-off-human-review"; stage?: string; oversightLevel?: string }
   */
  | "overseer:oversight-withheld-human-control"
  /**
   * FNXC:Lifecycle 2026-07-16-10:30:
   * FN-8141 no-action event: a stranded-completed promoter (`recoverCompletedTasks` stuck-in-progress
   * sweep OR `recoverStrandedCompletedTodoTasks` stranded-todo sweep in self-healing.ts) withheld
   * promotion of an all-steps-done/skipped task because its most recent execution-outcome in the
   * durable task log was a failure/refusal park (`evaluateCompletedPromotionFailureProvenance`).
   * Emitted at most once per taskId while the blocking provenance persists (deduped in-memory).
   * Metadata: { taskId, reason: "failure-provenance", sweep: "stuck-in-progress" | "stranded-todo", marker?: string }
   */
  /**
   * FNXC:StrandedContinuationReclaim 2026-09-22-14:21 (RUFU-263):
   * The stranded-continuation reclaim sweep (FN-8901/FN-8902) — all three members, declared together
   * because a caller that routes on a verdict emits whichever of the three its disposition names, and an
   * undeclared literal only surfaces at runtime as an event row that no schema lists. `-requeued` and
   * `-retired` shipped cast rather than declared; the no-action sibling is where that gap was noticed.
   *
   * `-requeued`: a stranded continuation was forced back to a claimable state. `-retired`: its task can no
   * longer run it (missing/terminal), so the row was cancelled instead.
   *
   * `-no-action`: the sweep found a `held` continuation whose wait is REAL and therefore DEFERRED it on a
   * durable `retryAfter` ladder instead of re-queueing it every maintenance pass. The row keeps its state
   * and its `blockedReason`; this row is the only record that the sweep saw the condition and deliberately
   * withheld recovery. Emitted at most once per (taskId, nodeId, state, blockedReason) condition while it
   * persists (deduped in-memory; the durable bound is the deferral itself).
   * Metadata: { taskId, workItemId, nodeId, kind, priorState, reason, stalenessMs, nextCheckAt }
   */
  | "workflowWorkItem:reconcile-stranded-requeued"
  | "workflowWorkItem:reconcile-stranded-retired"
  | "workflowWorkItem:reconcile-stranded-no-action"
  /**
   * FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299):
   * Two rows that make a bounded deferral observable, because before them the difference between "the ladder
   * is working" and "the ladder has run out and the card is hidden from every due-gated reader" existed
   * nowhere except in reconstructing the absence of anything else.
   *
   * `-defer-sustained`: a deferral that RE-APPLIED the top rung — the ladder has saturated. Written on EVERY
   * saturated pass, not deduped, because counting these rows is the point: "how many times has the widest rung
   * been applied?" was the question the symptom report could not answer. It is not the retry-storm shape the
   * other memos bound — a saturated row sits in the future for the whole rung, so this sweep can only reach the
   * row about once per rung (~4 rows/day/card); the mechanism being measured rate-limits its own telemetry.
   * `deferralAgeMs` is NULL when the row saturated a ladder written before the `deferred_since` anchor existed:
   * unknown, deliberately not reported as a zero-age episode. The episode's single `[recovery]` card-history
   * line is bounded separately by the `strandedContinuationDeferralSustained` memo (process-local, so a restart
   * may re-announce one line), because the card is the channel RUFU-263 flooded — 782 identical lines on one
   * card while the card itself never moved.
   * Metadata: { taskId, workItemId, nodeId, kind, priorState, reason, stalenessMs, deferralAgeMs, rungMs, deferredSince }
   *
   * `-revealed`: the episode passed `RECLAIM_DEFERRAL_HORIZON_MS`, so the sweep cleared its own `retryAfter`
   * and anchor and the row is durably due again. The card keeps its state and `blockedReason` — this is the
   * deferral being refused, not the wait being reclaimed. Emitted only when the clearing compare-and-set
   * landed (asserted on the returned row), which is also what bounds it to one row per episode: the cleared
   * anchor is the fact that made it true.
   * Metadata: { taskId, workItemId, nodeId, kind, priorState, reason, stalenessMs, deferralAgeMs }
   *
   * The reveal also writes exactly one `[recovery]` card-history line. It needs no memo because clearing the
   * anchor is itself the durable once-per-episode marker; a failed log write is not retried, because re-announcing
   * would mean inventing a second reveal — the event row above stays the authoritative record.
   *
   * Both payloads are ids/counts/outcomes-only, the same rule as their `-no-action` sibling: no `blockedReason`
   * sentence, no blocker task title, no error text, no node config. `workflow-stranded-deferral-horizon.pg.test.ts`
   * asserts each row's exact payload-key set against this documentation, so a field added here without a doc
   * update fails a test rather than drifting silently.
   *
   * Both rows are written through `createRunAuditor(...).database(...)`, which forwards to the FN-9175 bounded
   * seam and owns an envelope of its own (`phase`, plus `source`/`taskLineageId` when the caller's context
   * carries them). The Metadata lists above are the PAYLOAD this sweep emits; the stored jsonb also holds the
   * envelope, which is the disagreement RUFU-314 named — `workflow-stranded-deferral-horizon.pg.test.ts` strips
   * the envelope and compares the payload, so the documented set stays checkable without pretending away.
   */
  | "workflowWorkItem:reconcile-stranded-defer-sustained"
  | "workflowWorkItem:reconcile-stranded-revealed"
  | "task:reconcile-stranded-completed-no-action"
  /**
   * FNXC:Lifecycle 2026-07-16-09:40:
   * FN-8141 no-action lifecycle event: the AI empty-merge lane vetoed a
   * zero-diff (no net changes) no-op finalize because the task's cross-stage
   * overseer memory (derived from the durable `overseer:intervention` timeline)
   * shows the MOST RECENT executor-stage signal was failed-with-incomplete-work
   * with no subsequent green completion (`evaluateNoOpFinalizeExecutorVeto`).
   * The task is moved back to `todo` with progress preserved instead of reaching
   * `done` — mirroring the FN-6461 `task:no-commits-finalize-blocked-incomplete-steps`
   * blocked lane. The move-to-todo transition takes the task out of the merge
   * lane, so the event is not re-emitted every poll (equivalent to the
   * `overseer:oversight-withheld-human-control` per-(taskId, reason) dedup).
   * Metadata (ids/outcomes-only): { reason; branch; integrationBranch; lane:
   * "ai-empty-merge"; executorSignal?; executorSignalObservedAt? }
   */
  | "overseer:no-op-finalize-vetoed-failed-executor"
  /*
  FNXC:ReviewRemediationDeclineNarration 2026-11-06-17:03 (RUFU-351):
  One row per narrated refusal to schedule a fix round for a failed pre-merge review gate. RUFU-274
  sat in review for days with a failed Code Review gate while nothing on the card said the revival
  sweep had declined it; the decline now names its class on the card and here. Declared in the
  engine's emit-side vocabulary because the emitter is the engine's own self-healing sweep — the
  curated delivery-pipeline catalogue admits only literals this union declares
  (`run-audit-catalogue.test.ts`), so an engine-emitted event that lives only in core's
  `RunAuditMutationType` cannot be catalogued. Metadata (ids/counts/fixed enums only): { taskId;
  column; code; gate; scannedCount } — refusal sentences, findings and error text never enter it.
  A round that scheduled work emits nothing, so absence means remediation is running.
  */
  | "task:review-remediation-declined"
  /*
  FNXC:ReviewRemediationDiagnosticDelivery 2026-12-18-19:05 (RUFU-902):
  One bounded row when the engine could not deliver a review-remediation diagnostic sentence to the
  card at all: the silent-decline witness or the graph-failure park History write failed on both
  attempts of the bounded delivery ladder. Distinct from the catalogued `task:review-remediation-
  declined` above, which records a NARRATED decline on a delivered round; this event records a
  FAILED DELIVERY, and it is deliberately outside the curated delivery-pipeline catalogue
  (prose-only documentation in docs/run-audit.md, precedent runtime:heap-ceiling), so
  run-audit-catalogue.test.ts stays green without a table row. Metadata is ids and fixed enums
  only: { taskId; optional workflowStepId; optional cause from the closed
  ReviewLaneRemediationDeclineCause union; outcome from the closed delivery vocabulary
  recovered-retry | undiagnosed } — the sentence, the remedy prose, and the sink error text never
  enter the row; the error detail lives in executorLog. A first-attempt success emits nothing, so
  absence means the explanation reached the card.
  */
  | "task:review-remediation-decline-undiagnosed"
  /*
  FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102):
  One bounded row per refused Retry on the merge-retry admission seam of the chat task-retry tool. Before
  this row existed the refusal wrote NOTHING: no History line, no audit row, `status` stayed null with no
  error, and no recovery sweep could see a card whose only obstacle was a missing host callback. Metadata
  is ids/counts/fixed enums only (exactly { taskId; reasonCode; source; column; resetProviderWired;
  noVerdictProviderWired }): the refusal sentence, the reason prose, findings, and diffs never enter it.
  `reasonCode` is the closed `MergeRetryAdmissionRefusalCode` set from core; `source` is the refusing
  surface (`chat-tool` here). Deliberately OUTSIDE the curated delivery-pipeline catalogue (a retry
  admission refusal is not a delivery-pipeline step), documented as prose in `docs/run-audit.md`, because
  `run-audit-catalogue.test.ts` locks that table table-for-table and an unlisted family must say so here.
  */
  | "task:merge-retry-admission-refused"
  /*
  FNXC:AssignedAgentLaneDown 2026-11-28-11:20 (RUFU-1224):
  A card whose assigned durable owner is a stopped lane reported, on its own face, that it was waiting for a
  slot — while its column had room and its owner had been `paused` with `error-retry-exhausted` for days.
  This row is the durable record of that announcement: one per published or refreshed episode (and one for a
  withdrawal), so a sustained down lane re-announces at most once per refresh floor rather than once per
  poll. Deliberately OUTSIDE the curated delivery-pipeline catalogue — the curated table is locked
  table-for-table by `run-audit-catalogue.test.ts` and this is a diagnostic, not a delivery step — documented
  as prose in `docs/run-audit.md`, the same placement as `task:planning-reseed-cycle`.
  Metadata (ids and fixed enums only): { taskId; agentId; agentState; pauseReason; outcome:
  "published"|"refreshed"|"withdrawn"; source }. The agent's `lastError`, any provider response body, model
  names and paths are unrepresentable in this key set, which is the point: the 400 that killed the lane is
  diagnostic history on the agent row and must not be laundered into an audit stream that is readable by
  anything with query access.
  */
  | "task:assigned-agent-lane-down"
  /*
  FNXC:SweepFailureAudit 2026-11-18-17:29 (RUFU-898):
  A self-healing pass that catches its OWN exception, logs one console line and returns `0` was
  indistinguishable from a healthy pass that found no work — on the board, in every card's History, and
  in every query. Measured twice, by two authors a day apart: `recoverReviewTasksWithFailedPreMergeSteps()`
  (the only owner that can rescue a review card with no verdict) carried zero audit calls across its whole
  body, and `reconcileAbandonedPlanningSessions()` arrived with the same defect in two arms (RUFU-470).
  This row names the pass-level abort. Metadata (ids/counts/fixed enums only): { sweep; outcome:
  "aborted"; candidateFailureCount } — no error class, message, stack, path, or card text; the console
  line keeps the detail. `target` is the sweep name and `task_id` stays NULL because no card is
  attributable (RUFU-430's NOT NULL lesson). Deliberately NOT a tenth `-no-action` reason: `-no-action`
  means the ladder reached a decision, an abort means it never did. Deduped per 6-hour window, in-process.
  Outside the curated delivery-pipeline catalogue by decision (a maintenance crash is not a
  delivery-pipeline step), documented as prose in `docs/run-audit.md`.
  */
  | "sweep:pass-failure"
  /*
  FNXC:SweepFailureAudit 2026-11-18-17:29 (RUFU-898):
  One card's repair threw inside a sweep and the pass continued, so the card is neither recovered nor
  declined by the ladder — before this row existed it produced no row of any kind. Metadata (ids/fixed
  enums only): { sweep; taskId; stage } where `stage` is `no-verdict-recovery` | `revive` for
  `recover-review-tasks-with-failed-pre-merge-steps` and `candidate-repair` for
  `reconcile-abandoned-planning-sessions`. `target` and `task_id` both carry the card id. Emitted through
  the FN-9175 bounded seam and deduped per (sweep, card, stage, 6-hour window), in-process. Deliberately
  NOT part of RUFU-470's nine-code refusal vocabulary — see `sweep:pass-failure` above.
  */
  | "sweep:candidate-failure"
  /*
  FNXC:PostMergeRecovery 2026-12-02-02:11 (RUFU-465 Step 4):
  One row per landed review card whose required post-merge verification gate never reported and for which no
  pass is already queued. The class had NO witness at all: `isPostMergeGateRecoveryDue` answers not-yet for a
  card whose re-check is not due, RUFU-611's terminal branch returns without dispatching, and the re-seed's
  four surfaces (auto-merge, self-healing, manual reconcile, CLI/dashboard) all stop at a card whose `status`
  is already `failed` — the very disposition the auto-replan arm writes. So a card could sit unverified and
  unreported indefinitely, which is the "the only outcome is a wedge nobody reports" condition the original
  report named. Metadata (ids/counts/fixed enums only): { taskId; column; workflowStepId; state: missing |
  pending; taskStatus; ageMs; recoveryDue: due | not-due | unknown; unreportedGateCount } — the two states are
  exactly core's no-answer verdicts (`resumable` and `blocked:pending`), because a `failed`/`REVISE`, an
  unwaived `skipped`, or a non-approval row is a report that EXISTS and already has an owner; naming those here
  would make a witness a second claimant over a card another lane is working. The gate row's `notes`, verdict
  prose, prompt text, and any error sentence are excluded because the row is written from a card that
  legitimately carries all three. The sweep is REPORT-ONLY: it writes no column, status, pause, stall field, or
  notification, so this row is the only durable trace that the card was seen waiting. Admission requires a
  landing (`mergeDetails.mergeConfirmed`) and otherwise ignores `status`; `ageMs` is the card's own waiting
  measured from its landing stamp — a never-run gate has no row clock, and an age of 0 would pin the dedupe
  bucket and turn "one row per window" into "one row per process lifetime". Cadence is bounded by that FINDING
  age (one row per additional 6-hour window of waiting), not by a wall-clock bucket, and the in-process register
  is pruned when a card's debt clears, so a regression after a resolution is nameable again. Outside the
  curated delivery-pipeline catalogue by decision (a report-only sweep is not a delivery step), documented as
  prose in `docs/run-audit.md`.
  */
 | "task:post-merge-gate-unreported"
  /*
  FNXC:PostMergeExemptionAudit 2026-12-15-12:54 (RUFU-1391):
  One row per AUDITABLE exemption release. RUFU-654 measured the gap: a landed card whose enabled post-merge
  gate held zero rows, whose finalize passes never re-seeded it, and whose only surviving symptom was a
  completion-claim refusal repeating on the finalize lane's own cadence. Core's requirement ladder exempts
  such a gate as `not-applicable`, the decision answers `finalizable`, and the pass sails past the evidence
  arm — and the exemption itself left no run-audit row anywhere, so "why did this card merge without a
  post-merge report?" was unanswerable after the fact. The emission site is the producer-unreachable
  exemption block in `auto-merge-finalization.ts`; the History sentence it keeps and this row quote the SAME
  measurement (gate, git surface, landing confirmation). Metadata (ids/enums/booleans only): { taskId;
  column; workflowStepId; notApplicableReason: producer-unreachable | no-evidence-reporter | workspace |
  delivery-shape; surface: ref-absent | ref-merged | ref-divergent | unknown | unreadable; mergeConfirmed;
  outcome: "exempted" } plus the paired withheld twin { taskId; column; outcome: "withheld"; reason:
  "ir-unresolvable"; surface; mergeConfirmed } for a pass whose conclusive observation says the surface
  released the card but whose gate set is unidentifiable. Cadence is the sibling diagnostic's: one row per
  (card, gate, reason, surface) episode per 6-hour window of the card's own landing age, never one row per
  finalize pass at the poll rate. Outside the curated delivery-pipeline catalogue by decision (an exemption
  is the absence of a delivery step, not a delivery step), documented as prose in `docs/run-audit.md`.
  */
 | "task:post-merge-gate-exempted"
  /*
  FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
  One row per explicit `DUPLICATE: <id>` marker closed against a canonical that is still live work. An
  exact marker naming a live task is a decision that has been MADE, and until this row the class had no
  terminal disposition at all: the disposition write was refused by a planning-stage predicate that reads
  the marker card's own shape as "advanced", so `status: null` stayed in a planner lane and the planning
  poll re-admitted the same marker every pass (RUFU-722 against canonical RUFU-697: redirect lines every
  ~5 minutes sustained for hours, each consuming a planning-admission slot, until an operator deleted the
  card by hand). Metadata (ids/fixed enums only): { taskId; canonicalId; outcome: "closed" | "withheld";
  reason; column } — no marker text, no spec text, no canonical title, no error prose. One row per closure
  EPISODE rather than per poll because the emission rides the accepted write: the next pass reads the
  disposition just written, is refused `already-closed` by the admission predicate, and emits nothing. The
  `withheld` arm is the reciprocal-marker pair (A names B, B names A), which is RUFU-566's cycle class and
  parks for an operator instead of closing. Outside the curated delivery-pipeline catalogue by decision (a
  duplicate call is intake hygiene, not a delivery-pipeline step), documented as prose in
  `docs/run-audit.md`.
  */
  | "task:duplicate-closed"
  /*
  FNXC:HoldReleasePassAudit 2026-11-30-13:41 (RUFU-1207 Step 2):
  ONE durable row per notable hold-release pass, because every number that decides whether a card leaves
  `todo` lived only in the process journal. Measured shape this exists to make readable without journalctl
  (proj_9326d74a133b421a, 2026-11-25T01:47:54 CET): `evaluate 1536439ms over 984 tasks
  (…, unattributed=1536439ms), fairness-queue=31, fairness-advanced=0, starved-armed=389, released=0,
  budget-truncated unevaluated=984` — a pass 150x its budget that moved nobody and left no row.
  Metadata is ids/counts/fixed enums only: { prefetchMs, prefetchChildrenMs (closed `prefetch:*` leg
  names to ms, RUFU-1406), irResolveMs, evaluateMs, phaseMs (closed bucket
  names to ms), unattributedMs, budgetMs, budgetOverrunMs (wall time beyond the TOTAL declared window:
  prefetch allowance + release budget + post-loop allowance, RUFU-1406), budgetTruncated, truncatedInPreamble,
  prefetchTruncated, unevaluatedCount, scannedCount,
  heldCandidateCount, armedFirstCount, rotatedDeferredCount, fairnessQueueCount, fairnessAdvancedCount,
  fairnessDroppedCount, starvedArmedCount, neverEvaluatedAnnouncedCount, neverEvaluatedResolvedCount,
  releasedCount, heldCount, boardReadCount, postLoopAllowanceMs, postLoopMs, postLoopWriteCount,
  postLoopWithheldCount, postLoopWithheldByPhase (closed phase names to counts) }. No card id, no reason
  prose, no path: which card starved is the History line's job, this row answers which PHASE cost what.
  `target` is the project id and `task_id` stays NULL — a pass spans the whole board, so naming one card
  would be a false claim about which one it starved. Emitted only for a pass that truncated or overran its
  declared window, deduped per (project, bucket) over the shared core wedge window (RUFU-318/RUFU-898 shape);
  an ordinary pass writes nothing. Emitted through the FN-9175 bounded seam, so telemetry can neither
  delay nor alter a release. Deliberately OUTSIDE the curated delivery-pipeline catalogue (the release
  sweep is a scheduler control loop, not a delivery-pipeline step), documented as prose in
  `docs/run-audit.md`.
  */
  | "scheduler:hold-release-pass";

// ── Filesystem mutation types ─────────────────────────────────────────────────

export const SECRET_MUTATION_TYPES = [
  "secret:read",
  "secret:create",
  "secret:update",
  "secret:delete",
  "secret:approval-requested",
  "secret:approval-granted",
  "secret:approval-denied",
  "secret:sync-push",
  "secret:sync-pull",
  "secret:env-write",
  "secret:env-write-skipped",
  "secret:env-cleanup",
  "secret:env-cleanup-skipped",
] as const;

export const SECRET_AUDIT_PLAINTEXT_FORBIDDEN_KEYS = [
  "plaintextValue",
  "value",
  "secret",
  "password",
  "ciphertext",
  "decrypted",
  "nonce",
] as const;

/**
 * Guards secret audit metadata against obvious plaintext/ciphertext payload leaks.
 *
 * This check is intentionally top-level only; nested objects are not inspected.
 */
export function assertNoSecretPlaintext(metadata?: Record<string, unknown>): void {
  if (!metadata) {
    return;
  }

  for (const key of SECRET_AUDIT_PLAINTEXT_FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(metadata, key)) {
      throw new Error("secret audit metadata may not include plaintext fields");
    }
  }
}

/**
 * Filesystem mutation metadata contracts for env-materialization events:
 * - secret:env-write -> { filename, keyCount, fingerprint, overwritePolicy, keys: string[] }
 * - secret:env-write-skipped -> { filename, reason: "disabled"|"no-secrets"|"not-gitignored"|"skip-existing"|"invalid-filename"|"no-store"|"list-failed", overwritePolicy?, checkIgnoreError?, symlink? }
 * - secret:env-cleanup -> { filename, fingerprint, reason: "fingerprint-match"|"directory-missing" }
 * - secret:env-cleanup-skipped -> { filename, reason: "fingerprint-mismatch"|"file-missing"|"no-record"|"disabled"|"stat-failed", checkError? }
 * - worktree:copy-file / worktree:copy-file-skipped -> { path, outcome, reason?, error? } (never file contents)
 *
 * FNXC:WorktreeCopyFiles 2026-06-24-00:00:
 * Worktree copy-file audit events are filesystem-domain setup diagnostics and must carry only paths/reasons, never `.env` contents or copied file bytes.
 */
export type FilesystemMutationType =
  | "file:write"
  | "file:delete"
  | "file:capture-modified"
  | "attachment:create"
  | "attachment:delete"
  | "prompt:write"
  | "prompt:update"
  | "session:write"
  | "session:delete"
  | "binary:install-requested"
  | "binary:install-success"
  | "binary:install-failed"
  | "binary:install-denied"
  | "worktree:copy-file"
  | "worktree:copy-file-skipped"
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
  `db:connection-drop-observed` records ONE store-transport drop at the lane that caught it, with the measured
  discriminators that decide who closed the socket. Metadata is ids/counts/fixed enums only: `lane`, `token`,
  `syscall`, `lagMaxMs`, `driftMaxMs`, `dropBurstCount`, `gapSincePreviousDropMs`, `elapsedInPassMs`,
  `idleTimeoutConfiguredSeconds`. SQL text, host:port, connection strings, and error prose are unrepresentable
  by construction — the token comes from a closed set in `@fusion/core`, not from the message. A cancelled
  advisory-lock wait (`55P03`) is a DIFFERENT class and is never emitted here. Prose-documented in
  `docs/run-audit.md`, deliberately outside the curated delivery-pipeline catalogue.

  `agent:heartbeat-run-closure-deferred` records that a heartbeat run's terminal close failed and the closure
  was handed to the bounded pending-closure registry instead of being lost. Metadata: `agentId`, `runId`,
  `attempt`, `ageMs`, `outcome` from `deferred`/`drained`/`dropped-already-terminal` only. Also
  prose-documented and catalogue-excluded. Both events use the FN-9175 bounded seam, so telemetry can never
  alter the drop handling or the close it reports.
  */
  | "db:connection-drop-observed"
  | "agent:heartbeat-run-closure-deferred"
  | (typeof SECRET_MUTATION_TYPES)[number];

export type SandboxMutationType = "sandbox:prepare" | "sandbox:run" | "sandbox:failure" | "sandbox:fallback";

/** Input for a git-domain audit event. */
export interface GitAuditInput {
  type: GitMutationType;
  /** Target of the mutation (e.g., branch name, worktree path, commit SHA). */
  target: string;
  /** Optional structured metadata (e.g., { branch: "fusion/fn-001", from: "main" }). */
  metadata?: Record<string, unknown>;
}

/** Input for a database-domain audit event. */
export interface DatabaseAuditInput {
  type: DatabaseMutationType;
  /** Target of the mutation (e.g., task ID, document key). */
  target: string;
  /** Optional structured metadata. */
  metadata?: Record<string, unknown>;
}

/** Input for a filesystem-domain audit event. */
export interface FilesystemAuditInput {
  type: FilesystemMutationType;
  /** Target of the mutation (e.g., file path). */
  target: string;
  /** Optional structured metadata (e.g., { size: 1234, mimeType: "image/png" }). */
  metadata?: Record<string, unknown>;
}

/** Input for a sandbox-domain audit event. */
export interface SandboxAuditInput {
  type: SandboxMutationType;
  /** Target of the mutation (e.g., backend id). */
  target: string;
  /** Optional structured metadata. */
  metadata?: Record<string, unknown>;
}

/** Interface for emitting run-audit events. */
export interface RunAuditor {
  /** Emit a git-domain audit event. No-op if no run context is available. */
  git(input: GitAuditInput): Promise<void>;
  /** Emit a database-domain audit event. No-op if no run context is available. */
  database(input: DatabaseAuditInput): Promise<void>;
  /*
  FNXC:RunAudit 2026-08-23-18:30:
  Same write as `database`, but it REPORTS whether the row landed. FN-9175 made every audit write
  swallow its sink failure, which silently broke the emitters that gate their own dedupe marker on
  a proven write (triage's plan-admission throttle sets its marker only on success so a contended
  write retries next poll). Optional on the interface so the many RunAuditor-shaped test doubles
  stay valid; `createRunAuditor` always supplies it, including on its no-op paths.
  */
  databaseWithOutcome?(input: DatabaseAuditInput): Promise<BoundedRunAuditResult>;
  /** Emit a filesystem-domain audit event. No-op if no run context is available. */
  filesystem(input: FilesystemAuditInput): Promise<void>;
  /** Emit a sandbox-domain audit event. No-op if no run context is available. */
  sandbox(input: SandboxAuditInput): Promise<void>;
}

/**
 * Create a run auditor for a given run context.
 *
 * Returns an auditor that no-ops when:
 * - `context` is null/undefined
 * - The TaskStore doesn't expose `recordRunAuditEvent` (backward compatibility)
 *
 * @param store - TaskStore instance (must expose `recordRunAuditEvent`)
 * @param context - Active run context, or null/undefined for non-run paths
 */
export function createRunAuditor(store: TaskStore, context: EngineRunContext | null | undefined): RunAuditor {
  // No-op auditor for non-run paths
  if (!context) {
    return {
      git: async () => { /* no-op */ },
      database: async () => { /* no-op */ },
      databaseWithOutcome: async () => ({ outcome: "absent" as const }),
      filesystem: async () => { /* no-op */ },
      sandbox: async () => { /* no-op */ },
    };
  }

  // Check if the store supports audit recording
  const hasRecordAuditEvent = typeof store.recordRunAuditEvent === "function";

  if (!hasRecordAuditEvent) {
    // Store hasn't been migrated to FN-1403 yet — return no-op auditor
    return {
      git: async () => { /* no-op */ },
      database: async () => { /* no-op */ },
      databaseWithOutcome: async () => ({ outcome: "absent" as const }),
      filesystem: async () => { /* no-op */ },
      sandbox: async () => { /* no-op */ },
    };
  }

  return {
    git: async (input: GitAuditInput) => {
      const eventInput: RunAuditEventInput = {
        taskId: context.taskId,
        agentId: context.agentId,
        runId: context.runId,
        domain: "git",
        mutationType: input.type,
        target: input.target,
        metadata: {
          phase: context.phase,
          ...(context.source ? { source: context.source } : {}),
          ...(context.taskLineageId ? { taskLineageId: context.taskLineageId } : {}),
          ...input.metadata,
        },
      };
      await emitBoundedRunAudit(store, eventInput);
    },

    database: async (input: DatabaseAuditInput) => {
      // Infer taskId from target when it looks like a task ID (FN-*, KB-*).
      // This handles cases like "task:update" where target is the task ID itself,
      // falling back to context.taskId when target is not a task ID (e.g., document keys).
      const inferredTaskId = input.target.startsWith("FN-") || input.target.startsWith("KB-")
        ? input.target
        : context.taskId;

      const eventInput: RunAuditEventInput = {
        taskId: inferredTaskId,
        agentId: context.agentId,
        runId: context.runId,
        domain: "database",
        mutationType: input.type,
        target: input.target,
        metadata: {
          phase: context.phase,
          ...(context.source ? { source: context.source } : {}),
          ...(context.taskLineageId ? { taskLineageId: context.taskLineageId } : {}),
          ...input.metadata,
        },
      };
      await emitBoundedRunAudit(store, eventInput);
    },

    /*
    FNXC:RunAudit 2026-08-23-18:30:
    Identical write to `database`, returning whether the row landed for the emitters that gate their
    own state on a proven write (see the interface note). Still bounded and non-throwing.
    */
    databaseWithOutcome: async (input: DatabaseAuditInput) => {
      const inferredTaskId = input.target.startsWith("FN-") || input.target.startsWith("KB-")
        ? input.target
        : context.taskId;
      return await emitBoundedRunAuditWithOutcome(store, {
        taskId: inferredTaskId,
        agentId: context.agentId,
        runId: context.runId,
        domain: "database",
        mutationType: input.type,
        target: input.target,
        metadata: {
          phase: context.phase,
          ...(context.source ? { source: context.source } : {}),
          ...(context.taskLineageId ? { taskLineageId: context.taskLineageId } : {}),
          ...input.metadata,
        },
      } as RunAuditEventInput);
    },

    filesystem: async (input: FilesystemAuditInput) => {
      const eventInput: RunAuditEventInput = {
        taskId: context.taskId,
        agentId: context.agentId,
        runId: context.runId,
        domain: "filesystem",
        mutationType: input.type,
        target: input.target,
        metadata: {
          phase: context.phase,
          ...(context.source ? { source: context.source } : {}),
          ...(context.taskLineageId ? { taskLineageId: context.taskLineageId } : {}),
          ...input.metadata,
        },
      };
      await emitBoundedRunAudit(store, eventInput);
    },

    sandbox: async (input: SandboxAuditInput) => {
      const eventInput: RunAuditEventInput = {
        taskId: context.taskId,
        agentId: context.agentId,
        runId: context.runId,
        domain: "sandbox",
        mutationType: input.type,
        target: input.target,
        metadata: {
          phase: context.phase,
          ...(context.source ? { source: context.source } : {}),
          ...(context.taskLineageId ? { taskLineageId: context.taskLineageId } : {}),
          ...input.metadata,
        },
      };
      await emitBoundedRunAudit(store, eventInput);
    },
  };
}

/**
 * Generate a synthetic run ID for executor/merger runs that don't use AgentHeartbeatRun.
 *
 * Format: "{prefix}-{taskId}-{timestamp}-{random4chars}"
 * Example: "exec-FN-001-1712345678-a1b2"
 */
export function generateSyntheticRunId(prefix: string, taskId: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${taskId}-${timestamp}-${random}`;
}
