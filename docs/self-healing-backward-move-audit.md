# Self-Healing Backward-Move Audit (FN-5335)

## Invariant
Backward lifecycle moves (in-progress → todo, in-review → in-progress/todo, in-review → paused-stuck/failed) from a maintenance sweep require **triple proof**:
1. Verified dead session — no active session registry entry for any `pathsForTask(taskId)`, no `executingTaskLock.has(taskId)`, and `this.options.isTaskActive?.(taskId) !== true`.
2. Unusable worktree — `classifyTaskWorktree(this.options.rootDir, task.worktree)` returns `{ ok: false }`, OR `task.worktree` is null and there is no registered `fusion/<id>` worktree.
3. No recent executor activity — stage staleness anchor exceeds stage grace window and there is no recent `worktree:incomplete-detected` event within the same trailing window.

Stages that cannot satisfy all three must either (a) tighten predicate to require triple proof, or (b) downgrade to annotation-only (`task:<stage>-no-action`).

## Catalog
| Method | Source line | Trigger condition | Grace source | Evidence required today | Action today | Direction | Disposition | New evidence required | New action |
|---|---:|---|---|---|---|---|---|---|---|
| recoverCompletedTasks | 1455 | in-progress + all steps terminal | n/a | step completion | move to in-review | FORWARD | keep | n/a | n/a |
| recoverStrandedCompletedTodoTasks | 1507 | todo + all steps terminal | n/a | step completion | move to in-progress (resume) | FORWARD | keep | n/a | n/a |
| recoverStaleMergingStatus | 3521 | in-review stale merging status | `staleMergingStatusMinAgeMs` | stale status + no active merge | clear status; re-enqueue eligible unpaused non-workspace task | RECONCILE + FORWARD RE-ENQUEUE | keep | paused cards never enqueue; only `merge-deadlock-detected` may clear its orphaned stamp | n/a |
| reclaimPrConflicts | 1606 | PR mergeable=conflicting | path-dependent | conflict inspect result | delegates to reclaimPrConflictForTask | RECONCILE/BACKWARD mix | keep | n/a | n/a |
| reclaimPrConflictForTask | 1622 | reclaimable conflicting PR branch | inspectConflict + usable worktree checks | active-session/usable-worktree checks only | may move in-review→todo | BACKWARD | tighten | triple proof on in-review→todo path | gate move; emit `task:reclaim-pr-conflict-no-action` |
| reclaimSelfOwnedBranchConflicts | 1772 | branch conflict self-owned | conflict inspector local checks | conflict classifier only | may move in-review→todo | BACKWARD | tighten | triple proof before backward move | gate move; emit `task:reclaim-self-owned-branch-conflict-no-action` |
| reclaimStaleActiveBranches | 2174 | stale active branch metadata | `STALE_ACTIVE_BRANCH_EXECUTION_GRACE_MS` | age + no active session + no local changes | metadata clear/prune | RECONCILE-ONLY | keep | n/a | n/a |
| reconcileCompletedTask | 2438 | done fanout cleanup | n/a | dependency unblock checks | blocker/status metadata updates | RECONCILE-ONLY | keep | n/a | n/a |
| reconcileInReviewBranchRebind | 2646 | in-review missing branch metadata | n/a | unique candidate branch proof | branch metadata rebind/clear | RECONCILE-ONLY | keep | n/a | n/a |
| reconcileTaskWorktreeMetadata | 2815 | stale task.worktree metadata | mixed (includes stale merge thresholds) | registered-worktree reconciliation | metadata fixes (+ targeted no-op move hygiene) | RECONCILE-ONLY | keep | n/a | n/a |
| autoReboundPausedScopeDecayDetailed | 2922 | paused in-progress scope holder stale beyond decay threshold | `settings.pausedScopeDecayMs` | age + scoped follower count | move to todo (preserve progress/worktree/resume state) | BACKWARD | tighten | triple proof + existing decay predicates | gate move; emit `task:auto-rebound-scope-decay-no-action` |
| surfaceDbCorruption | 3259 | db corruption marker | notification cooldown | db marker presence | notify/log | ANNOTATION-ONLY | keep | n/a | n/a |
| reconcileSelfDefeatingDependencies | 3499 | dependency self-loop | n/a | graph proof | dependency metadata repair | RECONCILE-ONLY | keep | n/a | n/a |
| reconcileDependencyCycles | 3557 | persisted dependency cycle | n/a | cycle detector | selective dependency edge repair | RECONCILE-ONLY | keep | n/a | n/a |
| reconcileStaleMergerStatus | 3702 | stale merger status | `staleMergingStatusMinAgeMs` | age/no active merge | clear status | RECONCILE-ONLY | keep | n/a | n/a |
| finalizeNoOpReviewTasks | 3750 | in-review already-on-main no-op | git landed proof | landed/no-op proof | mostly in-review→done; one in-review→todo remediation path | FORWARD + BACKWARD edge | tighten (backward edge only) | triple proof for fallback in-review→todo path | gate fallback; emit `task:finalize-no-op-review-no-action` |
| reconcileDoneTaskIntegrity | 3870 | done task integrity mismatch | n/a | integrity check | metadata/status hygiene | RECONCILE-ONLY | keep | n/a | n/a |
| recoverMergeableReviewTasks | 3996 | mergeable in-review task | merge blocker checks | merge readiness | queue/merge status writes | INTERNAL-RETRY | keep | n/a | n/a |
| recoverReviewTasksWithFailedPreMergeSteps | 4112 | failed pre-merge workflow step | maxFix budget | failed step + budget | revive via executor | INTERNAL-RETRY | keep | n/a | n/a |
| reconcileBoardStagnation | 4139 | aggregate board-stagnation premise (board-wide, never per-card) | `boardStagnationCompleteWindowHours` / `boardStagnationAdvanceWindowHours` | durable `task:move` rows in two disjoint destination classes + ≥1 live withheld-admission episode (core `liveWithheldAdmissionEpisode`) | one Mailbox notice per project per UTC day + `task:board-stagnation-notice`/`-quiescent`; per-card arming delegated to NotificationService | ANNOTATION-ONLY | keep | n/a — moves no column, writes no status/pause/boost/retry, releases no lease | n/a |
| surfaceInReviewStalls | 4281 | in-review stall reasons | `settings.taskStuckTimeoutMs`, `inReviewStallDeadlockThreshold` | stall signal + repetition | log; deadlock branch pauses/failed | BACKWARD branch | already-tightened (threshold + FN-5147) | keep existing | no change |
| surfaceDependencyBlockedTodos | 4390 | blocked todo report | reporter internals | blocked dependency snapshot | report/log | ANNOTATION-ONLY | keep | n/a | n/a |
| surfaceInReviewStalled | 4416 | quiet in-review backlog signal | `settings.inReviewStalledThresholdMs` | quiet-window signal | log only | ANNOTATION-ONLY | keep | n/a | n/a |
| surfaceStalePausedReviews | 4478 | stale paused in-review | `settings.stalePausedReviewThresholdMs` | age signal | log only | ANNOTATION-ONLY | keep | n/a | n/a |
| surfaceStalePausedTodos | 4529 | stale paused todo | `settings.stalePausedTodoThresholdMs` | age signal | log only | ANNOTATION-ONLY | keep | n/a | n/a |
| recoverInterruptedMergingTasks | 4650 | stale transient merging status | `updatedAt` age ≥ `settings.taskStuckTimeoutMs` | stale status + landed-commit detection | done finalize or status clear/requeue | FORWARD/INTERNAL-RETRY | keep | FN-8924 retained the age gate: merger-agent logs are not an orphan-proof task-scoped clock | n/a |
| recoverDoneTaskMergeMetadata | 4777 | done merge metadata drift | n/a | landed evidence + metadata gap | metadata update | RECONCILE-ONLY | keep | n/a | n/a |
| recoverMergedReviewTasks | 4937 | in-review already merged | landed commit proof | landed proof | move to done | FORWARD | keep | n/a | n/a |
| recoverStuckMergeDeadlocks (landed) | 5036 | retry-exhausted merge failed but landed | cooldown + retries | landed proof | move to done + unblock deps | FORWARD | keep | n/a | n/a |
| recoverStuckMergeDeadlocks (no-landed) | 5036 | retry-exhausted merge failed and not landed | `DEADLOCK_RECOVERY_COOLDOWN_MS` | no landed proof only | `updateTask({ paused: true })` + log | BACKWARD | tighten | triple proof before pause/fail disposition | gate pause; emit `task:stuck-merge-deadlock-no-action` |
| recoverOrphanOnlyScopeViolations | 5192 | failed scope-only orphan but landed | landed proof | parsed scope payload + landed proof | move to done or failed-blocked | FORWARD/RECONCILE | keep | n/a | n/a |
| recoverAlreadyMergedReviewTasks | 5350 | retry-exhausted failed review but landed | retries threshold | landed proof | move to done | FORWARD | keep | n/a | n/a |
| recoverCompletionHandoffLimbo | 5473 | in-review no handoff state after task_done | `COMPLETION_HANDOFF_LIMBO_GRACE_MS` | done-marker age + no active task + merge blocker absent + retry cap | requeue merge or fail-exhausted | already proof-gated | already-tightened (FN-4999) | keep | no change |
| recoverBranchMisboundInReviewTasks | 5581 | in-review failed merge lineage misbound but landed | retries threshold | classifyOwnedLandedEvidence proof | move to done | FORWARD | keep | n/a | n/a |
| recoverForeignOnlyContaminatedInReviewTasks | 5692 | foreign-only contamination | retries/config gates | contamination attribution proof | reanchor/requeue or annotate | INTERNAL-RETRY | keep | n/a | n/a |
| recoverMisclassifiedFailures | 5789 | in-review failed but no merge blocker and all steps done | n/a | completed steps + no blocker | clear status/error | RECONCILE-ONLY | keep | n/a | n/a |
| recoverOrphanedExecutions | 5991 | stale in-progress no active execution | `ORPHANED_EXECUTION_RECOVERY_GRACE_MS` / `ORPHANED_WITH_WORKTREE_GRACE_MS` | CLOSED proof ladder (RUFU-1209): operator/user-pause + auto-merge guards, scope markers (workspace/dependency/overlap), canonical liveness triple, active-continuation discriminator (fail-closed), heartbeat + run-audit recency, RUFU-425 lane-leg probe, destructive-class delivery proof LAST | in-place `failed` park (RUFU-362 atom releases the slot) or route to the re-arm authority; withheld candidates keep the annotation event + closed `refusal` code | BACKWARD (in-place status only; no column move) | tightened (RUFU-1209, supersedes FN-5337 annotation-only) | keep | emits `task:orphan-wip-slot-released` per granted disposition and `task:orphan-detected-no-action` + `refusal` per withheld candidate; never clears worktree/branch/sessionFile/step fields; `unknown` delivery proof refuses, never reads as empty |
| recoverAgentsRunningOnInactiveTasks | 6089 | agent runtime drift | agent heartbeat ages | agent-store runtime checks | end/restart agents | RECONCILE-ONLY | keep | n/a | n/a |
| recoverDriftedAgentTaskLinks | 6126 | agent assigned to terminal/missing task | n/a | task-link mismatch | clear assignment | RECONCILE-ONLY | keep | n/a | n/a |
| recoverOrphanedAgents | 6180 | dead parent/direct-report linkage | n/a | org topology checks | pause/delete/reparent decisions | RECONCILE-ONLY | keep | n/a | n/a |
| recoverStaleHeartbeatRuns | 6372 | stale heartbeat run records | run age thresholds | pid/age mismatch | terminate run records | RECONCILE-ONLY | keep | n/a | n/a |
| recoverMissingWorktreeReviewFailures | 6516 | in-review failed OR merge-active (`merging`/`merging-pr`/`merging-fix`) session-start missing/unusable worktree, OR an in-review failed workspace member-checkout-missing capture refusal (RUFU-466) | classifier-based | error classifier proof only | autoRecover clears the park IN PLACE | BACKWARD | tightened | triple proof + classifier proof + `allowsAutoMergeProcessing` | gate requeue; emit `task:missing-worktree-review-no-action` or `task:reconcile-missing-worktree-merge-active-no-action`; successful merge-active recovery clears `worktree`/`branch`/`sessionFile`, resets the worktree-session retry budget, increments `recoveryRetryCount` as the bounded stale-metadata clear counter, emits `task:reconcile-missing-worktree-merge-active`; every successful recovery writes no column and preserves `workspaceWorktrees` entry for entry (the primitive's terminal `outcome: "requeue-todo"` is a legacy name), emitting `task:missing-worktree-review` for the review family |
| recoverPartialProgressNoTaskDoneFailures | 6586 | in-review failed no-task-done with partial progress | bounded by `MAX_TASK_DONE_RETRIES` | no-task-done + partial progress + retry budget | clear error + move to todo preserveProgress | BACKWARD | tighten | triple proof + retry-budget predicates | gate move; emit `task:partial-progress-no-task-done-no-action` |
| recoverApprovedTriageTasks | 6706 | triage planning specified stale | `APPROVED_TRIAGE_RECOVERY_GRACE_MS` | planning idle + valid PROMPT.md | recoverApprovedTriageTask callback | FORWARD | keep | n/a | n/a |
| recoverStarvedRefinementTriageTasks | 6827 | refinement planning stale | `STARVED_REFINEMENT_RECOVERY_GRACE_MS` | no progress idle | requeue/annotation in triage | RECONCILE-ONLY | keep | n/a | n/a |
| recoverOrphanedPlanningTasks | 6940 | planning-status tasks drifted | `APPROVED_TRIAGE_RECOVERY_GRACE_MS` | planning drift + inactive | clear planning status | RECONCILE-ONLY | keep | n/a | n/a |
| reconcileWorkflowDriftParks | (see RUFU-1252) | `status:'failed'` + a `Workflow drift park:` badge | bounded per-card register (`MAX_WORKFLOW_DRIFT_PARK_CLEARS` in a `WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS` window) | fresh `getTask` re-read + graph resolved through `resolveWorkflowDriftGraph` + canonical liveness triple + `updateTaskAtomic` fenced on the live signature | clear badge; null the pin only when the graph proves it unreachable; reset `mergeRetries` | RECONCILE-ONLY (in place) | keep | n/a - performs no column move, no pause, no status write beyond clearing its own refusal | n/a |
| reconcileTipAdvanceExhaustionParks | 16449 | `status:'failed'` + the producer's own tip-advance exhaustion envelope (`isTipAdvanceExhaustedError` over `task.error`) | `TIP_ADVANCE_REBUILD_WINDOW_MS` (6 h, shared cooldown) read from the card's durable `aiMergeReviewReconciliation.tipAdvanceFirstAt` | window expired on the episode row + operator/workspace/autoMerge-off refusals + fenced `updateTaskAtomic` re-deriving every gate on the live row (window included) | clear `{status:null, error:null, mergeRetries:0}` in place; the merge lane's next dispatch rebuilds and lands on the current integration head | RECONCILE-ONLY (in place) | keep | n/a - performs no column move, no pause, no branch/worktree wipe, no episode-row touch | emits `task:reconcile-tip-advance-exhaustion-park` / `-no-action` |

## Per-stage rationale
### FN-8924 — retain age-based interrupted-merge recovery
- **Decision: REJECT.** `recoverInterruptedMergingTasks()` retains `Date.now() - task.updatedAt >= settings.taskStuckTimeoutMs` for its non-owner grace gate.
- **Concrete counter-evidence:** the required replacement clock, `getLastMergerAgentActivityMs(taskId)`, reads entries written by the merger itself. The merge body's `log()` helper in `packages/engine/src/merge/merger-ai.ts` appends a task `logEntry` and a `"merger"` agent log together (lines 1317–1321; duplicated by the workspace helper at 1869–1873). These diagnostic writes are intentionally best-effort/unfenced, so an abandoned or superseded merge body can refresh both `updatedAt` and the proposed attributed clock. Merger-recency is therefore not an orphan-proof, task-scoped clock and cannot satisfy FN-8924's adoption bias.
- The process-global active-merge-start clock is not an alternative: `measureActiveMergeSilenceMs()` falls back to `getActiveMergeStartedAtMs()` only for the owner path, where `isActiveMergeWedged()` first proves task identity. It has no task parameter and can belong to another merge. No durable cross-process merge-ownership claim or lease exists; the remaining pending/task-active/session/lock signals are in-process only, leaving the same cross-process blind spot that the retained age gate already has.
- Consequently, the owner arm and all mutation-time recovery behavior remain unchanged. The proposed two-phase re-proof and routing-input divergence design is not adopted without a sound admission clock; changing sibling stale-status, deadlock, or dashboard Retry definitions would create unsupported divergent semantics. The regression test pins this contract: a fresh-`updatedAt`, unowned merge-active task is not recovered even if an older merger log would satisfy the rejected quiet-window proposal.

### reconcileWorkflowDriftParks (RUFU-1252)
- **Clears a badge; moves nothing.** The sweep writes `{ status: null, error: null }` plus - only when a
  freshly resolved graph proves the stored pin unreachable - the three `workflowIrPin*` fields and
  `mergeRetries: 0`. No `moveTask`, no `handoffTaskToReview`, no `paused` write, no lease release, so it
  authorizes no backward move and needs none of the triple-proof machinery. It is listed here because the
  audit's contract is that every sweep's disposition is stated, not because it relocates a card.
- **Why it exists at all.** The drift park's sentence promised "Stale IR pin cleared" while the arm writing
  the park never nulled `workflowIrPin`, and both recovery consumers key on that field. The producer is now
  fixed, but the already-parked population could not be rescued by fixing the producer alone, and no named
  lane could discharge the badge: the unrun-gate arm refuses a non-null pin, `detectDrift()`'s own clear is
  re-written by `pinNodeEntry()` on the next columned node in the same run, and `manual-retry-reset.ts`
  carries no pin key. This sweep is that named owner.
- **Fail-closed on the pin, aggressive about the badge.** The pin is nulled only on a `stale` verdict from
  core's `classifyWorkflowDriftPin` over a graph resolved by `resolveWorkflowDriftGraph` (the graph runner's
  own selection -> definition -> parse chain). An unreadable graph refuses the whole pass
  (`workflow-unresolvable`): `resolveWorkflowIrForTask` degrades to the project default graph, which does
  not contain a custom workflow's nodes, and classifying on it would null a live pin. A `live` pin keeps its
  fields and only the badge clears.
- **Register survives operator Retry on purpose.** The bound counts automatic clears. Retry clears the badge,
  which is the unit being bounded, so resetting the register per keystroke would make the bound one clear per
  press and restore the spin the bound exists to stop.

### FN-217 removal

Ghost-review, stale-incomplete-review, in-progress-limbo, generic terminal-failure, and zero-progress no-task-done sweeps were removed. Their evidence can no longer authorize backward movement or human terminalization; WIP liveness is owned by in-place stuck-session resume.

### reclaimPrConflictForTask / reclaimSelfOwnedBranchConflicts
- These can push in-review backward to todo on conflict reclaim paths.
- Tighten chosen for backward path only; forward/metadata-only branches unchanged.

### finalizeNoOpReviewTasks (fallback backward edge)
- Method is mostly forward finalize; fallback requeue path can move backward.
- Tighten only that branch.

### recoverStuckMergeDeadlocks (no-landed branch)
- Existing no-landed path pauses immediately after failed landed-proof.
- Tighten chosen: pause/fail mutation requires triple proof; otherwise annotate and leave terminal state untouched.

### recoverMissingWorktreeReviewFailures
- Existing classifier proof is necessary but not sufficient for backward movement.
- Tightened: require full triple-proof before auto requeue, and keep `allowsAutoMergeProcessing` as the first lifecycle gate so `autoMerge:false` remains terminal-until-merged.
- Merge-active rows (`merging`, `merging-pr`, `merging-fix`) with the same unusable-worktree session-start signature are owned here before interrupted/deadlocked merge sweeps can re-drive the phantom path.
<!-- FNXC:WorkspaceReviewEvidence 2026-11-24-00:32 (RUFU-466):
   Two claims in this section were stale, and the stale prose is what made an admission gap look like a
   design decision. (1) "autoRecover requeue to todo" / "requeues to todo preserving progress": no recovery
   here writes a column at all (`auto-recover-worktree-session.ts` sets `recoveryColumn = task.column`); the
   `"requeue-todo"` string is a legacy outcome NAME the primitive's own comment flags. (2) "Workspace tasks
   are annotation-only in this path": this sweep never annotated a workspace card — it never LISTED one, because
   admission keyed solely on the three `Refusing to start coding agent in ...` session-start literals, so SANE-538
   sat `status: "failed"` at the merge door with `merge_retries=0`, zero audit rows, and no notification.
   The arm added in RUFU-466 recognizes the shipped `workspace-member-worktree-missing:` classification (plus the
   pre-RUFU-519 raw-stderr shape already parked on live cards), and recovery keeps the whole per-member checkout
   map, because that map is the only pointer acquisition has to rebuild the member from.
   What IS workspace-owned is a different state: a PARTIALLY LANDED card belongs to RUFU-451's per-repo land
   recovery (`task:reconcile-workspace-partial-land`), not to this sweep.
-->
- Admission now covers four arms: the three session-start shapes and the workspace member-checkout refusal at the merge door. `workspace-member-base-unresolvable` stays non-admissible — re-acquiring cannot restore a commit absent from the correct object store — and the shared session-start matcher was not widened. Convergence is bounded by `worktreeSessionRetryCount` against `MAX_WORKTREE_SESSION_RETRIES`, ending in `task:auto-recover-worktree-session-exhausted` with the card still visibly in review.

### recoverPartialProgressNoTaskDoneFailures
- Retry-budget alone can still reopen tasks under active/residual execution races.
- Tighten: add triple-proof gate before each requeue.

### recoverOrphanedExecutions (RUFU-1209)
- **The class had no owner.** A WIP-lane card whose execution session died with the step stuck `in-progress` held its WIP slot: `recoverOrphanedExecutions` was annotation-only (FN-5337, `task:orphan-detected-no-action`) and the FN-6736 arm of `reclaimSelfOwnedBranchConflicts` never admitted a dead card (`getFalsePositiveRequeueSignal` returns null for it: no in-memory binding, no heartbeat, no lease, null `executionStartedAt`). Measured 2026-11-25: two such cards held 2 of 6 WIP slots with zero own commits.
- **Why an in-place `failed` park and not a lane move.** WIP→hold is structurally forbidden for recovery reasons (F5; no `ENGINE_BACKWARD_MOVE_REASONS` entry exists or may be added for a disposed session), and RUFU-308 separates the authorities: a lifecycle move is containment-governed, an execution re-arm changes neither column nor status. The park writes `status` + `error` only — no column move, no `worktree`/`branch`/`sessionFile`/step-ledger field cleared — and the slot release rides the RUFU-362 `isFailedWipPark` atom, which all four occupancy consumers already honor. Operator Retry is the door back; nothing is cleared before the proof is read, so the safety condition (a park may never destroy deliverable evidence) holds by construction.
- **Why the proof ladder is stronger than the triple proof.** The invariant's triple proof covers dead session + unusable worktree + no recent activity. This class additionally needs the DELIVERY question answered, because a parked card is a card the operator may later retry: an `occupied` checkout may hold undelivered work, so it routes to the existing re-entry authority instead of parking, and an `unknown` proof refuses (`delivery-proof-unknown`) rather than reading as empty. The RUFU-425 lane-leg probe runs before any read at the leg, and the prover runs `freshnessClass: "destructive"` + `force: true` so a stale cached `empty` cannot license a park.
- **Why `executionStartedAt` is never the age input.** `isPhantomExecutorBinding` silently refutes when `executionAgeMs === null` — the null-trap that made the acting lane unreachable for this class forever. The pass uses its own staleness clock (`updatedAt`-based grace windows, unchanged) and reads no execution-start field at all.
- **Direction.** BACKWARD in vocabulary (an in-place failed disposition, same family as `recoverStuckMergeDeadlocks` no-landed) but with no column move; every mutation site is the single `grantOrphanWipSlotPark` write, fenced on a fresh live-row re-read (`row-changed` refusal) and emitted as `task:orphan-wip-slot-released`.

### surfaceInReviewStalls deadlock branch
- Classified BACKWARD but retained as already-tightened due explicit deadlock threshold + FN-5147 terminal-until-merged guard contract.

## Stages explicitly left alone
- Forward-only: `recoverCompletedTasks`, `recoverStrandedCompletedTodoTasks`, `recoverMergedReviewTasks`, `recoverAlreadyMergedReviewTasks`, `recoverBranchMisboundInReviewTasks`, `recoverOrphanOnlyScopeViolations`.
- Already-tightened proof owners: `recoverCompletionHandoffLimbo` (FN-4999) and `recoverOrphanedExecutions` (FN-5337 `task:orphan-detected-no-action`; RUFU-1209 promoted it from annotation-only to a proof-gated owner with an in-place failed park or re-arm routing — see its catalog row and the `recoverOrphanedExecutions (RUFU-1209)` rationale below).
- RECONCILE/annotation-only stages remain unchanged.

## Step 1 self-check coverage
Executed mutation-scan `grep -nE 'moveTask\(.*"todo"|moveTask\(.*"in-progress"|updateTask\(.*paused:\s*true|status:\s*"failed"' packages/engine/src/self-healing.ts` and confirmed every mutation site is represented above with explicit direction + disposition (including `autoReboundPausedScopeDecayDetailed`, `surfaceInReviewStalls` deadlock branch, and `recoverStuckMergeDeadlocks` no-landed pause branch).

## Open questions / out-of-scope
- None discovered in Step 1 requiring separate task creation.
