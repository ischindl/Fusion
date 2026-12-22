# Run-Audit Catalogue

The run-audit catalogue for the S4 **Reliability, Durability & Observability** delivery-pipeline theme — a durable, single-source-of-truth reference for *who did what, when, and why after the fact* across the delivery pipeline's reliability/observability event surface.

## Overlap wait release

`task:overlap-wait-released` is emitted after the transactional overlap receipt becomes ready. Metadata is limited to task/predecessor IDs, episode/common-file counts, and the fixed `resume`/`briefing` plus freshness enums; paths, diffs, summaries, prompts, and remote URLs remain in the project-scoped receipt. Emission uses the engine bounded best-effort seam, so absent, throwing, rejecting, hanging, or late-settling sinks cannot alter synchronization, validate a plan, start work, or roll back the owner decision. The stateless plan-premise release check and durable receipt—not audit—are authoritative; run-audit is not exactly-once and is never re-emitted by every recovery tick.

RUFU-1040 added a second executor-lane producer, and it is the lane that mattered. A refusal raised at the implementation entry — the acquisition itself or the external-worktree gate inside `runImplementation` — escaped as a bare `step-failed`, which spent an `executionRearmEpisode` unit and reached the terminal park; that write is what made a waiting card read as finished and re-admitted it. Measured 2026-11-14: RUFU-593 consumed 5 re-arm units in 4 m 10 s (13:02:34 → 13:06:44) before the RUFU-1027 ceiling parked it, rebuilding its worktree every cycle while its predecessor gained nothing. The refusal now reaches `handleGraphFailure` as the typed graph value `overlap-wait-hold` and takes a bounded in-place resume: `graphResumeRetryCount` (shared with base-refresh, cleared on clean completion) instead of a re-arm unit, and no `status`, `error`, pause, or column move. Its row reports `registrationRelease: "retained-wip-lease" rather than `removed`, because a lease on a WIP column cannot wedge its successor while `countsTowardWip` keeps it active — releasing there bought no relief and converted the next attempt into a fresh `worktree:create`, the churn this card deletes. Exhausting that backoff writes NOTHING at all: the wake path stays event-driven (`releaseFileScopeWaitingContinuations` on the holder's committed release), the timer is a backstop, and the absence of a row after exhaustion is honest. RUFU-896's own producer/vocabulary paragraph never reached `main` — its merge carried only code and tests — so this paragraph is also where that gap is closed.

RUFU-1132 added the healing-lane producer, and it reuses this event on purpose: "how many waits ended, and which lane ended them" is one query only if the discharge of a spent wait is not filed under a new name. The lane is told by the fixed `source` facet — `"obligation-retirement"` for a wait spent on a proven delivery, `"terminal-holder-discharge"` (RUFU-1232) for a wait ended because its holder can never answer it — never by a new event. The second facet value was first shipped as `"terminal-discharge"` and renamed in the same card, before any release carried the old spelling: the producer had grown a second write site (a terminal-lane CANCELLATION, nothing to deliver, sits in the same population as a discharge that retains evidence), so the old name described one of the two arms it counted while leaving the other silent. Both healing-lane producers keep the identical metadata subset (`taskId`, `blockerTaskIds`, `episodeCount`, `source`), and `runId` differs by prefix (`overlap-wait-retirement:` / `overlap-wait-terminal-holder-discharge:`) so a reader can tell the two apart without a key either producer would have had to invent. The terminal producer is gated on `terminalDischargedEpisodeIds` and on nothing else — never on `cancelledCount`, which counts every release face, terminal or not — and that register is charged at BOTH terminal write sites in the pass, which is what makes a pass whose only write was a terminal `cancelled` report one row instead of none. `episodeCount` counts EPISODES, not holders: one holder can owe one waiter several episodes, and a pass that ended three of them must not report one. A pass that both retired and terminalized writes TWO rows with distinct `source` values, never a merged count. The row is emitted when `reconcileTaskOverlapWaits` retires an obligation to `phase: "ready"` — the release face had already spoken and every observed delivery was concrete — because the acquisition gate reads the *episode*, not the visible marker, and a healed marker over a still-pending obligation was refused on the next acquisition and re-written by the refusal. Measured 2026-11-23: a card behind a Done, checkout-free holder whose delivery had landed as an attributed commit kept its `agent-log.jsonl` frozen for hours with `graphResumeRetryCount` at its ceiling, with 33 cards stacked behind it, while the pending-obligation read kept naming it. Metadata for this producer is `taskId`, `blockerTaskIds`, `episodeCount` and `source` — a deliberate SUBSET of the consuming lane's row: `commonFileCount`, `decision` and `freshness` are named only by the producer that ran the overlap analysis and the Git freshness probe, and a healing pass that ran neither would be recording a measurement that never happened. Paths, diffs, prompt text and error prose stay out of the row as before. Like the consuming lane it uses the engine bounded best-effort seam, so absent, throwing, rejecting, hanging or late-settling sinks cannot retire an obligation, refuse one, or alter the release decision. The durable row and the card's own History line — one `Overlap wait released behind <predecessor>` entry per retired episode, deduped by episode, written in the same transaction as the retirement — remain authoritative; a discharge is recorded on the card whether or not the audit store answers. Retirement is *not* consumption: `ready` stays inside the shared pending-obligation vocabulary, so a retired row stays visible in the pending read and keeps its delivery snapshot as a forensic record, and no later pass re-proves freshness for it. The retired row keeps its claim, so a real executor entry can read and acknowledge its retained briefing exactly once and the row reaches `delivered`.

`task:overlap-delivery-reconciled` is emitted when a delivered predecessor commit rewritten by an integration-branch rebase is proven equivalent to a commit the execution checkout does contain. Metadata is limited to `taskId`, `blockerTaskId`, `repository`, the original and reconciled SHAs, the fixed proof enum, and the episode count; paths, diffs, summaries, and reviewer prose stay in the project-scoped receipt. Emission uses the same engine bounded best-effort seam, so an absent, throwing, rejecting, hanging, or late-settling sink cannot approve a delivery, alter the refusal, or change the owner decision. Refusals are deliberately not audited: they are bounded, repeated per dispatch, and already named in the deduplicated task-log diagnostic.

`task:overlap-acquisition-parked` records one bounded park of a card whose worktree acquisition was refused because another card's delivered-file evidence is withheld. It is deliberately outside the curated delivery-pipeline catalogue and documents as prose here. Metadata is ids/counts/fixed enums only: `taskId`, optional `nodeId`, `reason` (`delivery-unavailable` | `stale-dirty-worktree` | `freshness-unproven` | `superseded`), `missingEvidence` (`delivery-evidence-unavailable` | `checkout-freshness-unproven` | `checkout-dirty` | `episode-superseded`), `episodeIds`, `blockerTaskIds`, `repositories`, `episodeCount`, `strikeBudgetConsumed` (always `0`, which is the point of the row), and `registrationRelease` — the values the code actually returns in `OverlapRegistrationRelease`: `removed`, `absent`, `preserved-uncommitted-changes`, `preserved-foreign-commit`, `preserved-subagent-active`, `preserved-worktree-in-use`, `refused-unattributable-path`, `no-registration`, `removal-threw`, `preserved-removal-threw`, and RUFU-1040's `retained-wip-lease` describing what happened to the registration the refused acquisition had already left on the task row. Emission is one row per (task, episodes, reason) episode rather than one per dispatch, so a sustained wait stays countable without re-announcing. Refusal sentences, branch tips, paths, diff text, episode payloads, and error strings never enter the row — the blocker names live on the task-log line, which is the operator-facing surface. Emission uses the FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot alter the park, delay it, or replace the bare recoverable sentence the card is parked with.

### Queue-boost shape repair (RUFU-1250)

`task:reconcile-queue-boost-encoding` is a diagnostic row for the bounded recovery of a queue rank stored one JSON layer too deep. The repair scans only live rows in the current `projectOwnershipPartition`, using keyset `(project_id, id)` pagination with a 200-row page and a 1000-row per-pass bound. It rewrites only a raw `jsonb_typeof(queue_boost) = 'string'` value that decodes as a boost whose `column` and `columnEntryAt` still match the card's current stay. The conditional update also carries the original raw body, string shape, project, id, and current-stay predicates; a zero-row update is a race, not a repair. Malformed, stale-scope, absent, and unprovable values remain byte-identical. The read-side strict decoder and the SQL queue mirror are not changed.

Metadata is limited to `source`, `scannedCount`, `repairedCount`, `staleScopeCount`, `unrepairableCount`, `racedCount`, `truncated`, `outcome` (`repaired`, `unrepairable`, `mixed`, or `stale-scope`), and optional `repairedIds`, `staleScopeIds`, and `unrepairableIds` arrays capped at twenty ids. Raw boost values, payloads, and prose never enter the row. Clean and unavailable passes emit nothing. Store-open owns the repair and its `source: "store-open"` audit; the engine sweep owns `source: "self-healing"` audit and, for residual `unrepairable` or `staleScope` ids only, one windowed History line and Mailbox notice. Engine audit dedupe is claimed only after the bounded outcome seam reports `recorded`; repaired cards receive no notice.

This event is deliberately outside the curated delivery-pipeline catalogue. It reports a storage-shape recovery pass, not a delivery-pipeline lifecycle transition, and `run-audit-catalogue.test.ts` keeps the curated table lock-step; the prose section is therefore the documentation surface.

## Status / purpose

This document is the **run-audit observability catalogue** for the Core Product Vision & Roadmap mission (Mission **M-MSL4E01A-0001-Y9QC**, Milestone **M2 — Roadmap Definition**, Slice **S4 — Reliability, Durability & Observability roadmap**, feature **F-MSL72J0A-000M-GIJN**), **grounded in the M1 vision theme verbatim**:

> "**Reliability, durability, and observability** of the delivery pipeline — tasks, agents, and their delivery are recoverable and inspectable."

See the north-star grounding: [Core Product Roadmap — §4. Reliability, Durability & Observability](./roadmap.md) and [Product Vision — Strategic Themes](./vision.md).

The S4 roadmap near-term item ("Recoverable and inspectable delivery") calls for the pipeline's run-audit behavior to be **inspectable after the fact**. This catalogue is that surface: it centralizes the delivery-pipeline-focus run-audit event names (finalization, self-healing reconciliation, durable-agent error-state) so an operator or agent can answer *"which run-audit events are emitted for delivery-pipeline finalization / durable-agent error-state / self-healing reconciliation, and when?"* without grepping source. It is kept truthful by a parity test that enforces lock-step with the typed catalogue module.

## How to read / query the run-audit surface

Run-audit events are captured via the run-audit store using the discriminated event union type `DatabaseMutationType` in the engine ([`packages/engine/src/util/run-audit.ts`](../packages/engine/src/util/run-audit.ts)). Metadata follows the **ids/outcomes-only** convention — never description prose. All events named below are literal members of that union; the typed catalogue array [`packages/engine/src/run-audit/run-audit-catalogue.ts`](../packages/engine/src/run-audit/run-audit-catalogue.ts) enforces member-validity at compile time, and the parity test (`run-audit-catalogue.test.ts`) keeps this doc and the module in lock-step so neither can drift from the real union.

Query the stored surface through the audit-store read path (project-scoped historical record of emitted mutation events) filtering by the `mutationType` names below and the ids/outcomes-only structured metadata each event records. This catalogue documents *what each event means*; the audit store records *when each was emitted* in a project's history.

## Delivery-pipeline finalization

Events that close a task's delivery: blocked/advanced completion parks, already-merged / already-on-main no-ops, finalize column-mismatch reconciliation, post-finalize verification, finalize-blocking guards, and stale-merger recovery.

| Event | What it records / when it fires |
| --- | --- |
| `task:completed-blocked-parked` | A fully implemented task is parked instead of advancing to review because a live completion blocker applies. |
| `task:completed-blocked-advanced` | The parked completed task's blocker cleared and its work advances to review. |
| `task:auto-recover-already-merged` | Self-healing finds a task already merged into main and records the no-recovery-needed outcome. |
| `task:auto-recover-finalize-already-on-main` | A finalize no-content recovery credits an ownership-proven landing already present on main; a refused candidate emits no row. |
| `task:auto-merge-skipped-already-done` | Auto-merge is skipped because the task is already done/landed. |
| `task:auto-merge-finalize-column-mismatch-reconciled` | Finalize found the task in a different live column than its target and reconciled the column. |
| `task:auto-merge-finalize-column-mismatch-no-action` | Finalize found a column mismatch but took no action (e.g. blocked/no-action per triple-proof). Bounded restatement: recorded once per (task, refusal-identity) transition — RUFU-431 keys it on the refusal's discriminating metadata and RUFU-450 on a durable episode — while terminal outcomes always write. |
| `task:post-finalize-verification-no-op` | Post-finalize verification ran and found nothing to verify (no-op), recording the check outcome. |
| `task:no-commits-finalize-blocked-incomplete-steps` | Finalize is blocked for a zero-commit task with incomplete workflow steps (FN-6461 lane). |
| `task:empty-merge-finalize-blocked-no-landed-proof` | The AI empty-merge lane vetoes a zero-diff no-op finalize with no landed proof (FN-8141). |
| `task:zero-commit-landing-proof-refused` | A finalization lane refused to finalize a zero-commit card whose checkout still held work, or could not be classified (RUFU-274). Metadata is ids/counts/fixed enums only — never paths or content. |
| `task:zero-commit-landing-proof-deferred` | A finalization lane deferred on a zero-commit card because zero-ness or checkout content could not be proven, instead of finalizing on a guess (RUFU-274). Metadata is ids/counts/fixed enums only. |
| `task:zero-commit-landing-proof-cleared` | A re-probe proved the cause of a durable uncommitted-work hold is gone and the hold was cleared (RUFU-274). Metadata is the task ID, lane and prior reason code only. |
| `task:finalization-landing-proof-refused` | A landing authority refused to finalize a card whose recorded delivery its resolved **default branch** cannot substantiate — the shape RUFU-294 shipped, where the landed sha had 238 merge conflicts against `main`, was reachable only from the sibling ref `remotes/lan/fusion/rufu-293`, and its named files did not exist on `main` while the card still read `done`. Emitted by `enforceDefaultBranchLandingProof` (`packages/engine/src/merge/default-branch-landing-proof-evidence.ts`) from every finalize seam. Carries the closed `refusalCode` set `commit-not-on-integration-branch`, `squash-commit-not-recorded-on-integration`, `patch-equivalence-absent`, `landing-target-not-integration`, `workspace-repo-landing-unproven`, plus `source`, `integrationBranch`, `recordedSha`, `conflictCount`, and the two fixed probe enums. A refusal is a WAIT: no `status` is written and `mergeRetries` is untouched, so a git fact cannot render a card `merge-failed`. Like its zero-commit sibling this row is a refusal, not an outcome, so the `task:merge-*` family stays clean. Emitted by the merger under a `merger` agent id, best-effort: a hostile audit sink cannot change the refusal (`default-branch-landing-proof-door.test.ts` behavior matrix). Metadata is ids/counts/fixed enums only — never a diff, touched-file list, commit subject, review finding, or verdict sentence. |
| `task:finalization-landing-proof-deferred` | The default-branch landing door could not measure — the resolved integration ref does not exist in this repository, or the recorded sha / content probe returned nothing decidable — so it **proceeded unchanged and recorded the fact instead of refusing**. That asymmetry is deliberate: an unreadable repository (a bare clone, a mid-rebase worktree, a board with no `origin/HEAD`) must never manufacture a delivery failure for every card it holds, so only a positive refusal withholds a transition. Metadata is exactly { taskId, source, integrationBranch, integrationRefReadable, recordedSha, reason } with `reason` from `integration-ref-unreadable` and `landing-evidence-incomplete`; no diff, touched file, error text, or review prose. |
| `task:done-landing-unproven` | One finding from the **landed-truth census** (`reconcile-landed-truth`, startup recovery + maintenance batch 1, emitted under the `self-healing` agent id): a card sitting in a `complete`-trait lane whose `mergeDetails` its default branch cannot substantiate — the reconciliation of the two delivery oracles that RUFU-702 measures. The census reports before it heals: `repairExecuted`/`repair` distinguish what it did from what it only observed, and `landedShaOnIntegration` is the count-only discriminator that separates an id-mentioning commit from the card's own work (RUFU-396's lesson), where `null` means the ownership proof could not be read and `0` means it was read and came back empty. A finding is **report-only** — the arm never moves a card, because lifecycle containment (FN-207/FN-217) forbids an automatic move backward out of a terminal lane and only a review `REVISE` may do that; the operator reopens through `task:landing-unproven-reopened`. The one automatic repair is forward-only: `repair: "stale-hold-cleared"` lifts a `LANDING_PROOF_UNPROVEN:` hold the moment the repository agrees the commit is on the default branch, or on the card's own declared target branch (`proofKind: "task-declared-target"`). Carries { taskId, integrationBranch, recordedSha, branchRef, refusalCode, proofKind, conflictCount, landedShaOnIntegration, suppressionReason, repairExecuted, repair }. A third arm is `repair: "suppressed"`: a card the census refuses to **judge** — `suppressionReason` from `human-terminal-auto-merge-off` (the card's own `autoMerge: false`, FN-5147), `operator-held` (a bare operator pause), or `pr-backed` (a live pull request is the landing vehicle, so the host owes its base branch) — records one row with every measurement key `null`, because nothing was probed, and writes no History line and no mailbox notice: its default branch not holding the commit is true but is not a finding. On a measured row `suppressionReason` is `null`, so the key answers rather than goes missing. **One report per episode**: the finding's History row, audit row, and notice are bounded together by a `sourceMetadata.landedTruthCensus` episode stamped at key level (signature = the refusal code, refresh floor = the 6 h notice cooldown), because the notice was deduped per window while the two rows were previously written on *every* maintenance pass that re-measured the same refusal — a 100-card `done` lane producing 100 History rows and 100 audit rows per tick with no event behind them. A signature change (a changed diagnosis) re-announces immediately, and `LANDED_TRUTH_REPORT_BUDGET` caps how many cards one pass may write, rewinding the rotating cursor rather than skipping the remainder. Metadata is ids/counts/fixed enums only; commit subjects, touched paths, task prose, error text, and review findings never enter run-audit. Deliberately absent from the engine's `DeliveryPipelineRunAuditStep` step ordering — it is a census observation, not a delivery-pipeline step. |
| `task:landing-unproven-reopened` | An operator reopened exactly ONE named card out of a terminal lane because its own default branch refuses its recorded delivery — the acting half of the census above, reached by `fn task reconcile <id> --reopen` and authored through the user-attributed move seam. Emitted by `SelfHealingManager.reopenUnprovenLandedTask` only after the door answers `refused`: a `proven` card cannot be reopened through this seam and a `deferred` one never is, because an unreadable repository is not proof of a false landing. Carries { taskId, fromColumn, toColumn, integrationBranch, recordedSha, branchRef, refusalCode, conflictCount, outcome } — ids, columns, counts and fixed enums only; the refusal sentence stays on the card's History row and no diff, commit subject, or error text enters the row. |
| `task:empty-land-contradiction-detected` | An "empty land" verdict was contradicted by read-only branch evidence — the branch still contributes unapplied content, so the merge lane malfunctioned and the work is not reverted/lost (RUFU-293). Metadata is task ID, the detecting `lane`, the fixed `evidence` enum, and counts only. |
| `task:wake-delta-unresolvable-assignment` | A heartbeat withheld an assigned-task id it could not resolve through the authoritative by-id predicate, dropping it from the wake payload, the wake gate, and the persisted `wakeCursor` (RUFU-455). Emitted once per `(agentId, taskId, outcome)` triple per engine process through the bounded seam, never once per collection: the guard runs on every population collection (wake gate, ack writer, inventory read, idle pre-flight), and because `pruneOperationalLogsAsync` reaches run-audit rows only through `task_id IN (SELECT id FROM project.tasks ...)` while a withheld id has no `tasks` row, a row of this type is otherwise unprunable — the immortality RUFU-344 documents for `store:open`. Metadata is ids/counts/fixed enums only: `taskId`, `agentId`, `outcome` from the closed two-value enum `absent`/`tombstone`, `source: "wake-delta"`, `withheldCount` (rows withheld in the collection that produced this report, not a running total), and `storeBound` — whether the emitting store's data layer was project-bound. `storeBound` is the operator's discriminator between the two causes this row cannot otherwise separate: `false` names the store binding (on an unbound layer `taskProjectScope` no-ops, so the list read spans projects and the phantom is published unwithheld), `true` names a read-shape, cache, or timing divergence. There is deliberately no `scope-mismatch` outcome: `Task` carries no project identity, so no predicate can tell a foreign project's row from no row under this binding. Withheld payload text, owner prose, steering text, and error strings never enter run-audit, and no task History line is written — `logEntry` needs a row, and the withheld id is precisely a row that does not exist. |
| `task:finalize-unproven-blocked` | Finalize is blocked because finalization has not been proven against the landing truth. |
| `task:merge-no-progress-terminalized` | The merge lane terminalized a card after consecutive merge attempts produced no forward progress at the ceiling (RUFU-1289, the FN-7863 analogue for merges). Metadata is ids/counts/fixed enums only: the task id, the cycle count, the ceiling, and the bounded work-signature JSON the evaluator computed; the operator sentence lives on the card's own row and History line. |
| `task:merge-boundary-unproven-parked` | A workflow merge boundary could not be proven and its terminal park is recorded with best-effort, time-bounded telemetry that never blocks or stalls the park. |
| `task:merge-boundary-evidence-recovered` | Self-healing reverified durable unfinished work on a historic proofless boundary park and resumed named implementation remediation. Metadata contains task ID and a fixed outcome only. |
| `task:finalize-lost-work-blocked` | Finalize is blocked because it would discard work (lost-work guard). |
| `task:auto-recover-stale-merger-status` | Self-healing clears a stale merger status left on a finalize path. |
| `task:merge-admission-deferred-live-execution` | Merge admission found a live executor session, execution lock, or active task signal and deferred without parking the task. Metadata contains task ID plus fixed source, signal, and outcome values only. |
| `task:reconcile-confirmed-merge-checklist` | A confirmed merge reconciled stale non-terminal checklist steps or pending pre-merge results before terminal finalization. Metadata contains task ID, source, counts, prior column, and fixed outcome only. |

### Complete-column gate-evidence refusal (RUFU-406)

`task:move-refused-complete-column-gate-evidence` is emitted by the core move seam once per refused move
into a column carrying the `complete` trait, when the move was attributed to a human (`moveSource: "user"`)
and the card's required workflow gates carry no approving evidence — no row at all, `pending`, a
`failed`/`REVISE` row, or a `skipped` row without an audited operator waiver. It is written by
`@fusion/core` through the FN-9177 bounded seam and therefore sits intentionally outside the curated
delivery-pipeline catalogue, like the approval-hold pair below.

The row exists because the pre-existing invariant at this boundary read only the merge **blocker**, which a
`in-progress → done` move never consults: measured 2026-09-29, RUFU-389 and RUFU-337 reached the terminal
lane with zero `code-review` rows and left no row behind, and both had been closed by an agent through
`fn task move` — whose CLI transport hardcodes `moveSource: "user"`, so the audit trail read as a human
action. Metadata is `{ rejectionCode, toColumn, moveSource, moveCallerSurface, callerSessionId?, gateCount,
gateFindings }`: a fixed rejection code, a column, the caller-surface enum (`operator-cli` / `agent-cli` /
`dashboard-http` / `store-direct`, declared by the transport rather than inferred — the CLI classifies its own
process, so an agent shell reporting through `fn task move` no longer reads as an operator at the keyboard), the
session marker only when a process
marker proved it, and counts. `gateFindings` holds at most eight `lane:gateId:state` triples. The refusal
sentence, reviewer findings, verdict text, and paths never enter this row — the sentence lives on the card's
History line, written alongside it.

**A retired row is a state of its own (`retired`, RUFU-1232).** A step result carrying `supersededAt` was
withdrawn by the engine — a dependency change, a re-specify — and the product already said so in two other
places: the card projection marks the row `superseded (not current evidence)` and Plan Review approval
(`planner/plan-approval.ts`) refuses to treat it as closing evidence. The completion classifier alone kept
reading such a row as a live `not-approved`, which made a gate whose only row was retired simultaneously
not-current-evidence (card face) and a live refusal (completion door). It is now its own refusing state: a
retired latest row is the same question as an absent one, so it never falls back through the retired row to
an older verdict, and the refusal sentence names the retirement instead of accusing the reviewer of a
negative verdict they never gave. What retirement does NOT do is open a crossing on its own: with no
operator-authorized outside-workflow closure the move still refuses, and the audited bypass remains the
review-lane-only authority. The motivating measurement is RUFU-1232 — work landed on `main` as `f3939a1318`
while the card sat in `todo` holding only a `plan-review / REVISE` row retired on 2026-11-29, so the
closure verb and the bypass each refused the other and the card had no lawful path to `done`.

Without this row a refusal is invisible to the board: the move throws, the mover sees the sentence, and the
card stays put. With it, "how often does a human-attributed move get refused at the completion boundary,
and from which surface?" is one query.

### Empty-land verdict arms (RUFU-293)

The AI merge lane reports "nothing to land" through the git event `merge:ai-empty`, which fires from exactly two arms and now carries a closed `reason` enum so the two are distinguishable in the audit store: `branch-truly-empty` (zero commits ahead of the integration tip, with no durable review blockers — checked before any clean room is built) and `merge-agent-no-squash` (the branch WAS ahead, yet the merge agent produced no squash). Only the second arm can hide an unapplied contribution, so `runAiMerge`'s `outcome: "empty"` handler re-proves the empty premise with read-only git evidence before any finalize wording is written: a proven `ancestor`/`net-zero` contribution keeps the historical FN-8141 "work may have been reverted or lost" refusal verbatim, while a **contradicted** premise is recorded as a merge-lane malfunction under `task:empty-land-contradiction-detected` (table above) instead of accusing the work of being lost. Metadata stays ids/counts/fixed enums (`taskId`, `tipSha`, `reason`); branch content, diffs, and paths never enter the row.

### The failure verdict a delivered card cannot carry (RUFU-1112)

`merge:landed-ref-verdict-withheld` records the one moment the merge pump **refuses to write** a failure it
is about to author. `drainMergeQueue`'s non-conflict arm used to turn any thrown error into
`status:"failed"` plus an `error` sentence while leaving the card exactly where it stood. When a merge
episode re-reads its own task branch after finalization deleted it — `git rev-parse --verify fusion/<id>`,
`fatal: Needed a single revision` — that write landed on a card already sitting in its complete column, so
the board claimed a delivered card had failed and no reader could undo it: `reclaimSelfOwnedBranchConflicts`
builds candidates from hold/WIP/review lanes only, `reconcileStaleAcquisitionConflicts` refuses `wrong-lane`,
and `reconcileTerminalBranchConflictParks` requires `pausedReason: "branch-conflict-unrecoverable"`.

Before the row is written the pump asks the shared evaluator (`readLandedRefVanishedVerdict` in
`packages/engine/src/merge/landed-ref-vanished-verdict.ts`) three **positive** questions — is the card in the
role's complete column (`resolveTaskLifecycleColumns`, never a `"done"` literal), is its branch **proven
absent** (the tri-state `probeBranchPresence`: a clean exit 1 is the only proof; exit 128, a timeout or a
spawn failure is `unknown` and `unknown` is a holder), and is this card's contribution structurally attributed
on the integration branch (`classifyOwnedLandedEvidence`: trailer, then task-ID subject prefix, then verified
net-delta `patch-id`). Only `owned-commit` counts as delivery. `no-changes-finalized` is deliberately excluded:
with a deleted branch that classification reports `branchExists:false, aheadCount:null`, which is the absence
of a comparison, not a proof of arrival, and counting it would launder RUFU-045 (in `done`, branch absent,
nothing on `main`) into a false all-clear. `proven-no-op` requires a measured `aheadCount === 0`, which a
deleted branch cannot produce.

Metadata is `taskId`, the fixed `outcome` `"verdict-withheld"`, `nodeId`, `workflowStepId` (both the graph node
the run is pinned at, when a pin exists), `column`, `completeColumn`, the fixed `branchPresence`
(`present`/`absent`/`unknown`), the fixed `landedEvidence`, and `integrationBranch`. Refusal prose, raw git
output, findings, and paths never enter the row; the raw git output is precisely why the generic arm could
verdict a delivered card at all, so `MergeSourceBranchVanishedError` carries none of it. The card's History
line carries the same facts in operator prose. One row per withheld verdict — never zero and never two — and
the only two dispositions this arm can produce are this row (withheld) or the unchanged failure write; there
is no third state. `not-landed` and `unknown` reproduce today's write byte-for-byte, including
`Auto-merge failed with a non-conflict error and stopped retrying: ...`.

The event is deliberately **outside** the curated delivery-pipeline tables above — the same precedent as
`task:merge-publish-before-finalize` and `task:planning-reseed-cycle` — and is documented here as prose and
found by mutation type. Existing rows are not repaired by this change and no sweep adopts them; the operator
finds them with `fn task stale-verdict-census` and clears them with Retry on the card.

RUFU-533 adds no event of its own: the evidence-gated planning verdict reuses `task:planning-reseed-cycle`
(ids/counts/fixed enums only — `taskId`, `cycles`, `limit`, `outcome` from `re-seeded` | `parked`) plus the
card's History line, so "how many times did this card burn a planner" stays one queryable answer whether the
verdict was suppressed by a proven in-window artifact change or charged honestly.

### The integration-ref write window two processes shared (RUFU-1148)

Merge single-flight used to be a fact of one process: `ProjectEngine.activeMergeTaskId` and the merge queue bound one pass per Node process, so a second daemon on the same shared board could sit inside its own merge pass on the same integration branch while the first advanced it. Two events make the durable claim that replaced that belief queryable, and both are **deliberately outside the curated delivery-pipeline table above** (`run-audit-catalogue.test.ts` locks that table table-for-table against `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`, and this pair is a merge-mechanics fact about a shared branch, not a delivery-stage verdict):

- `merge:integration-land-acquired` — this pass owns the write window for one `(repository, integration branch)` pair. Written on each of the three claim bursts (pre-existing clean-room recovery, base selection, and the land itself).
- `merge:integration-land-contended` — this pass found the window already owned and is waiting instead of failing.

Metadata is exactly `{ taskId, holderTaskId, outcome }` — two ids plus the acquire/outcome enum from the durable lease seam (`acquired`, `reentrant`, `reclaimed-expired`, `conflict`). `holderTaskId` is the row's owner id, so "who was writing when I was refused" is one query and never a read of prose; it is `null` when no holder was named (a fresh or taken-over row). `reclaimed-expired` is one label for both ways a successor takes the row — the predecessor's TTL lapsed, or a released row was reused — because `@fusion/core`'s seam reports them identically. Nothing else is representable: no path, no ref tip, no branch name, no error sentence.

Both are declared in `DatabaseMutationType` and emitted with `domain: "database"`, not in the git union their `merge:` prefix suggests: the fact recorded is one row of the durable lease table — who may move this ref right now — not a git command that ran. Querying "who was writing, who was made to wait" must not have to join two domains, and the git-domain siblings (`merge:ai-clean-room`, `merge:integration-ref-advance`) really do describe repository mutations.

Emission is the FN-9175 bounded seam (`emitBoundedRunAudit`, never `createRunAuditor`), so an absent, throwing, rejecting, or never-settling sink cannot alter, delay, or abort the landing it reports — covered behaviorally in `integration-land-claim.test.ts`. The matching refusal path is `merge:integration-ref-advance` with `reason: "claim-lost" | "tip-moved"` and `rebuild: true`, written when the pre-advance proof refuses a stale candidate rather than forcing it through.

What the pair answers operationally: a card whose merge took unusually long was almost certainly waiting (`contended` rows with a `holderTaskId`), a card that landed immediately after another's crash took an expired row (`acquired` with `reclaimed-expired`), and a card that reached `INTEGRATION_LAND_CLAIM_STUCK` saw a holder that never released for the whole deferral ceiling. The wait itself is durable-but-not-a-failure: it advances `mergeTransientRetryCount` only, never `mergeRetries`, `status`, or `error`.

### Abandoned staging in the landing checkout (RUFU-662)

One checkout's index can refuse every merge in its project. The integration branch is checked out
somewhere — usually the operator's own working directory — and the landing guard in
`merger-ref-update-advance.ts` refuses to advance a ref whose owning checkout's index does not
describe its HEAD (`git write-tree` != `HEAD^{tree}`), because the advance would land content that the
checkout then reports back as a staged revert of itself. The guard is correct and this change does not
loosen it. What was missing is the cause: the refusal surfaced only as each card's
`AUTO_MERGE_RETRY_REJECTED: landing refused: <path> index does not match HEAD`, and three cards in one
project looked like three card failures rather than one project wedge.

`merge:landing-index-drift` is that cause as one queryable row, emitted by
`merge/landing-index-drift.ts` through the FN-9175 bounded seam with `domain: "git"` (RUFU-430 — an
out-of-enum domain silently destroyed every row of an event) and the integration branch as `target`
(the NOT NULL `target` is the sibling defect). Metadata is exactly five keys:

`{ taskId, worktreePath, stagedFileCount, driftSign, outcome }`

* `worktreePath` is the checkout at fault — for a workspace land, the SUB-REPO's checkout, never the
  workspace root, which owns no integration branch.
* `stagedFileCount` comes from the same `git diff --cached --name-only HEAD` read the refusal already
  prints, so the count and the file list can never come from two reads.
* `driftSign` is a closed five-value enum measured from `git diff --cached --numstat HEAD`:
  `rewinds-durable-content` (deletions dominate — the staged area deletes content HEAD still holds, so
  the prescribed `git restore` is safe), `carries-new-work` (additions dominate — clearing it discards
  the only copy), `mixed` (equal), `content-neutral` (no line moves at all: mode, rename, binary), and
  `unmeasurable` (the numstat read failed, or the index holds unmerged entries and git cannot diff it).
  A failed read is never folded into the sign that would make the cleanup look safe.
* `outcome` is `surfaced` or `suppressed-duplicate`, closed to two values: it says whether THIS attempt
  added the card's History line. `logDiagnosticOnce` answers only "was a row written?", so a sink that
  refused the append is indistinguishable from a windowed dedupe and reports `suppressed-duplicate`.

The two surfaces bound each other on purpose. The audit row is written on **every** merge attempt that
the guard refused — never deduped, so a sustained wedge stays countable per attempt and per card. The
card's History line is the **windowed-deduped** half, keyed on `landing-index-drift:` plus a digest of
checkout, HEAD tree, and index tree, so the same stuck state re-landing on every retry stays quiet on
the card while a repair followed by fresh drift is a new episode that announces itself again.

Nothing about the merge changes. Staged paths, staged file names, diff text, line totals, the two tree
hashes, and the refusal sentence itself never enter this row — the refusal that already carries them is
on the card, and the row that would repeat them is a copy of a log line rather than a cause. Both
merge lanes that hold the card (`runAiMerge` through `landOneRepo`, and the workspace per-repo loop)
surface and then rethrow the same error instance; the deprecated `aiMergeTask` seam in `merger.ts`
calls `advanceIntegrationBranchRef` directly and deliberately emits nothing. The helper is silent for
every other merge failure and for a refusal that arrived as text alone, because a drift read from prose
cannot state a file count or a sign, and inventing either is a false green.

It is deliberately **outside** the curated delivery-pipeline tables — `run-audit-catalogue.test.ts`
locks that table table-for-table against `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`, and this is a
merge-mechanics fact about one checkout's index, not a delivery-stage verdict — so it is documented
here as prose and found by mutation type.

What the sign adds is the one thing the refusal cannot know. Its repair sentence already warns that
`git restore --source=HEAD --staged --worktree` **discards** the staged content and tells anyone who
wrote work to commit it first — but the refusal cannot say which side of that warning this checkout is
on, so the operator reads the same blanket caution whether the staged state is a stale IDE action from
last week or the only copy of an edit made five minutes ago. `driftSign` answers that per episode:
`rewinds-durable-content` means the restore only re-materialises bytes HEAD already keeps, and
`carries-new-work` means the restore deletes the only copy.

What the row answers operationally: which checkouts are wedged (group attempt rows by `worktreePath`),
how many cards the same drift has been refusing (attempt rows per checkout), and whether the repair is
safe to run (`driftSign`). The row is visibility only: no automated `reset`, `clean`, `restore`, or
discard is authorised by it, because an index is somebody's work-in-progress and discarding it is a
deliberate human act.

## Self-healing reconciliation events

Reconciliation-scoped auto-recover/reclaim events the self-healing sweep surfaces when it repairs board state after the fact.

| Event | What it records / when it fires |
| --- | --- |
| `task:auto-recover-paused-abort-park` | Self-healing clears a benign pause-abort operator park and requeues the task. |
| `task:auto-rebound-paused-scope-decay` | Self-healing rebounds a task whose paused scope decayed past its floor, unblocking followers. |
| `task:auto-archive-failure-budget-exhausted` | Historical event retained for reading pre-removal logs; current self-healing does not archive tasks. |
| `task:reclaim-phantom-executor-binding` | Self-healing proves an in-memory executor-active binding is stale and requeues the task. |
| `task:reconcile-orphaned-pending-step-results` | Self-healing rewrites orphaned `pending` workflow-step results (no live session) to `failed`. |
| `task:reconcile-orphaned-pending-step-results-no-action` | One row per FN-8492 rewrite the same sweep DECLINED: an orphaned `pending` row was found, but the card rests in a complete-role lane or carries a durable merge record, so no merge gate can still be protected by failing it. The row is left byte-identical - nothing is deleted and nothing is stamped `skipped` - so this row records a **declined rewrite**, never a repair and never an approval. Metadata is ids/counts/fixed enum only: `{ taskId, column, reason, pendingCount }`, where `reason` is `terminal-column` (which wins when both vetoes apply) or `durable-merge-record`, and `pendingCount` is the `orphanedCount` the sweep declined to write. Gate names, step output, commit SHAs, and error prose never enter the row. Deduped per process per `(taskId, reason)` under a named ceiling with drop-oldest retention, and a key is claimed only after the row is proven recorded, so an absent, throwing, rejecting, or hanging sink cannot suppress the skip for the life of the process. |
| `task:stale-review-callback-waived` | Self-healing records a receipt-backed waiver for an eligible stale code-review callback - eligibility means the lost-verdict class only: an attempt that never read the review input (`reviewInputProofReason` on the row or a preserved prior, RUFU-475) is never selected and writes no row at all. Metadata is ids, receipt presence, fixed actor/reason, prior status, and threshold category only; reviewer output, findings, lease owners, paths, and errors never enter run-audit, and an absent, throwing, or hanging sink cannot change the durable waiver. |
| `task:reconcile-unproven-review-approval` | Self-healing rewrites singular content-review approvals without input proof to recoverable `failed` results. |
| `task:reconcile-stale-duplicate-decision` | Self-healing clears a recurring duplicate-decision pause with no canonical target. |
| `task:reconcile-orphaned-non-convergence-hold` | Self-healing clears a drifted stage-one approval hold (`code-review-non-convergence` or `plan-review-replan-cap`) whose gate evidence no longer exists, in place and without a lifecycle move. |
| `task:reconcile-terminal-branch-conflict-park` | Self-healing clears a stale `branch-conflict-unrecoverable` park on a card that is already in a terminal lane, after re-proving from full git output that its premise is dead (branch ref absent and no registered worktree). Metadata is `{ taskId, column, priorStatus, outcome }` with the single fixed outcome `stale-park-cleared`; the branch name, the park's error sentence, the worktree path and any task prose never enter run-audit, and the row claims nothing about delivery. The clear is in place and never moves a column. |
| `task:reconcile-worktree-pointer` | One row per worktree pointer `reconcileWorktreePointers` cleared: the recorded working directory is absent and git registers no checkout at it or for that branch, so the sweep writes exactly `{ worktree: null }` - `branch`, its commits, git's own admin record, counters and the lane are untouched, and no worktree or branch command runs. Metadata is `taskId`, `column`, `state` (always `stale-pointer`), `outcome` (always `repaired`), and `passCount`; the dead path, the branch name, any tip SHA and any error sentence never enter the row. The sweep is read-bound: one `git worktree list --porcelain` per project per pass, and a pointer whose directory exists is never classified. |
| `task:reconcile-dormant-retained-worktrees` | One row per dormant retained checkout the release sweep removed (RUFU-753): the card sits in a non-terminal, non-WIP lane, retains a checkout whose tree holds nothing but content the removal door itself can discard (clean, regenerable-ignored, or ignored-only proven durable), and whose branch ref resolves in the main repository, so the directory is redundant with the card's own branch. The sweep deletes the directory, clears only the recorded path fields (`worktree: null`, or the workspace entry's `worktreePath: ""`), and preserves the branch, its commits, and the recorded base. Metadata is `{ taskId, column, outcome (always released), releasedCount, scannedCount, entryCount, contentClasses, ignoredOnlyDiscarded }` - ids/counts/fixed enums only; paths, branch names, SHAs, and door refusal prose never enter the row. Bounded per pass: one proof wave (cap 6 probed trees) and a hard release budget (3). A release writes no lifecycle move and never re-acquires; the next execution re-acquires from the surviving branch. |
| `task:reconcile-dormant-retained-worktrees-no-action` | One row per candidate the same sweep examined and did NOT release, deduped per `(taskId, reason)` under the wedge-cooldown window: `reason` is the fixed refusal code the proof or the primitive returned (`path-absent`, `probe-failed`, `deliverable-content`, `ignored-operator-content`, `branch-unresolvable`, `card-state`, `merge-active`, `wip-lane`, `off-switch`, `grace-window`, `external-checkout`, `live-session`, `executor-binding`, `no-disposable-entry`, `door-refused`, `removal-failed`). Metadata is `{ taskId, column, outcome (always no-action), reason, scannedCount }`; every one of these keeps the card's directory AND its slot - the row records an examined-and-refused candidate, never a repair. The card-facing announcement is the sweep's keyed History line, written once per (card, reason) episode. |
| `task:reconcile-worktree-pointer-no-action` | One row per candidate the same sweep examined and left standing, deduped per `(taskId, state)`. `state` names what the classifier answered (`unclaimed-live-tree`, or a refusal code such as `registry-unreadable`); `outcome` is `owned-elsewhere` when another lane owns the write - the metadata-rebind arm stays the only writer of an adopted path - `write-refused` when the fenced live-row re-read no longer matched, and `no-action` otherwise. Deliberately silent, so the rows that mean something stay countable: a pointer that measures `consistent`, a card with no pointer or in a lane that is not this sweep's, and an entire pass whose registry read failed - a failed subprocess abstains from the pass instead of writing one refusal row per card, because a registry that could not be read must never read as "nothing is registered". |
| `task:reconcile-stale-agent-assignment` | Self-healing clears stale durable Agent.taskId/state drift while preserving file-scope leases. |
| `task:reconcile-engine-downtime-active-timing` | Self-healing shifts active-task anchors to exclude proven stopped-engine wall-clock. |
| `task:reconcile-engine-downtime-active-timing-no-action` | Self-healing finds no active task qualifies for downtime-timing reconciliation (no-action). |
| `task:reconcile-undeclared-column` | Self-healing re-homes a row out of a column its workflow no longer declares. |
| `task:reconcile-wedged-active-merge` | Self-healing reclaims a wedged single-flight merge entry. |
| `task:reconcile-stranded-completed-no-action` | A stranded-completed promoter withholds promotion of an all-steps-done/skipped task with a failure-park provenance (no-action). |
| `task:reconcile-legacy-adoption` | Self-healing startup adopts a pre-cutover legacy task row through the KTD-8 adoption table. |
| `task:reconcile-archived-into-done` | Self-healing moves a live historical archive row or restores a cold snapshot into the task's workflow completion lane. Metadata is limited to the task ID, source, counters, and a fixed outcome. An unchanged retained no-op decision is reported once per (source, task) episode and re-announced only when the decision changes; moves, restores, and other state changes always emit (RUFU-695). |
| `task:review-remediation-declined` | A review-lane fix round was admitted and then refused (unavailable checkout, zero/exhausted revision budget, operator hold, or a recovery owner that produced no outcome). One row per narrated decline; a round that scheduled work writes nothing. |

### The dead-session WIP orphan release (RUFU-1209)

`recoverOrphanedExecutions` was annotation-only (FN-5337) while the acting lane (the FN-6736 arm of `reclaimSelfOwnedBranchConflicts`) never admitted a dead card, so a WIP-lane card whose execution session died with its step stuck `in-progress` held its WIP slot with no named recovery owner. RUFU-1209 promoted the pass to exactly one owner with a closed proof ladder, and the two events below are its record. Both are deliberately outside the curated delivery-pipeline catalogue and are documented here as prose.

`task:orphan-wip-slot-released` records one GRANTED disposition: metadata is `{ taskId, disposition: "failed-park" | "execution-rearm", outcome: "granted" | "refused", authorityVerdict? }`, ids and fixed enums only. `failed-park` means the candidate's retained checkout was proven empty by the destructive-class delivery proof and the card was parked `status: "failed"` IN PLACE — status and error only, no column move, and no `worktree`/`branch`/`sessionFile`/step-ledger field cleared; the slot release rides the RUFU-362 `isFailedWipPark` atom, and operator Retry is the door back. `execution-rearm` means the checkout proved occupied and the card was handed to the existing re-entry authority (`attemptExecutionRearm`, sanctioned reason `self-healing-session-recovery`); `authorityVerdict` is that authority's own outcome token (`rearmed`, `refused-*`, `attempt-failed`), never a paraphrase. Paths, branch names, error prose, and the park sentence never enter the row — the operator sentence lives on the card's own row and its deduped History line.

`task:orphan-detected-no-action` keeps its FN-5337 meaning — the card was examined and NOTHING was done — and gains a `refusal` key naming the closed ladder code (`ORPHAN_WIP_SLOT_RELEASE_REFUSALS` in `packages/engine/src/self-healing.ts`): `operator-park`, `user-paused`, `settings-unreadable`, `auto-merge-off`, `workspace-card`, `no-retained-checkout`, `dependency-blocked`, `overlap-wait`, `live-session`, `continuation-state-unknown`, `active-continuation`, `active-heartbeat`, `recent-run-audit`, `leg-not-materialized`, `delivery-proof-unknown`, `row-changed`, `park-write-refused`. One query over the key answers "why is this card still parked?" per card. The pass's invariants, which the rows and the ladder both honor: an unanswerable rung REFUSES with its named code and nothing below ever reads "could not prove" as "proved safe to release" (a `unknown` delivery proof, a missing continuation reader, and an unreadable leg are all refusals, never absences); the pass never reads `task.executionStartedAt` as its age input — a null there is the trap that made `isPhantomExecutorBinding` silently refute this class forever; the delivery proof is read LAST and with `freshnessClass: "destructive"` + `force: true`, so a stale cached `empty` may not license a park; and the granted park re-reads the live row first and refuses `row-changed` when the card moved, paused, or changed checkout underneath the proof.

### Stranded workflow continuation reclaim

`reconcileStrandedWorkflowContinuations` records what it did to a stranded continuation row: `workflowWorkItem:reconcile-stranded-requeued` when the row becomes claimable again and `workflowWorkItem:reconcile-stranded-retired` when its task can never run it again (deleted, archived, or soft-deleted). Both carry ids/counts only — `taskId`, `workItemId`, `nodeId`, `kind`, `priorState`, the fixed `reason`, and `stalenessMs` — never `lastError` prose or node config. A suppressed action emits nothing. Since RUFU-547 both rows also carry `deferralWidthMs` (the re-check width in force for the wedge, which a re-queue clears on the row but preserves on the card) and `announceSuppressedBy` (`durable-episode` | `in-process-memo` | `none`), so a query can answer "why did this reclaim produce no card history line?" without reading the sweep.

RUFU-263 made the sweep read the row's `blockedReason` before acting, because `held` is not one condition: a wait the store's own claim predicate can re-take (`workflow-principal-*`, `workflow-named-principal-*`, `workflow-role-pool-*`), an FN-514 delivery lock (`workflow-human-merge-approval*`), and a file-scope wait whose blocker the task still names (`file-scope:<blockerId>`) are all owned by another seam, so the sweep leaves them untouched and writes no row at all.

`workflowWorkItem:reconcile-stranded-no-action` is the deduped sibling for the two conditions the sweep must keep re-checking without re-firing every pass: a dependency wait with no dedicated releaser (`dependency:<taskId>`, `dependency-configuration-blocked`) and an unclaimable hold it has already announced once. The sweep stamps the row's own `retryAfter` on a 30-minute → 2-hour → 6-hour ladder. Metadata adds `reason` and `nextCheckAt` to the same id/count set, plus RUFU-547's `deferralWidthMs` and `announceSuppressedBy`; before this event the only trace of these conditions was one `[recovery] workflow continuation re-queued` task-log line per ~15-minute pass (RUFU-220: 782 identical lines while the card never moved). All three rows use the FN-9175 bounded best-effort seam and are intentionally outside the curated delivery-pipeline event catalogue, whose member-shape guard accepts lowercase event prefixes only.

**What the row is not, and what carries the bound instead (RUFU-547).** An earlier revision of this page stated the stamped `retryAfter` was "both the bound and the evidence - it survives a restart". That was true of the deferral and false of the two things readers assumed it covered. The row is the artifact this sweep and the re-holding seam keep re-creating: the re-queue write nulls `retryAfter` in the same pass that announces, and `holdPlanReviewNoOpContinuation` re-holds the wait through `replaceActiveTaskWorkflowContinuation`, whose insert leaves the column at its default. So the ladder's width, read off that column, was `NaN` on almost every pass and answered rung 0 forever (the measured ~38-minute cadence: one rung plus pass granularity), while the once-per-condition memo - a process-local `Set` - was empty for every new process. Measured 2026-11-11: two byte-identical `[recovery]` lines three seconds apart on one card, which one shared `Set` cannot produce.

Both numbers now live on the CARD, in `tasks.source_metadata` under the key `strandedContinuationReclaim`, because the card is the identity that survives a row replacement. The episode is `{ signature, nodeId, deferralWidthMs, announcedConditions[], lastAt }`: `signature` is `self-healing:stranded-reclaim:<nodeId>` (a foreign signature under the same key reads as no episode), `nodeId` names the WEDGE, `deferralWidthMs` is that wedge's monotonic high-water, and `announcedConditions` is a FIFO ledger capped at 8 entries whose keys are `strandedHoldConditionKey` signatures. Reads are structural: a malformed episode degrades to "no durable episode" - today's floor - and never to a fabricated rung or a silence. Writes go through the key-preserving `sourceMetadataPatch` channel so `duplicateOfTaskIds`, `handoffFrom` and the planning episodes survive, and the write happens after the guarded row transition, never inside it, because a bookkeeping write must not be able to lose, block, or reverse a recovery. That rule cuts both ways and one of its first tests came from this change itself: an episode write or clear that a store cannot perform (the method absent, or the write throwing) is absorbed and logged, never allowed to escape the branch, because an escape lands in the per-item catch and silently cancels the *recovery's* own event row and card line. Measured while covering this: a reveal whose store had no task-row writer cleared the row correctly and emitted nothing at all. Losing the ledger costs the next episode its cadence; losing a reveal record costs this reveal the only two surfaces an operator can read, so the degradation always takes the first. A durable announce suppresses the card line for 24 hours; past that a still-stuck wedge gets exactly one more honest line ("still stranded") and no row transition. The episode is cleared by RUFU-299's reveal, which ends the deferral it described, and by an operator Retry, which is the sanctioned answer to "look at this again now".

**The orphan read and the repeated-failure bound (RUFU-776).** `workflowWorkItem:reconcile-stranded-retired` also carries `reason: "task-missing"`: the sweep reads the owning card through the house fail-soft reader (`readLinkedTaskOrUndefined`), so a typed `TaskNotFoundError` — a hard-deleted card, or a tombstone read without `includeDeleted` — yields `undefined` and drives the classifier's existing `task-missing -> retire` disposition instead of throwing into the per-item catch. Before this, the plain reader's throw made that branch unreachable in production and the same warn line repeated every maintenance pass (measured: 3040x / 2542x / 2200x / 1272x / 1271x / 179x for six orphaned continuations in one process) while the rows were never released. A transient store failure is still never converted: only the typed miss retires.

Repeated per-item failures of one continuation now leave a durable record in two places. The queryable one is the existing `sweep:candidate-failure` row (see the RUFU-898 section below): one per `(sweep, card, stage, 6-hour window)`, and for this sweep it is the durable record of a permanently failing continuation row. The second lives on the row itself: one state-preserving compare-and-set writes `retryAfter` at the width the shipped deferral ladder dictates (`nextReclaimDeferralMs` — the same rung lookup the wait path consumes), anchors `deferredSince` on first observation, and records a bounded one-line failure identity (`reconcileStrandedWorkflowContinuations: <ErrorName>: <message truncated to 200 chars>`) in the row's own `lastError` column, which health reporting deliberately excludes. Past `RECLAIM_DEFERRAL_HORIZON_MS` the stamp is refused, so the bound stops postponing and the row stays due and examinable; `runnable`/`retrying` rows and holds owned by a due-gated seam (`workflow-principal-*` families, the human-merge-approval marker) are never stamped, because a stamp would hide the row from the only seam that can release it. One class carries no stamp at all: when the row's OWN transition write is what throws, nothing writable exists, the per-window `sweep:candidate-failure` row is the only durable record, and the row deliberately stays due forever — hiding a row whose writes are failing is the freeze RUFU-299 removed.

### Workflow switch continuation retirement (RUFU-1068)

A workflow switch reconciles the card's COLUMN; RUFU-1068 makes it reconcile the card's durable graph position too. When a card is switched to a workflow whose IR does not declare the node its `kind:"task"` continuation row is parked on, the row is retired (`packages/core/src/task-store/workflow-switch-continuation-ops.ts`, wired after the selection commits in BOTH switch seams - bare `selectTaskWorkflowImpl` and `selectTaskWorkflowAndReconcileImpl`) with `lastError: "superseded-by-workflow-switch"`; declared siblings survive through the cancel primitive's `excludeIds`, and a stale `workflowIrPin` trio naming an undeclared node is cleared with the retirement. Placement after the switch stays the exclusive province of `resolveResumePlacement` - the apply step retires, it never re-points.

`task:workflow-switch-continuation` records each reconciled switch with ids, counts, and fixed enums only: `workflowId`, `fromColumn`, `toColumn`, `retiredCount`, `keptCount`, `undeclaredNodeIds` (capped at 8), `pinCleared`, `outcome: "retired"`, and `source` (`select` | `select-and-reconcile`). Zero retirements write zero rows, zero History lines, and zero writes - the seam is idempotent, so the reconciling seam's double invocation in production emits exactly one record. It is deliberately OUTSIDE the curated delivery-pipeline catalogue (the member-shape guard accepts lowercase event prefixes only) and complements `task:workflow-switch-torn`, which records a torn COLUMN switch: one names the position left behind, the other names the column left torn.

### Stranded deferral horizon

RUFU-299 bounded that ladder. The rung width was always written ahead of `now`, so a hold parked at the 6-hour rung vanished from `listDueWorkflowWorkItems` — which gates on `retry_after <= now OR retry_after IS NULL` — and the sweep that had just named the wedge could not see the row until the rung expired. A wait whose blocker never clears was therefore re-measured four times a day at best, and its deferral looked like a healthy quiescent card. The horizon is now seven days from a durable episode anchor, `workflow_work_items.deferred_since` (migration `0095`), which the sweep stamps at the first deferral and re-stamps — never slides forward — on every later one. The anchor cannot be derived from `retry_after` (that is the thing being bounded) or from `updated_at` (the sweep's own transition writes bump it every deferral), so it is its own column; the horizon is a code constant, not a setting, because the value is a safety bound and no project should be able to dial it away. At the horizon the sweep refuses its own cadence control: `action: "reveal"` clears `retryAfter` and the anchor under a compare-and-set, which re-parks the card into its own hold and re-raises its stall/wedge within one pass, so a stuck wait can no longer hide from an operator for longer than a week.

Two events carry the episode, both ids/counts/outcomes-only and both outside the curated catalogue like their siblings. `workflowWorkItem:reconcile-stranded-defer-sustained` marks a deferral that re-applied the already-saturated top rung — the point where the ladder stops being the explanation — and adds `deferralAgeMs` and `rungMs`; `deferralAgeMs` is `null` when a pre-anchor row saturated without one, which is unknown rather than a zero-age episode. It is written on **every** saturated pass and is deliberately not deduped, because "how many times has the widest rung been applied?" must be a `COUNT` query; it is not the retry-storm shape the memos bound, since a saturated row sits in the future for the whole rung, capping it near four rows per card per day. `workflowWorkItem:reconcile-stranded-revealed` marks the refusal itself and adds `deferralAgeMs`; it is written only after the compare-and-set is confirmed against the persisted row, so it cannot over-count a lost race, and clearing the anchor is what makes it once per episode. Each episode also gets exactly one `[recovery]` card-history line at saturation and one at reveal; both are bounded by the memo pair above, and since RUFU-547 the durable half means a restart no longer costs a re-announced line - the process-local memo is now only the strictly additive second source that keeps a failed episode write from resurrecting a line the live process already wrote.

Two corrections to the audit that motivated this work belong here, because both would misdirect the next reader. The notification gap was never `reconcileReviewStallWedgeNotifications` "reading through the same blinded due-read" — that sweep queries task rows by column and never touches the due-gate, so it stayed healthy and RUFU-285's `converge` still fired. The gap was self-inflicted and invisible: the deferral's own `retryAfter` write removed the card from the next pass, which is why the wedge re-check could not fire. The second correction is that RUFU-285's `converge` action must keep precedence: widening the stranded sweep to requeue a dependency hold whose task row is itself wedged would be a second requeue authority for one wedge, and two authorities are how RUFU-220's storm happened. The horizon therefore adds no new mover — only the one the classifier already owns.

### Orphaned git child reaper

`worktree:orphaned-git-child-reaped` records one signal-only termination pass (RUFU-210) over reparented git child processes still holding a removed task worktree as their cwd — the post-mortem shape of the RUFU-194 incident (`git rebase --continue` → `git commit -e` wedged on a missing editor for 1d13h after the worktree was gone). The sweep runs at startup recovery and, cadence-gated with the other git/worktree churn steps, in maintenance batch 1. A candidate must be a `git`-named process under a registered worktrees scan root whose directory is proven removed (readlink failure or the kernel ` (deleted)` cwd suffix) and whose `/proc` starttime proves it is older than the 30-minute grace floor; it receives SIGTERM, then SIGKILL after a 5 s grace, capped at 10 reaps per sweep. The sweep signals processes only — it never mutates task, worktree, or lifecycle state. One row is emitted per deleted worktree path with `target` = the path and metadata limited to `count`, `pids` (capped at 20), `ageMs`, the fixed `reason` (`deleted-worktree-cwd` or `deleted-cwd-suffix`), and `outcome: "reaped"`. Command lines, argv, other-process cwd values, and error prose are never recorded. On a host without `/proc` the sweep emits nothing at all — the absent row is the signal that the host could not be probed.

`worktree:orphaned-git-child-reap-no-action` is the deduped sibling: emitted once per manager lifetime (re-armed after any reap row) when the sweep ran on a probeable host and found no candidates, with `target: "orphaned-git-children"` and metadata `{ count: 0, outcome: "no-action" }`. Both writes use the FN-9175 bounded best-effort seam and are intentionally outside the curated delivery-pipeline event catalogue.

### Checkout-emptiness proof cadence (RUFU-487)

`worktree:emptiness-proof-cadence` records one bounded row per **candidate-bearing** proof pass of the checkout-emptiness prover — a pass with zero candidates writes no row, because a pass that asked about nothing proves nothing worth recording. The reason it exists: RUFU-487 split the prover's freshness bound by purpose so the dormancy-blocker asks stop re-proving resting checkouts every ten seconds, and a cadence change is only trustworthy if it is countable after the fact. The row answers "how many answers were reused, how many proofs ran, and why was anything re-proven" without anyone re-profiling.

The prover owns the counters (it tracks reuse and proof events as they happen); the emit happens where a store exists — the `scheduler.ts` and `self-healing.ts` lanes only — because the prover holds no store and cannot emit itself. Each lane snapshots the cumulative counters around its fan-out, emits the delta, and the shared core wedge cooldown (`WEDGE_RENOTIFY_COOLDOWN_MS`, imported — never a copied literal) bounds a sustained candidate set to one row per window per `(source, freshnessClass)` via `claimEmptinessCadenceWindow`. `target` is the fixed non-path literal `checkout-emptiness` and the `runId` is a bucketed synthetic id (`checkout-emptiness-cadence:<source>:<class>:<window-bucket>`); `domain` is `"git"` and the event is declared in `GitMutationType` — an out-of-enum domain silently destroyed every row of an event once (RUFU-430). Metadata is ids/counts/fixed enums only: `candidates`, `reusedCount`, `provenCount`, `backoffStage` (the high-water stable-reuse count any entry reached), `reprovenReason` (one of the prover's closed re-prove reasons, `mixed` when several causes share a pass, or `none` when everything was reused), and `freshnessClass`. Paths, branch names, ref chains, error text, and checkout content never enter this row — the per-card story already lives on the card's History lines. Emission uses the FN-9175 bounded seam: an absent, throwing, rejecting, or hanging sink leaves proof, reuse, and every classification decision identical. The event is deliberately **outside** the curated delivery-pipeline catalogue and is documented here as prose rather than as a table row whose leading cell is a backticked event name.

### Worktree pin re-derivation (`worktree:pin-rederived`)

`worktree:pin-rederived` records one acquisition-corrected cache disagreement per repaired pointer, through the FN-9175 bounded seam under `domain: "git"`. It is deliberately outside the curated delivery-pipeline catalogue and has no table row here; it is documented as prose. The closed `source` vocabulary (declared in `packages/engine/src/util/run-audit.ts` as `WORKTREE_PIN_REDERIVED_SOURCES`) is:

- `acquire` — the singular pinned-worktree pointer repair in `acquireTaskWorktree`, carrying `{ taskId, previous, derived, source }` (SHAs and branch names only).
- `workspace-member-acquire` (RUFU-569) — a workspace MEMBER entry whose persisted `worktreePath` sat outside the current project root and was re-derived by `acquireWorkspaceRepoWorktree` inside the acquiring task-locked transaction. Its row carries exactly `{ taskId, source }`: no paths in the row (the old and derived paths live on the card's History/task-log line), no branch names, no extra metadata keys. `target` is the member's repo-relative path.

<!--
FNXC:WorkspacePathMigration 2026-12-13-00:15:
RUFU-569 added the second source value only; the event already meant "acquisition corrects a
persisted cache that disagrees with the derived path", so no new mutationType and no table row were
invented. The row's purpose is to make a project-path-migration repair countable after the fact:
branch, baseCommitSha, and landedSha are untouched by the repair, and the old workspace tree is
never deleted by this lane — deletion stays an operator decision taken after the rows are repointed.
-->

### Cross-repo declaration refusal (`worktree:target-repository-refused`, RUFU-847)

`worktree:target-repository-refused` records one bounded row per refused cross-repo declaration at the acquisition chokepoint: a card declared `targetRepository` and the declared repository cannot host its lane (missing directory, not a git repository, an unusable configured `worktreesDir`, or a relative/`~`-prefixed declaration refused before any probe). It is deliberately outside the curated delivery-pipeline catalogue and has no table row here; it is documented as prose, in the same exception pattern as `worktree:pin-rederived` and the RUFU-346/RUFU-283 family.

The row exists so a repeated doomed dispatch is countable after the fact: the loud half of the refusal (the named path and the remedy sentence) lives on the card's History line via `store.logEntry`, and the row carries only `{ taskId, reason, outcome }` where `reason` is one closed `TargetRepositoryRefusalCode` and `outcome` is the fixed `"refused"`. The refused PATH never enters the row or its metadata, because an operator-authored absolute host path in the audit store would carry the whole deployment layout with it. The refusal is terminal for the dispatch: no branch, no worktree, and no `task.worktree`/`task.branch` write happens in either repository before the throw, so a second attempt refuses identically instead of degrading into project-repository acquisition. Emission uses the FN-9175 bounded seam under `domain: "git"`; an absent, throwing, or hanging sink leaves the refusal and the card-log line identical.

### Vanished task-directory detection

`task:vanished-approved-work` records one finding from `reconcile-vanished-task-dirs` (RUFU-283): a `.fusion/tasks/<ID>/task.json` mirror whose id resolves on **no** board read. It exists because RUFU-225 kept its mirror, its `in-review` column, an `APPROVE_WITH_NOTES` code-review verdict and 3 unmerged commits while resolving on no board read, and the board's silence was the only report — the integrity report is row-only (`status: "ok"` was correct), and FN-6783's orphan re-import needs a fully absent id plus a 7-day window the mirror never reached.

The literal names the class the operator must never lose silently — approved work with an unmerged branch — and `reason` says which neighbourhood the disappearance is. The surviving taxonomy after RUFU-555 (consolidated with RUFU-437) is exactly four values: `row-missing-branch-unmerged` (no row anywhere and the branch still carries commits — the original RUFU-225 shape), `row-missing-branch-missing` (no row anywhere and nothing was found undelivered on the branch — RUFU-1170: this class covers both a branch whose content provably reached the integration branch and a branch whose ref is gone, because what is lost in both is the card record, not the code), `row-tombstoned-branch-unmerged` (a tombstone row whose branch still holds unmerged commits — the same RUFU-225 net, now the only tombstone shape that can report), and `state-unresolved` (no row anywhere and the branch could not be probed). The two tombstone-negative reasons (`row-tombstoned-branch-missing`, `row-tombstoned-branch-unprobed`) are **deleted**, not deprecated: a soft-delete tombstone and an archive snapshot are accounted-for inventory, and under the positive-evidence invariant no classifier path can produce them. Historical rows keep their recorded reason strings verbatim — run-audit metadata is jsonb, unconstrained by the enum — so no durable record is lost.

**The positive-evidence invariant (RUFU-555, consolidated with RUFU-437).** A finding requires either `unmergedCommitCount > 0` (proof of commits that live nowhere else) or an id that resolves on no board surface at all. Concretely: `liveRowExists` is silent; a tombstone is silent unless its branch holds unmerged commits (`row-tombstoned-branch-unmerged`, the RUFU-225 net that stays); an archive snapshot is silent; only an id absent from every board surface produces the `row-missing-*` / `state-unresolved` branches. The motivating measurement: archive-then-delete leaves a tombstone that shadowed the archive snapshot in the presence read (`inArchive: false` beside `tombstoned: true`), so every pass classified the id as vanished — 186 findings in 30 minutes on 2026-10-04, per-card totals in the hundreds (AIWO-129: 267, BANKS-076…079: 280 each), and the reason flip-flop between passes that alternated the mailbox key produced two notices per cooldown for one card (RUFU-437's exemplars: SANE-441…527, all branchless tombstones). Both halves are fixed: the presence read reports the archive fact for every id it returns (tombstones no longer shadow it), and the classifier refuses to alarm on a tombstone or archive id without positive branch evidence. **`unmergedCommitCount: null` means UNMEASURED and never makes a tombstone an alarm** (RUFU-437 requirement 3); for an id absent from every board surface it stays the `state-unresolved` alarm. One decision is recorded here rather than implemented: RUFU-437 floated a non-alarm `mirror-after-soft-delete` reason ("at most one informative record") and this task did **not** add it — emitting anything under `task:vanished-approved-work` re-creates the alarm noise this narrowing exists to remove, and a deliberate deletion is already durably recorded by `task:deleted` / `task:row-purged-for-resurrection`. `docs/task-management.md` and the RUFU-690 measurements above named `column='archived'` as the sentinel soft deletion stamps together with `deletedAt` (211 of 229 reported ids in one three-hour window); that is precisely why the accounting decision reads `tasks."column"`, not the archive tables, which the empty post-FN-9187 `inArchive` source would never confirm.

**What `unmergedCommitCount` measures (RUFU-1170).** It counts commits on the task branch that are **not proven delivered** to the integration branch, decided per branch by `createUnmergedCommitProbe` (`packages/engine/src/notification/vanished-task-detection.ts`): ref existence, then `git merge-base --is-ancestor`, then `git cherry` patch-equivalence, then a comparison of the branch's aggregate net-delta `patch-id` against a bounded scan of base-side landed commits, plus the provably-changes-no-bytes path. It used to be `git rev-list --count <branch> --not <base>`, which measures ancestry *distance* and has no opinion about delivery — and because this project lands by squash by default, a squash-landed branch is permanently "1 ahead", so the field reported delivered cards as lost work (measured 2026-11-22T23:31Z: 2 of 6 findings false). The tri-state is unchanged in meaning and load-bearing: `null` = a read the verdict needed could not run (never collapsed into `0`), `0` = the reads ran and the branch's content is provably on the integration branch, a positive = commits genuinely not proven delivered. The `0` is a positive claim about a ref that exists — the existence guard answers `null` for a missing ref — and it **records its run-audit row and sends no mailbox notice**: the gate (`vanishedFindingRequiresOperatorNotice(reason, unmergedCommitCount)`) reads the count as well as the reason, because the reason list suppresses nothing for the `row-missing-*` half of the taxonomy and a delivered card would otherwise keep paging under a new label. See [`docs/solutions/reliability/vanished-work-delivery-verdict-counted-ancestry-distance-rufu-1170.md`](solutions/reliability/vanished-work-delivery-verdict-counted-ancestry-distance-rufu-1170.md) for the six-shape measurement table and the exact commands.

**Emission cadence (RUFU-523).** One row per **distinct finding signature per 6-hour window**, not one per sweep pass. The signature is `reason|branchRef|unmergedCommitCount|gateApproved` (`vanishedWorkAuditSignature`), and the window is `WEDGE_RENOTIFY_COOLDOWN_MS` — the same constant the mailbox key buckets by, so the durable row and the operator notice re-announce a standing finding on one clock. The first report of any finding is unconditional; a signature change (a late branch push moving `unmergedCommitCount`, a branch ref that finally disappears, a gate verdict that appears, a reclassification of the row evidence, or — since RUFU-1170 — a branch measured as delivered moving its count to `0`) records immediately; an unchanged finding records again when the window re-arms. Guard state is per project database (a `WeakMap` keyed by the store), in-memory, and never a lifecycle dependency, so an engine restart re-announces a standing finding once — the same accepted bound as RUFU-442 and RUFU-431. What the bound may not do is hide a finding's age: because the re-report carries the *same* signature, the finding's original age stays readable from the **first** row's timestamp. Only the row is bounded — `detectVanishedTaskDirs`'s per-pass summary (`scanned`/`candidates`/`probed`/`findings`/`alerted`/`suppressed`) stays disk truth for the pass that ran. The row bound and the notice bound are separate decisions and can disagree on purpose: the transition from a positive count to a proven `0` writes its re-report row (the observation genuinely changed) while the mailbox is never consulted a second time.

This replaced an unconditional per-pass row, measured against production 2026-10-03 01:30: 939 rows over 125 distinct tasks in 7.5 hours, 64 rows inside one 15-minute window, i.e. about one re-report of every stable finding per maintenance pass. RUFU-283 had already made the notice idempotent and left the row growing. Consequence for every reader of this table: `count(*)` over this mutation type counts findings again, and the sibling refusal family (`task:auto-merge-finalize-column-mismatch-no-action`) was already bounded at its own funnel by RUFU-431 with a finer metadata-derived key — see below.

### Approval-hold pair invariant (RUFU-297)

`task:move-cleared-approval-hold` is emitted post-commit by the core move implementation when a **user-driven move out of a review lane** clears an approval hold whose evidence the reopen hooks just destroyed (or the gated-session pause shape the move supersedes). Metadata: `{ priorStatus, awaitingApprovalReason, fromColumn, toColumn, moveSource, outcome: "cleared" }` — the reason-code enum (`"none"` for the bare marker), never hold prose or error text. It is written by `@fusion/core` through the FN-9177 bounded seam, so — like the vanished-work pair — it sits intentionally outside the curated delivery-pipeline catalogue. The row is the audit proof of the pair invariant at the move seam — but only for the shape it was authored for: a **user-driven, approval-held** review exit. Correction (RUFU-1213): it was never a generic wipe witness. A `step-wiping` review exit with **no** such row does NOT mean the move preserved the evidence — an engine-sourced or otherwise non-approval-held wiping move produces no `task:move-cleared-approval-hold` row while still discarding the gate rows. The generic wipe record is the RUFU-908 `sourceMetadata["gate-evidence-wiped"]` episode (written in-transaction, ungated by move source) plus, since RUFU-1213, exactly one History line per wiping move on a non-approval-held card, emitted at the move seam for every move source and deduped against this pair. **No new run-audit mutation type was added**: the episode plus the History line are the wipe record, and the curated catalogue stays table-for-table. For an approval-held user move the pair invariant's second half still holds: no such row means the move preserved the evidence (plan-approval release, graph remediation, `preserveStatus`, `userPaused`).

`task:reconcile-orphaned-non-convergence-hold` is the sweep-side twin (defect B): a card can hold
`status: "awaiting-approval"` + `awaitingApprovalReason: "code-review-non-convergence" | "plan-review-replan-cap"`
after its `workflowStepResults` were already destroyed, whose only pre-existing exit was merging the card —
exactly what the escalation hold was meant to defer. RUFU-297 shipped this event for the Code Review
class alone, so every card carrying the other drifted shape stayed silently merge-blocked; RUFU-314 widened
it to both (its `mutationType` declaration is unchanged — only its description, and the `reasonCode` values
that actually occur). The `reconcile-orphaned-non-convergence-holds` sweep clears either drifted shape
**in place** (no lifecycle move) when no pre-merge step result carries the `failed`/`advisory_failure`
evidence any more, skipping live sessions, pauses, and merge-active work. Discovery is `listTasks` over
every unarchived lane, not `getReviewTasks()`, because the cap park is authored from the planning/executor
lane — the wider scan still only clears in place.
Metadata: `{ taskId, column, priorStatus, reasonCode, outcome }` — five keys, pinned exactly by
`self-healing-orphaned-non-convergence-holds.pg.test.ts`. `reasonCode` is the fixed hold-reason enum (which
ladder parked the card — the two shapes are otherwise identical rows). The row carries no `phase`, no
`source`/`taskLineageId` envelope, and no rendered `awaitingApprovalReason` copy: RUFU-314 put the emit on
the FN-9175 seam (`emitBoundedRunAudit` directly, synthetic `self-healing` run id) precisely because the
run-auditor wrapper it replaced forwarded those envelope keys and no-op'd silently with no run context.
Neither value is prose — the `reasonCode` enum names both — so the closed set is what operators query.
The bounded seam is covered behaviorally, not by inspection: `non-executor-run-audit-sink-health.test.ts`
runs both reason codes through absent / throwing / rejecting / hanging / late-settling sinks and asserts the
clear, the task-log entry, and the pass count are identical in every mode while each non-absent mode still
lands exactly one closed-shape row.

Metadata is ids/counts/fixed enums only: `taskId`, `reason`, `branchRef`, `unmergedCommitCount`, `gateApproved` (whether a gate actually approved the card — `false` is a still-live card that vanished, not a false positive), and `salvageTarget`. Mirror prose, status text, step results, and error strings are never recorded — the mirror is read defensively for `column`/gate rows and discarded. `target` is `task:<ID>` and `agentId` is `self-healing`. The row is written before the mailbox notice, so a mailbox outage still leaves a queryable record; `unmergedCommitCount: null` is the honest "unknown", never a zero, and `0` is the opposite claim — a proof that the branch's content is on the integration branch (RUFU-1170). No key was added or renamed to carry that: the tri-state already had the room.

The matching operator notice is a `system:vanished-work:<taskId>:<reason>:<bucket>` mailbox message (`sendMessageOnce`, 6-hour bucket), not a `NotificationService` wedge: wedge dedupe and cooldown hang off the task row, which by definition does not exist here. **The notice is gated by reason and by the delivery verdict; the audit row is by neither.** Since RUFU-555 the gated classes no longer reach the notice gate at all: a tombstone or archive id with nothing proven on its branch returns `null` from the classifier and produces no finding, no audit row, and no notice — the delete that produced the tombstone is itself the explanation, the id stays reserved, and `deleteTask(id, { allowResurrection: true })` is the way back. Paging on the old tombstone-negative classes measured ~700 messages a day (15,101 system messages since 2026-09-24) against 11 cards with proven unmerged commits and 18 with no row anywhere. Alarm is kept for proven unmerged work on any row shape and for every reason where no row exists at all — **except** where the probe proved delivery: `vanishedFindingRequiresOperatorNotice(reason, unmergedCommitCount)` also answers `false` for a `0` in every class (RUFU-1170), because for the `row-missing-*` half the reason list alone suppresses nothing and a squash-delivered card would keep paging under a re-labelled reason. The suppression list is now deliberately EMPTY and stays a declared structure so a new class defaults to alarming; a future quiet class must be added to it explicitly. `vanishedFindingRequiresOperatorNotice` owns the rule, and the sweep emits at debug (not warn) for a suppressed finding, because the audit row — not the log — is its record. See [`docs/solutions/reliability/vanished-task-directory-rufu-225.md`](solutions/reliability/vanished-task-directory-rufu-225.md) and [`docs/solutions/reliability/vanished-work-delivery-verdict-counted-ancestry-distance-rufu-1170.md`](solutions/reliability/vanished-work-delivery-verdict-counted-ancestry-distance-rufu-1170.md).

`task:row-purged-for-resurrection` is the purge half of the same defect. `deleteTask(id, { allowResurrection: true })` physically removes a soft-delete tombstone, which is the only path that can reuse a vanished id, and it used to delete the `task_workflow_selection` / `workflow_steps` children first and the parent second with no audit row at all. The audit write now shares the parent-delete transaction (`emitBoundedRunAudit` is not usable there — a rolled-back delete must not leave its forensic row behind), so an unaudited removal is unreachable by ordering and a failed audit write raises `TombstonePurgeUnauditedError` with the tombstone intact. Metadata is `taskId`, `operation` (`createTask`/`duplicateTask`/`refineTask`), `allowResurrection`, `forceResurrect`, `deletedAtPresent`, and `purgedWorkflowStepCount`. This is an intentionally **awaited, unbounded** transactional writer (class C), not the bounded best-effort seam.

Both events are deliberately outside the curated delivery-pipeline event catalogue above: neither is a delivery-pipeline step, and `reconcile-vanished-task-dirs` repairs nothing. Their shape is pinned by `packages/core/src/__tests__/vanished-task-detection.test.ts`, `packages/engine/src/__tests__/vanished-task-detection-sweep.test.ts`, and `packages/core/src/__tests__/tombstone-purge-audit.test.ts` instead.

### Lane-capability bind revalidation and repair (RUFU-272)

`task:lane-capability-declined` is emitted by the heartbeat wake gate when a wake carrying an explicitly assigned card re-runs the bind verdict and the lane is capability-ineligible for it. The decline suppresses only this dispatch — the binding is untouched — so without this row the only trace was a warn log and the card sat in the lane's todo forever. Metadata: `{ outcome: "declined", taskId, agentId, column, code }`, emitted through the FN-9175 bounded seam under the wake's real `runId`, deduped with a 10-minute cooldown per (lane, card, policy, code); the decline sentence is never recorded.

<!--
FNXC:RunAudit 2026-12-19-15:41 (RUFU-1138):
The candidacy parenthetical now enumerates only the implemented decline reasons and their fail-open unknowns. A
`nothing-to-review` decline still uses `review-candidacy-mismatch`; the reviewer-run ledger is a dispatch output, not
an admission input, and the former absence-of-evidence and open-run claims were never implemented.
-->
`code` names WHICH question refused (RUFU-369): `lane-capability-mismatch` is the executor-side verdict (may this lane
ever touch a card in this lane-class), while `review-candidacy-mismatch` is the reviewer-side one (does this card owe a
review right now — the card's column not being a review-class lane of its own workflow (a terminal lane and a plan-only
fast lane are instances of this conjunct), `isCodeReviewExcluded(task)` (review level 0 or an explicit
`enabledWorkflowSteps` list omitting the code-review group), `noCommitsExpected: true`, a recorded `code-review`
verdict (counting the merge-authority-accepted stale-callback waiver as satisfying the gate), or a `nothing-to-review`
delivery census all exclude it; an unreadable workflow yields `{ known: false }` and an unanswerable census yields
`undefined`, both failing open). The code joins the dedup key deliberately: a lane whose refusal changes reason
must be announced again, and the two classes are different operator decisions. Both ride the same row, the same cooldown
map, and the same no-mutation settle contract — a candidacy decline moves no card, fails nothing, strikes nothing, and
never unbinds. Which arm refused is readable from the code, so no exclusion prose enters the row: the sentence naming
the reason (`No commits expected: true`, `code-review already approved`) is written to the engine heartbeat log, and the
review-ledger refusal witness keeps its own shared prefixed reason sentence so its signature dedup stays intact.

The same decline now settles the review attempt it refused, and RUFU-682 is why. When the refused attempt is one the
review dispatch sweep opened, the decline closes that reviewer-run row as `failed` with reason
`lane-capability-declined:<assignmentPolicy>/[<roles,…>]` — the lane's policy signature, produced by `laneCapabilityDeclinePolicy`
through the reason builder `reviewerRunLaneDeclineReason`; measured live: `lane-capability-declined:auto/[reviewer]` (witness closer:
`declineReviewerRunForLane`, which refuses to settle a row another reviewer opened). That reason is what the sweep reads
back as a recorded refusal: it classifies the card as **`capability-declined`**, announces the sentence once per card per policy
episode through the card's History, and routes no further dispatch to that binding, so the refusal is the last dispatch the lane ever
receives under that signature. It is **not** a `reviewer-busy` park: the card stays un-parked with no error, because the refusal is a
routing fact about one binding, not a fault in the card. The signature is what lifts it — editing the lane's **roles** or its
`runtimeConfig.assignmentPolicy` changes the signature, so the previous refusal stops proving anything and dispatch re-arms on the next
tick; the lane's binding is not part of the signature, and changing it alone does not re-arm.
No new event is emitted, because the existing row already names the defect; what was missing was that the row's evidence lived where
the deciding loop could not read it. The refusal itself stays countable through the ledger: `select rework_round, status, failure_reasons
from project.task_reviewer_runs where task_id = '<ID>' and failure_reasons like '%lane-capability-declined:%' order by rework_round` counts
the refusals (`failure_reasons` is a text column holding a JSON array, and `rework_round` is the attempt number), and
the sweep's per-tick `emptyClasses()` map reports the card count under `capability-declined`.

The repair half is the self-healing sweep `reconcile-lane-capability-misbind` (registered after the agent-link mirror sweeps), the **only** mutation owner for this defect class. It writes exactly one of three events per outcome, all under the fixed `runId: "lane-capability-reconcile"`: `task:reconcile-lane-capability-misbind-rebound` (`{ outcome: "rebound", taskId, priorAgentId, nextAgentId, column, candidateCount }`) when the card moved to an auto-eligible lane via the `updateTask({ assignedAgentId })` assignment seam; `task:reconcile-lane-capability-decline-frozen` (`{ outcome: "frozen", taskId, priorAgentId, column, code, candidateCount: 0 }`) once per card when no eligible lane exists — the freeze is the named `lane-capability-mismatch` external block, so a re-runs-stable sweep emits it at most once across passes; and `task:reconcile-lane-capability-misbind-no-action` (`{ outcome: "suppressed", scannedCount, repairedCount, frozenCount, deferredCount, suppressedCount, deferredBy, candidateIds }`) whenever the pass examined cards and changed none. Metadata is ids/counts/fixed enums only — never decline prose, policy text, or errors. Live-session, paused, and user-paused cards are never touched and no lifecycle column move ever happens; branch, worktree, and step progress survive the rebind by construction. Shape is pinned by `packages/engine/src/__tests__/self-healing-lane-capability.test.ts`, `packages/engine/src/__tests__/lane-capability-reconciliation-silent-exit.test.ts`, and `packages/engine/src/__tests__/lane-capability-reconciliation.pg.test.ts`.

Since RUFU-989 the sweep's accounting is a closed set (RUFU-879 proved the pre-RUFU-989 gate could
swallow a candidate whole: the `-no-action` row required `suppressedCandidateCount > 0 &&
repairedCount === 0`, so one success in a pass erased the evidence about every other candidate, and
every exit outside the absolute guards bumped nothing at all). Every scanned card leaves through exactly one
reason of the `LaneCapabilityDeferReason` enum — `row-vanished`, `owner-unbound`, `absolute-suppression`,
`already-frozen`, `live-session`, `review-lane-owned`, `dangling-owner`, `owner-eligible`,
`planning-lane-owned`, `rebind-not-stuck`, `candidate-threw`, `agent-store-unavailable`, or the
defensive remainder `unclassified`, which the exit-matrix test proves stays 0 — and the aggregate
`-no-action` row is written whenever the pass examined cards (`scannedCount > 0`) and repaired and
frozen none. `deferredBy` counts per reason and sums to `scannedCount`; `candidateIds` names concrete
cards up to a cap of 20 (anything beyond the cap stays visible in `deferredBy`, never lost); an empty
batch still names itself through `scannedCount: 0` never emitting, and a non-empty batch that changed
nothing always names at least one card. `suppressedCount` survives as the absolute-suppression family
total (`absolute-suppression` + `live-session` + `already-frozen`) for existing readers.

Two defect classes narrate on the card itself, not only in the aggregate row: `candidate-threw` (a
per-card exception, including its resolver failures) and `rebind-not-stuck` (the post-write check that
the owner move landed). Each writes one deduped History line through the duck-typed `logEntryOnce`
seam — dedupe key `lane-capability-reconcile-deferred:<taskId>:<reason>`, 6 h window (the
RUFU-682/RUFU-382 precedent from `review-dispatch-sweep.ts`), `outcome: "refused"`; a store without
that seam falls back to `logEntry` behind a process-local episode set, and a throwing narration seam
is swallowed because the refusal stands in the audit row. The sweep also gained a planning-lane
exemption (the RUFU-766 review-skip analogue): a card resting in its own workflow's planning lanes
(intake or hold) under a planning-capable owner is exempted under the named `planning-lane-owned`
reason — see `docs/architecture.md` § The planning-lane exemption for the decision record. The
exemption carries no History line and no wedge descriptor of its own: the planning wait is already
narrated by the `plan-admission-stall`, `planning-fence-park`, and abandoned-planning families.

Two row-volume expectations keep the new rows from reading as anomalies: an ordinary idle pass whose
board holds deleted, unowned, paused, frozen, live, review-lane, or planning-owned cards emits exactly
one bounded `-no-action` row per pass (the row is the trace, not an incident), and a pass that changed
at least one card emits no `-no-action` row at all — the `-rebound`/`-decline-frozen` rows are its
record. An ABSENT row means one of two things and never "the sweep silently dropped a card": the
engine was paused (`globalPause`/`enginePaused` — operator state, audited nowhere by design), or the
sweep never ran in this process. A pass that ran with no agentStore emits its own once-per-process row
(`scannedCount: 0`, `deferredBy: { "agent-store-unavailable": 0 }`), so "ran without eligibility
inputs" is distinguishable from "never ran". As before, the dead-letter spill proves nothing about
inaction: an absent row is never evidence the sweep did not run.

### The planning fence that terminalized a card it should have retried (RUFU-288)

`task:reconcile-planning-fence-park` is written once per automatic planning re-queue of a card the durable principal fence refused, and `task:reconcile-planning-fence-park-no-action` once per parked card this pass examined and deliberately left alone. The pair exists because the failure they recover was previously indistinguishable from a planning defect: a `pg_advisory_lock` grant timeout was re-wrapped as `workflow-principal-fence-unavailable:triage`, matched no classifier, spent triage's whole recovery budget on an identical refusal, and left the card terminal (`PLANNING_FAILED_EXHAUSTED: … last error: workflow-principal-fence-unavailable:triage`, planning failure cleared) carrying an authoring verdict for an infrastructure refusal. Since RUFU-288 the same refusal is retried with backoff inside a dispatch, re-probed across dispatches by the `reconcile-planning-fence-park` sweep (startup + maintenance batch 1, before the planning-admission-stall pass), and named to the operator by the `planning-fence-unavailable` wedge descriptor while it waits.

Both rows carry the same metadata — `{ taskId, column, stalenessMs, requeueCount, requirement, outcome }` — through the FN-9175 bounded seam under `agentId: "self-healing"` and a synthetic `runId`, so a slow or hostile audit sink can neither fail the repair nor delay the re-queue. `requirement` is the recovery-relevant axis: `lock-transport` (the per-task planning lifecycle lock timed out or failed — the RUFU-288 incident class), `store-unavailable` (a store/database failure named in the carried cause or in the parenthesized detail the rewrap preserved), `cause-unknown` (the fence refused with no readable availability cause — no cause at all, which includes a card terminalized by a build that persisted no marker and whose surviving sentence named only the fence family, **or** a carried cause that names neither the lock nor the store, e.g. an `AbortError` from a cancelled planner turn. RUFU-486: this axis is what episodes are counted on, so since that change it is derived from what the carried text actually says, never from the mere presence of a cause — an unrelated cause must not claim the database is down). It replaces the free-form refusal sentence rather than duplicating it, so the incident class is countable without storing error text; the sentence itself, the carried cause, branch tips, and any error message are never recorded. `requeueCount` is the surviving half of the automatic budget: it is counted **across** dispatches, so a permanently broken fence cannot loop a card back into planning forever, while triage's own `attempt` stays bounded **within** one dispatch. Both live in `planningFailure.principalFence`, and the marker is an episode record only — no read path or badge derives from it, so a card that has moved on carries it inertly.

`outcome` is the discriminator that makes the no-action row worth querying, and it is a fixed enum: `requeued` (the mutation row's value), `fence-still-unavailable` (the lifecycle-lock **acquisition** refused the re-probe, so the park stays — deduped per card, requirement, and re-queue count, because a sustained outage otherwise records one row per pass while hiding whether any card is still affected. RUFU-486: this value names acquisition refusal and nothing else; a fault thrown inside the repair body after the lock was granted is an ordinary sweep failure that reaches the generic `reconcilePlanningFenceParks: failed for <id>` warn with the original error and writes no row, because laundering unrelated bugs into this outcome corrupted the very ratio this pair exists to produce), `live-session`, `operator-held`, `auto-merge-off`, `workflow-unresolvable`, `lane-vocabulary-unreadable`, `left-planning-lane`, `requeue-budget-exhausted`, and `raced` (the lane move, pause, forced retry, or another writer got there first inside the task advisory lock). A genuine authoring exhaustion is never selected by this sweep at all — it stays in the generic `terminal-failed` lane with its existing auto-recovery — which is what makes the fence row a signal rather than a matcher that fires on every planning failure.

**The operator-visible half of the pair.** While a fence park waits, the card is alertable through its own wedge descriptor, `planning-fence-unavailable`, with a cause sentence that names the requirement and the transport detail (`timed out waiting for another planning pass on this card to finish (planning lifecycle lock acquisition timed out after 5000ms)`) instead of the raw engine sentence. Two decisions in that descriptor are load-bearing. It is a **new** descriptor class, so the generic `terminal-failed` alert ladder — including the automatic-recovery budget that withholds all failure-alert channels while retries are owed (see [`docs/agents.md`](agents.md)) — is untouched and a genuine planning defect still pages exactly as before; and the alert is **not** suppressed while automatic recovery is owed, because unlike a budgeted terminal park there is no re-dispatch coming to prove an attempt — the card waits in its planning lane for a re-probe — so withholding the alert would have made this class less visible than the one it replaced. Suppression is kept only for its genuine owners: a live planning retry, an already-surfaced planning stall, and a terminal planning park. The descriptor is derived from the park shape and not from the marker alone, which is what lets it name a card stranded by a build that persisted no marker at all; a card that has moved on, and prose that merely mentions the fence, yield nothing. The alert also has no retry-ladder twin: the `task:review-stall-*` ladder refuses to terminalize this class, so `in-review-stall-deadlock` can never freeze a card waiting on the fence. Shape is pinned by `packages/engine/src/__tests__/self-healing-planning-fence-park.test.ts`, with the refusal-side classification in `packages/engine/src/__tests__/triage-planning-fence-failure.test.ts` and the operator-facing sentence in `packages/engine/src/notification/__tests__/task-wedge-planning-fence.test.ts`.

### The planner refused its own deterministic output twice (RUFU-485)

`task:deterministic-spec-rejection-parked` is written once when planning stops after the deterministic spec checker refused the SAME verdict twice in a row; `task:reconcile-deterministic-spec-rejection-parks` is written once per automatic re-admission of such a card, and `task:reconcile-deterministic-spec-rejection-parks-no-action` once per parked card the owner sweep examined and deliberately left alone. The three exist because the failure they describe was invisible in three different ways at once. RUFU-482's planner wrote a scanned-section note whose path token ended in an ellipsis, the checker refused it verbatim, the planner regenerated the identical sentence, and the card then spent a bounded retry cadence, a Plan Review replan charge, and one of its three re-seed cycles on copies of the same input before landing `failed` with `recoveryRetryCount: null` and `nextRecoveryAt: null` — a state whose error sentence named a remedy no automated lane could take, whose retry fields named no owner (triage discovery excludes `failed`, the stranded-hold sweep answers `retry-owned` for any failed card, and the recovery-owner read can only report "no owner" from two nulls), and whose wedge copy told the operator to inspect the error. Its author and its reviewer each waited for the other.

The park row carries `{ taskId, rejectionIdentity, rejectionCount, outcome: "parked" }` — ids, a digest, a count, and a fixed outcome. `rejectionIdentity` is the hash of the deterministic verdict alone, never the whole specification: this branch is reached only when the planner rewrote the artifact, so a spec-wide digest in the identity would make every reachable refusal a new episode and the bound unreachable over the exact shape it was written for. Two parks for the same card can therefore be joined on `rejectionIdentity` to answer "did it really refuse the same thing again?", which the diagnostic sentence answers only for one card. The diagnostic, the spec fingerprint, and the refused spec content never enter the audit store — they live on the card's History line and in its `sourceMetadata.deterministicSpecRejection` episode, which is where an operator reads them. The park consumes no re-seed cycle and writes no column: `PLANNING_RESEED_CYCLE_EXHAUSTED:` remains the disposition for a failure that DRIFTS from refusal to refusal, and folding the two together is how a deterministic refusal gets read as an unbounded-retry planning defect.

The owner sweep's premise is content, not elapsed time: a deterministic checker is a function of the specification, so unchanged bytes guarantee the same verdict and a re-admission would spend a planner session to learn nothing. It re-reads the authoritative `PROMPT.md` and fingerprints it with the same normalization the refusal recorded, re-admits (`status: "needs-replan"`, `error: null`, borrowed retry counters cleared, no column move) exactly ONCE per distinct content by stamping the repaired bytes into the episode, and refuses everything else through a fixed enum: `spec-unchanged`, `already-repaired` (this content already spent its one re-admission), `spec-unreadable` (a premise that cannot be read never parks the card deeper — the sweep's only write is a repair), `live-session`, `operator-held`, `auto-merge-off`, `lane-vocabulary-unreadable`, `left-planning-lane`, and `raced`. No-action rows are deduped per card and outcome, and a successful repair drops the card's withheld memos so a later park can report a fresh refusal. The pair deliberately stays out of the curated delivery-pipeline tables — the same precedent as `task:planning-reseed-cycle` and `task:planning-admission-stalled` — and is found by mutation type. While a park waits it is alertable through its own wedge descriptor, `deterministic-spec-validation-exhausted`, which is a new class rather than the generic `terminal-failed` one precisely because that generic key is what makes automatic recovery claim a card it can only re-refuse, and the withholding rule then suppresses the only message that named the fix. Shape is pinned by `packages/engine/src/__tests__/deterministic-spec-park-ownership.test.ts` and `packages/engine/src/notification/__tests__/task-wedge-deterministic-spec.test.ts`, with the authoring side in `packages/engine/src/__tests__/triage-deterministic-spec-identity.test.ts`.

### The planning seam that certified a seed as a specification (RUFU-651)

`task:required-artifact-missing` is written by two producers when a planning run could not prove the
specification. The graph failure handler writes it when the failed node is a planning-seam node and
the run carried the typed `required-artifact-missing` value: the card parks visibly `failed` with a
diagnostic naming the artifact and the remedy, one bounded row carries the ids/keys, and no column
move happens — a failed card has no automatic claimant, so the re-dispatch loop stops there instead
of draining into a log-only sentence. Its metadata is `{ taskId, artifactKeys, nodeId, source:
"planning-seam", action: "parked-failed" }`. Triage's stuck-detector exhaustion writes the same event
with `source: "stuck-detector-exhaustion"` when the six-attempt budget dies, carrying `owner:
"planning"`, `attempt`/`maxAttempts`, and `artifactState` (`seed` / `missing-or-empty`); a
draft-present or unreadable artifact emits no record, because absence of evidence is never proof of
absence, and the card's History line names the artifact state in plain sentences. Both producers use
the FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot alter the park.
Metadata is ids/keys/fixed enums only — spec text, prompt prose, and error strings never enter the
row. The event is deliberately outside the curated delivery-pipeline catalogue and documents as prose
here; the read-outage class `required-artifact-read-failed` stays a distinct value owned by a
different arm. The seam's proof contract — a read failure yields the read-failed value,
absent/whitespace/seed yields the typed missing value, real content yields success with
`artifactKeys: ["PROMPT.md"]`, and the Fast lane keeps its exact exemption — is pinned by
`packages/engine/src/__tests__/workflow-planning-service.test.ts`,
`workflow-planning-artifact-disposition.test.ts`, and `workflow-planning-seed-parity.test.ts`.

### The duplicate-section repair that gave a planning refusal an owner (RUFU-752)

`task:planning-spec-shape-repaired` is written once per spec-shape repair attempt, at either of the two seams that share one core helper (`collapseDuplicateSpecSections`): the `finalization` seam (Site A, inside `finalizeApprovedTaskBody`, before the DB mirror and the evidence capture) and the `lock-catch` seam (Site B, the `isUnavailablePlanLockError` catch). The row exists because a planning-lane duplicate-section refusal (`PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE: section-duplicate` / `mission-duplicate`) had **no recovery owner**: RUFU-489 sat five days `failed`, bound to an agent, its durable PROMPT.md carrying 11 duplicated `## ` headings, its History promising "retrying once" while it was being parked, and its revision seam reporting "nothing to change" — a refusal that was only a layout problem and that nothing repaired. This card repairs the layout before it refuses (and demotes a copied heading at the transfer so the duplicate is never produced), and this row makes each repair attempt queryable so a card that keeps needing repair is not an ordinary `failed` row.

The row carries exactly `{ taskId, site, outcome, mergedSectionCount, mergedSectionNames, regionRebound, episodeCount }`. `site` is the fixed enum `finalization` | `lock-catch`; `outcome` is the fixed enum `repaired` | `no-op` | `refused` | `write-failed` (a `no-op` over a file with no duplicate, and a `refused` re-bind over an empty ladder body, both fall through to today's paths unchanged); `mergedSectionNames` are the spec-lock's own fixed section keys, capped, and `regionRebound` records whether the operator region was re-attached as part of the repair. No spec text, no paths, and no error strings ever enter the row — the operator's prose and the repaired document stay on the card, and the merge is content-preserving by construction (a repeated exact alias is folded into its first occurrence with every body line kept in document order; a duplicated empty `## Mission` is refused, never written). The fold only considers headings OUTSIDE a resolved operator region: a marked, resolvable Original Description region is operator-protected bytes — both proofs resolve the region by its MARKERS alone, so a heading inside it is invisible structure to every consumer and was never re-checked — and its heading is never a merge participant. Measured red-before-green on this card: the merge used to collapse the region's heading into the authored copies and move planner bullets INTO the recorded region while both re-proofs still passed; the resolved range's lines are now protected, and an UNRESOLVED region (start marker without an acceptable end) stays unprotected because its bytes are not provably the recorded region.

The repair is bounded by its **own** episode, `sourceMetadata.specShapeRepairEpisode`, not by the shared `recoveryRetryCount`: a granted repair leaves the shared three-strike budget untouched, because a repair must not eat the retries a real transient failure needed. The episode is keyed on a spec fingerprint (the RUFU-485 discipline — never on `task.status`, which the repair/park writes), so a genuinely different spec — the operator fixed the duplicate at its source — earns a fresh episode with a full budget; three granted repairs over ONE fingerprint is the cap, and it earns a terminal that names the operator's remedy (`SPEC_SHAPE_REPAIR_EXHAUSTED:`) instead of parking ownerless. This event deliberately stays OUT of the curated delivery-pipeline tables — the same precedent as `task:deterministic-spec-rejection-parked` and `task:planning-reseed-cycle` — a repair-loop diagnostic, not a delivery stage — and is found by mutation type. Emission is the FN-9175 bounded seam with a synthetic run id, so an absent, throwing, rejecting, hanging, or late-settling sink can never alter the repair, the park, or the emitted outcome. Shape is pinned by `packages/engine/src/__tests__/spec-shape-repair-episode.test.ts` (the episode leaf and the hostile-sink absorption) and the lane half by `packages/engine/src/__tests__/triage-spec-shape-repair-loop.test.ts`.

### The planner could not emit its own oversized specification (RUFU-1067)

`task:prompt-write-output-budget-parked` is written once when the planning lane stops after the attempt ceiling that ended with the specification writer never reached; `task:reconcile-prompt-write-output-budget-parks` is written once per automatic re-admission of such a card, and `task:reconcile-prompt-write-output-budget-parks-no-action` once per parked card the owner sweep examined and deliberately left alone. The three exist because the failure they describe had no owner: on RUFU-1044 the runtime refused `fn_task_prompt_write` 226 times in 13.5 hours against a 59,973 B PROMPT.md that had already been approved, because the body cannot fit in one assistant message — and since the writer never ran, no refusal reason was recorded, no budget was charged, and no lane owned the recovery. The only trace anywhere was a `tool_error` row in the card's agent log.

The park row is emitted by `emitPromptWriteOutputBudgetParkAudit` in `packages/engine/src/healing/prompt-write-output-budget.ts`, from the planning lane in `packages/engine/src/triage.ts` when the episode reaches the ceiling. It carries `{ taskId, specFingerprint, truncationCount, attemptLimit, outcome: "parked" }` — ids, a digest of the durable spec the attempts failed over, counts, and a fixed outcome — through the FN-9175 bounded seam under the triage run context (falling back to `agentId: "triage"` and a synthetic run id), with `domain: "database"` and `target` set to the card id. The owner pair is emitted by the `reconcile-prompt-write-output-budget-parks` sweep (`reconcilePromptWriteOutputBudgetParks`) in `packages/engine/src/self-healing.ts`, registered in both startup recovery and maintenance batch 2, and carries `{ taskId, column, truncationCount, attemptLimit, withheldAgeMs, outcome }` under `agentId: "self-healing"` and a synthetic run id — the key set measured at the sweep's audit closure, which includes `attemptLimit`. In every row the runtime's refusal sentence, the specification bytes, and the History copy never enter the audit store: the sentence stays on the card's agent log, the spec on disk, the fingerprint on the card's episode.

`outcome` is the closed vocabulary of the sweep's own header: `re-admitted` on the mutation row, and `live-session`, `operator-held`, `auto-merge-off`, `workflow-unresolvable`, `lane-vocabulary-unreadable`, `left-planning-lane`, `spec-unreadable`, `spec-unchanged`, `already-repaired`, and `raced` on the no-action row. No-action rows are deduped per card and outcome, and a successful repair drops that card's withheld memos so a later park can report a fresh refusal.

**What the detector actually observes, and what the park writes.** The writer never ran, so the writer cannot testify: the detector matches a `tool_error` agent-log row naming `fn_task_prompt_write` whose detail carries one of the closed truncation needles in `PROMPT_WRITE_OUTPUT_BUDGET_NEEDLES` — a closed list verified against the installed runtime, never a fuzzy matcher, because a false hit parks a card whose specification is fine. The ceiling is `PROMPT_WRITE_OUTPUT_BUDGET_LIMIT = 3` attempts over unchanged bytes, code-owned and deliberately not a setting: each attempt is a whole planner session over the full spec context, so the honest bound is a handful, and the fix is the staged channel, not a knob. When the count reaches the ceiling the card is parked with `status: "failed"`, an error beginning `PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED:`, a cleared `nextRecoveryAt` (the stale scheduled wake would otherwise read as a live recovery owner and withhold the wedge alert), and a key-level `promptWriteOutputBudgetStall` episode — no column write, no pause, and the borrowed `recoveryRetryCount` deliberately left exactly as it is, because four other owners write that field. The History line is deduped with a per-fingerprint key over a seven-day window, and a re-dispatch of a card already parked over the same bytes is a total no-op — no second sentinel, History line, or audit row — so one park is one row at any poll cadence.

**The owner pass re-admits on content, not on a clock.** The next attempt over an unchanged PROMPT.md is the same fact the park just stopped, so the sweep re-reads the authoritative file, fingerprints it with the same normalization the writer and the planning lane use, and re-admits (`status: "needs-replan"`, `error: null`, `nextRecoveryAt: null`) at most once per distinct content by stamping `staleSpecFingerprint` with the bytes that earned the repair — the stamp that stops a re-park oscillation, while `truncationCount` deliberately survives the repair so the next identical attempt parks immediately. A 60-second grace window keeps triage's trailing work and an operator Retry from being swept out from under.

**The operator-visible half.** While a park waits, the card is alertable through its own wedge descriptor, `prompt-write-output-budget-exhausted`, whose action text names the staged publish path — `fn_task_prompt_write` with stage "start", then "append", then "commit" — or an edit of the on-disk PROMPT.md, and notes that self-healing re-queues planning automatically once the spec changes. A dedicated descriptor rather than the generic `terminal-failed` one, because that generic key is what makes automatic recovery claim a card it can only re-refuse, withholding the only alert that names the fix. The second door is an operator Retry, which nulls the episode key (`PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY` in `packages/core/src/tasks/manual-retry-reset.ts`) so the budget really restarts.

This park claims exactly one fact — the author's output budget refused the write — and is not `DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED:` (the checker refused a spec), `PLANNING_RESEED_CYCLE_EXHAUSTED:` (a drifting planning failure), or `PLANNING_FENCE_UNAVAILABLE:` (infrastructure); no other lane's counter is read or written here. The trio sits deliberately outside the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts` locks table-for-table — a loop-stop diagnostic, not a delivery stage, the same precedent as `task:deterministic-spec-rejection-parked` — so it is documented as prose here and found by mutation type. Shape is pinned by `packages/engine/src/__tests__/prompt-write-output-budget.test.ts`, `packages/engine/src/__tests__/triage-prompt-write-output-budget-park.test.ts`, and `packages/engine/src/__tests__/prompt-write-output-budget-park-ownership.test.ts`.

### Worktree registrations nested inside a scratch tree (RUFU-290)

A `git worktree add` whose target sits **inside** another registered worktree is invisible to every directory walk, because the child is not an entry of any sweep root — it is an entry of the parent's tree. The two reapers that can see it therefore read the registration inventory (`git worktree list --porcelain`) instead of the filesystem: the registration-driven half of `cleanupStaleTempMergeWorktrees` reaps nested scratch children deepest-first while the parent clean-room is still alive, and the landing lane's nested leg reaps what sits below the exact path a landing just force-removed. Four rows describe that surface, all outside the curated delivery-pipeline catalogue, all through the FN-9175 bounded best-effort seam so a slow or hostile sink can neither change what was reaped nor delay a landing.

**The session veto is exact-path, never ancestral (RUFU-544).** Both reapers ask `activeSessionRegistry.isPathActive` about the single path each is acting on — the child's own registered path in the nested pass, the scratch entry's or the landed worktree's own path in the enumeration and landing halves — because that predicate is an exact-path map lookup with no ancestor walk. So a live session protects exactly the path it registered: a session on a **parent** scratch never vetoes reaping an aged nested child (that is required — the motivating RUFU-267 leak was a probe tree aging inside a scratch directory a live merge session kept holding for hours), and a session on a **child** never vetoes the enumeration half's recursive `git worktree remove --force` of an aged, sessionless parent. The second direction is an accepted residual exposure, measured against real git in `packages/engine/src/__tests__/self-healing-tempdir-sweep-nested-registration.real-git.test.ts`: the nested pass defers the held child and writes its `active-session` row, and the *same* pass then deletes that child's directory through its parent's teardown, with the following `git worktree prune` clearing the child's record. An `active-session` deferral is therefore a statement about which registrations one pass was authorized to deregister — not a guarantee that the directory survives the sweep. A caller that must keep a held child's tree alive has to hold its parent path too.

`worktree:tempdir-sweep` is the per-path row and gained three `reason` values with this pass: `nested-registration` (a registration below a scratch authority was deregistered), `outside-containment` (a scratch-shaped registration — its own entry name or an ancestor segment is `.ai-merge` — sits outside every Fusion authority, so it is **reported and never touched**; the inventory is repo-global and this sweep's authority ends at Fusion's scratch roots, which is what keeps 80-odd unrelated worktrees on a shared common dir out of reach), and `registration-residue-pruned` (the child's directory was already gone and `git worktree prune` cleared the record). Paths stay on these rows only. The nested pass reports its own deferrals through the same per-path row, so `reason` also carries `young` and `resume-reserved` here, alongside the `active-session` value the enumeration half already wrote for a parent entry. Note that this per-path row exists even for a sub-age child: it is the **aggregate** deferral row below that stays silent about age, not the per-path one.

`worktree:merge-temp-nested-removed` and `worktree:merge-temp-nested-deferred` are the aggregate counters, one pair per owning scratch entry so the row names the authority that admitted it: `{ authority: "clean-room-root" | "tmpdir" | "task-worktree", foundCount, removedCount, failedCount }` and `{ authority, deferredCount, deferredReason: "active-session" | "resume-reserved" }`. `worktree:merge-temp-nested-removed` has **no `outcome` field** and never has (RUFU-544): a deferral is its own `worktree:merge-temp-nested-deferred` row, so a query must not look for an outcome value here — the removal row is written only when `removedCount > 0 || failedCount > 0`. `resume-reserved` comes from the scratch-sweep lane alone, because `sweepNestedTempRegistrations` is the only caller that supplies a resume-reservation predicate; the landing lane never passes one, so a `task-worktree`-attributed deferred row is always `active-session`. A deferral is announced because it is a deliberate decision to leave a registration in place under a live session or a resume reservation; entries under the age floor get no aggregate row, since one row per pass per fresh clean-room would be noise and the enumeration half is silent for the same class.

`worktree:post-landing-nested-registration` is the only row that can show a **landed** card still leaking registrations, which is the failure mode a forced parent removal creates: deleting the parent tree recursively removes the child's directory without deregistering it. Metadata is `{ foundCount, removedCount, residuePrunedCount, residueRemainingCount, failedCount, deferredCount, deferredReason?, outcome: "cleared" | "partial" | "deferred" }`, where `residuePrunedCount` counts records whose directory vanished with the parent and prune then cleared, and `residueRemainingCount` is what the re-read still finds. Outcome precedence is failure → deferral → residue: a deferred child is also still registered, so testing residue first would make `deferred` unreachable and would label a deliberate safety decision as a partial cleanup. Nested cleanup never changes the merge outcome — a non-`cleared` row means an actionable leak, not a failed landing. Workspace lanes report per-member tallies combined into one row **before** task-directory retirement branches, because one preserved sibling repository stops retirement while a sibling that *was* removed can still have leaked. Paths, branch names, verdicts, and error text never enter metadata.

What these rows are **not** is a capacity signal: reaping a phantom registration frees no `maxWorktrees` unit, because worktree capacity derives from persisted task rows and the in-memory holder registry, neither of which consults the registration inventory (see [`docs/architecture.md`](architecture.md) → "Worktree and naming helpers"). Shape is pinned by `packages/engine/src/__tests__/worktree-nested-registrations.test.ts`, the sweep halves in `packages/engine/src/__tests__/self-healing-tempdir-sweep.test.ts` and its `.real-git.test.ts` sibling, and the landing leg in `packages/engine/src/__tests__/post-landing-worktree-cleanup.test.ts`.

### The verification leg a reclaim pass deleted out from under (RUFU-1048)

A verification command spawns a process tree inside a task checkout and lives for the duration of the command. Before RUFU-1048 nothing recorded that fact durably, so any reclaim or prune pass could `rm -rf` a checkout under a running verifier, and a second verification dispatch for the same card could start a parallel leg in the same tree. The fix has three rows and one extended enum, all outside the curated delivery-pipeline catalogue, all through the FN-9175 bounded best-effort seam so a slow or hostile sink can neither change what was refused nor delay the refusal.

`verification:leg-refused` is the dispatch-side row, written once per refused leg claim. Metadata is `{ taskId, lane, refusalCode, priorLegAgeMs, hadChildPid }` — ids, a fixed enum (`verification-leg-already-live` or `verification-leg-record-unreadable`), and booleans only. The row's runId is a per-episode synthetic id (`generateSyntheticRunId`), so refusal rows correlate with a concrete dispatch episode instead of collapsing into one constant. Command text, cwd, the holder leg id, and error prose never enter the row; the human-readable notice rides the tool/deterministic-lane result, not the audit store. The seam absorbs absent, throwing, rejecting, and late- or never-settling sinks: the refusal, the in-process claim bookkeeping, and the lane result are identical under every hostile sink (pinned by `packages/engine/src/__tests__/reliability-interactions/verification-prune-cross-process.test.ts`).

`worktree:removal-refused-verification-leg` is the removal-gate row: `removeWorktree` reads the durable leg record beside the existing active-session gate and refuses before touching the filesystem. Metadata is `{ taskId, reason, legId?, hadChildPid, recordUnreadable }` with `target` as the worktree path. Paths, branch names, the child pid value, and error text never enter the row (`hadChildPid` is the only pid fact it carries). An unreadable record fails closed: a record that cannot be parsed cannot prove its own death, so the refusal carries `recordUnreadable: true` and an operator clears the container file.

`worktree:removal-forced-over-verification-leg` is the operator-authorized escape: an explicit `force: true` from a caller whose reason is not in `DEFENSIVE_REMOVAL_REASONS` terminates the recorded child process tree first and then proceeds. Metadata is `{ taskId, reason, legId?, hadChildPid, termination }`, where `termination` is the fixed signal-outcome enum (or `no-pid` / `recordUnreadable: true` for the recordless forced shape). Defensive and automatic reclaim reasons can never force past the gate; a parsed record is released when removal legitimately proceeds, so a stale record never preserves a path that no longer exists. The release is TOKEN-GATED: the gate removes only the record it read at gate entry, so a successor leg that replaced the record during the forced-over termination window keeps its live record and the fence stays on (pinned by the successor-survival cases in `worktree-backend.test.ts`). An unreadable record has no ownership token and is left for operator cleanup rather than unlinked unconditionally.

`branch:stale-active-reclaim-deferred` gained one `reason` value with this pass: `verification-leg`. The fourth liveness class lives inside `preReleaseWorktreeLiveness` itself, so the scan and the immediate-before-deletion re-check share it and both idle sweeps narrate the skip on the card through the durable once-seam (one deduped History line per card+window, the RUFU-351 house pattern). A record left behind by a killed engine — dead pid, foreign hostname, or past the three-hour age bound — is never live and reclaims on the next pass, so the fence defers only while a leg can actually still be running.

Shape is pinned by `packages/core/src/__tests__/verification-leg-record.test.ts`, `packages/engine/src/verification/__tests__/verification-leg-single-flight.test.ts`, `packages/engine/src/__tests__/worktree-backend.test.ts`, and the two real-git interaction suites `worktree-prune-defers-to-live-verification-leg.real-git.test.ts` and `verification-prune-cross-process.test.ts`.

### The branch-conflict park a card carried into `done` (RUFU-439)

`task:reconcile-terminal-branch-conflict-park` is written once per terminal-lane card whose
`branch-conflict-unrecoverable` park this pass re-proved dead. The event exists because the relief was
structurally unreachable rather than merely slow: `reclaimSelfOwnedBranchConflicts` — the only sweep that
owns this park — builds its candidates from the `hold`, `countsTowardWip`, and review lanes and never
reads a `complete`-role column, so a card that reached the terminal lane while wearing the badge had no
automated claimant at all. Six cards sat in `done` for ~23.4 days on an error naming a worktree that
existing nowhere in git; the upstream attribution defect that created false parks was separately fixed
(`cae9a8c398`), and a fix to a decision clears nothing that the decision already parked.

The clear is **in place and only in place**. The sweep writes `{ status, error, paused, pausedReason }`
plus pause accounting and never writes `column`, so lifecycle containment holds: `done` stays terminal and
the deliverable is the badge's disposition, not a relocation back into execution. What makes the write
safe is that it is earned per card, at execution time, from evidence a sweep may not assume: the branch
ref must probe `absent` through the tri-state `show-ref`-based probe, AND a full
`git worktree list --porcelain` read must find no registration for it. A probe that FAILS is `unknown`,
never absence — every pre-existing worktree-list helper in the engine swallows its error and returns an
empty inventory, so none of them can serve as absence proof, and this sweep reads the inventory itself for
exactly that reason. A card whose premise is still live, a card parked by an operator
(`userPaused`), a card wearing any other `pausedReason`, and a card in a non-terminal lane are all left
byte-identical and emit no row.

Metadata is `{ taskId, column, priorStatus, outcome }` with the single fixed outcome
`stale-park-cleared`, emitted through the FN-9175 bounded seam so a slow or hostile sink can neither
change the clear nor delay the pass. The branch name, the park's error sentence, and the worktree path are
deliberately absent, and `stale-park-cleared` is worded to claim only that the badge's premise died: it is
never a delivery verdict. That distinction is measured, not theoretical — of the six cards, zero had any
commit whose `Fusion-Task-Id` trailer named them (the only commits mentioning two of the ids carried other
ids' trailers), so no closure on these cards could have rested on a delivery claim even though a grep for
the id strings would have looked productive.

### The workflow drift park whose own sentence promised a clear that never landed (RUFU-1252)

`task:reconcile-workflow-drift-park` is written once per accepted clear by `reconcileWorkflowDriftParks()`;
its companion `task:reconcile-workflow-drift-park-no-action` records one card this pass examined and left
parked, deduped per `(card, refusal code)`. Both sit outside the curated delivery-pipeline catalogue and
are documented here in prose, the way the neighbouring diagnostic families are.

The class the sweep discharges is the shape AGENTS.md forbids — a refusal whose named recovery owner reads
a different fact than the producer writes. The badge's sentence ends `... Stale IR pin cleared; the node no
longer exists in the current workflow.` while the arm that writes it nulled nothing. `detectDrift()` did
clear the pin mid-run, and `validateNodeEntry()`'s `pinNodeEntry()` wrote it back on the next columned node
in the SAME dispatch, so the clear was real and un-done inside one run. Both recovery consumers key on
`workflowIrPin`, never on the prose, so the sentence advertised the one remedy the field contradicted.
RUFU-1093 measured the result — `in-review`, `status: 'failed'`, an APPROVED `code-review` row, and a pin
naming a `merge` node its workflow no longer had — and the population was 777 live cards carrying
`merge`/`code-review` pins. `detectDrift()` re-fires on every entry, so Retry without a pin clear
re-produces the badge.

Neither pre-existing consumer could be widened into the owner. The unrun-gate arm additionally demands the
blocker equal `PRE_MERGE_STEPS_NOT_RUN_BLOCKER`, while this card's blocker is the drift sentence with both
gates approved; and the generic hold-column fallthrough in `fn task retry` discharges nothing, because
`manual-retry-reset.ts` carries no `workflowIrPin` key at all.

Refusals are a closed nine-code vocabulary — `paused`, `operator-closed`, `auto-merge-off`,
`terminal-lane`, `live-session`, `workflow-unresolvable`, `premise-not-held`, `clear-budget-exhausted`,
`race-lost` — and each is byte-identical for a given card, so one query answers "why is this card still
parked". `race-lost` is the one code with no dedupe key, because that premise cannot survive a repeated
check. `workflow-unresolvable` is the fail-closed arm and the one not to "simplify": the premise is resolved
by `resolveWorkflowDriftGraph`, which mirrors the graph runner's own selection -> definition ->
`parseWorkflowIr` chain instead of `resolveWorkflowIrForTask`, precisely because the latter degrades to the
project default graph when a workflow cannot be read. The default graph has no custom workflow's `merge`
node, so a degraded read would call a live pin stale and null live resume state.

Metadata is a closed set, and deliberately a DIFFERENT closed set per event name, so a reader can tell the
two apart from the row alone: the clear carries
`{ taskId, column, pinClass, outcome, clearCount }` with `outcome` one of `stale-pin-and-badge-cleared` or
`badge-cleared-pin-kept` (a pin the fresh graph still resolves is resume state, not drift: only the badge
clears), while the refusal carries `{ taskId, column, code }` and NO `outcome` key at all. A refusal needs no
outcome field — its event name is the refusal, and an `outcome: "withheld"` alongside a `code` would state
the same fact twice and invite a reader to expect a complementary `"applied"` value that does not exist.
`clearCount` is the register's value INCLUDING this clear, which is what makes "how many of the three has
this card used?" answerable from the row. Emission is the FN-9175 bounded seam, so an absent, throwing,
rejecting, hanging, or late-settling sink cannot alter, delay, or abort a clear — behaviorally covered for
all five modes rather than inspected. The pin hash, the node id, the IR hash, the refusal sentence, and any
error text are deliberately absent: the sentence is already on the card, and a decision read from prose is
the defect being removed.

What makes the clear safe is that it is re-proved per card against the live row and written through
`updateTaskAtomic` fenced on the signature that admitted it, so a card re-parked, re-pinned, paused,
operator-closed, or switched to human merge in the interval between the two phases keeps its bytes. The
canonical liveness triple (`activeSessionRegistry` path, `executingTaskLock`, `isTaskActive`) is the same
one FN-8492 uses.

The per-card clear register — `MAX_WORKFLOW_DRIFT_PARK_CLEARS` inside `WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS`,
held at key level in `sourceMetadata` — is deliberately invisible to run-audit and deliberately NOT reset by
operator Retry. The register bounds automatic clears; Retry clears the badge, which is the unit being
bounded, so resetting per keystroke would make the bound one clear per press and restore the re-drift spin
it exists to stop. That the register is not an audit fact is not an oversight: it is the same rule that
keeps the refusal sentence off the rows, and the operator reads the episode from the card's History line,
which the sweep also writes.

### Declined review remediation narration (RUFU-351)

`task:review-remediation-declined` records the refusal to schedule a fix round for a failed pre-merge review gate. Before it existed the refusal was an `executorLog` line and nothing else, so a card could sit in review for days — holding its branch, worktree, and file-scope lease — while its History tab still read the reviewer's old `REVISE` sentence as though a round were coming. Metadata is the closed set `taskId`, `column`, `code`, `gate`, `scannedCount`; `code` is one of `operator-task-hold`, `checkout-unavailable`, `revision-budget-zero-or-invalid`, `revision-budget-exhausted`, `producer-refused`, `skipped-without-narration`, `recovery-threw`. `target` and `taskId` are the declined card, `agentId` is the synthetic `self-healing`, and `runId` is synthetic (`review-remediation-declined:<taskId>`) because no agent run refused anything — the sweep did. The decline sentence, reviewer findings, gate prose, and error text never enter the row; the sentence lives on the card's History line, which is the surface an operator actually reads. Emission is the FN-9175 bounded seam, and the card-log write is attempted first and fails soft: an unwritable History must not cost the operator the audit row, and must not abort the pass for the remaining candidates.

Two rules bound the noise, both mirroring RUFU-273's report-only discipline:

- **Honest absence.** A round that *scheduled* work writes no sentence and no row, and a card the sweep never declined writes neither. Absence is the signal that remediation is running, so it is never filled with a placeholder; symmetrically, `skipped-without-narration` and `recovery-threw` exist precisely so that "we do not know why" is fail-visible instead of silent. That code keeps its meaning only because the recovery helper marks the same witness at **every hand-off to an owner that narrates**: the empty-review terminal close (`No reviewable content — terminal park recorded for <step>`) and the convergence ladder's human-escalation rungs (`Review convergence exhausted — awaiting operator action`, `Review convergence stopped — no pending remediation work`) each write their own durable card sentence and still return `skipped`, so an already-explained card must not also read as an unexplained decline. The ladder's silent `"declined"` hand-off is the one that leaves the witness alone, because there the silence is real.
- **One narrator per condition.** A decline already narrated by its owning surface stays engine-log-only: `lane-mismatch`, `auto-merge-ineligible`, `paused`, `terminal-status`, `executing` and `no-failed-step` are operator-visible by construction, while `no-verdict-owned`, `convergence-ladder-owned` and `blocker-family-mismatch` belong to the verdict-less re-seed pre-pass, the convergence ladder's stage-3 escalation, and the merge-PR blocker surface. This is why the graph-terminal leg keeps its own long-standing sentence (`… — remediation was not scheduled`) and gained no new one: a second explanation on one card for one condition is the defect, not the fix. That no is pinned as a **no-regression guard** in `packages/engine/src/__tests__/self-healing-review-remediation-declined.test.ts` — it is not symptom proof and must not be read as such. Forensics on the motivating card measured that the graph leg had already narrated it durably while the operator was reading a different surface.

The deduplication mechanism is a single narration witness per candidate, declared once before the delegated recovery is called: a recovery that narrates its own decline sets the witness and the sweep's fallback stays silent. Re-declaring the witness inside the `try` shadows it and makes the `recovery-threw` guard structurally inert, which the sweep's FNXC note names explicitly. The witness is a record that **the card is explained**, not a log of one function's own writes, so the helper sets it in its narrated-decline seam *and* at each delegated hand-off whose owner narrated (see Honest absence above); the earlier narrower marking made the sweep overwrite an empty-review terminal park or a convergence escalation with a false "card left in review" line plus a false `skipped-without-narration` row. Production always wires the typed recovery, and that lane is what the witness guards; a runtime wired to the legacy boolean callback has no witness channel, so a decline it hides still surfaces as `skipped-without-narration` — fail-visible by design.

Shape is pinned by `packages/engine/src/__tests__/self-healing-review-remediation-declined.test.ts` (narrated classes, silence classes, witness dedup, one audit row per decline, hostile card log) and by the refusal-text leaf rows in the same file that pin the exact operator sentence.

### Undiagnosed review-remediation diagnostic delivery (RUFU-902)

`task:review-remediation-decline-undiagnosed` records a FAILED DELIVERY of a review-remediation diagnostic sentence, not a decline. The class has two operator-visible writes: the producer's silent-decline witness (`requestPreMergeOptionalStepFix`) and the graph-failure park sentence (`handleGraphFailure`). Before this lane the witness write ended in `.catch(() => undefined)` — a failed store write erased the only explanation of a silent decline with no trace — and the park write was unguarded. Both now go through one bounded delivery ladder (`review-remediation-diagnostic-delivery.ts`): one `logEntry` attempt, one immediate retry, then this row plus an `executorLog.error`. There is deliberately no mailbox notice and no task-comment fallback: a comment is delivered to an agent as an instruction and would wake it with an engine diagnostic.

Metadata is the closed set `{ taskId; optional workflowStepId; optional cause from the closed ReviewLaneRemediationDeclineCause union; outcome }`, where `outcome` is `recovered-retry` (the first attempt failed, the retry delivered) or `undiagnosed` (both attempts failed and the History line is lost). A first-attempt success emits nothing, so absence means the explanation reached the card. The sentence, the remedy prose, and the sink error text never enter the row; the error detail lives in `executorLog`. Emission is the FN-9175 bounded seam, so an absent, throwing, rejecting, hanging, or late-settling sink is absorbed without altering the park or the decline decision — and per the RUFU-453 sink rule an accepted emit is not yet a durable row. Even a total delivery failure no longer leaves the class silent ON THE CARD by construction: the park sentence carries the cause through the `status: "failed"` badge write (`updateTask`), an independent surface from the History write; what the row records is the loss of the History line, never the loss of the whole explanation.

This event is deliberately OUTSIDE the curated delivery-pipeline catalogue (precedent: `runtime:heap-ceiling`): it is documented here as prose, `run-audit-catalogue.ts` stays untouched, and `run-audit-catalogue.test.ts` locks documented-vs-catalogued in both directions, so it must never gain a table row. It stays distinct from the catalogued `task:review-remediation-declined` above, which records a narrated decline on a delivered round. Shape is pinned by `packages/engine/src/__tests__/review-remediation-cause-attribution.test.ts` (hostile-sink family: absent, throwing, rejecting, hanging; the rejecting case produces the row; the hanging case is absorbed without a real-timer wait).

### Aged verification requests and the finalize refusal escalation bound (RUFU-1442)

`task:detached-verification-run` and `task:detached-verification-rejected` are emitted by the detached verification runner (`packages/engine/src/execution/detached-verification-runner.ts`), driven by the `reconcile-stale-verification-requests` self-healing sweep (startup recovery + maintenance batch 1) under the synthetic `self-healing` agent and run id. Before this lane existed, a chat-queued verification request sat `requested` indefinitely whenever the executor single-session claim path never reached it (measured on STAS-552: 10+ hours across engine restarts), because `claimTaskVerificationRequest` had exactly one production consumer and no sweep read the `requested` rows. The runner claims aged `requested` rows (age floor 10 minutes, measured from `COALESCE(started_at, requested_at)` so a stale `running` row ages from its claim time) through the same CAS the executor uses, and either runs the verification command on a checkout that the fork-free lane-leg probe classifies as `own-checkout` or settles the request `rejected` with a fixed outcome vocabulary (`no-checkout`, `task-missing`, `checkout-unusable:<state>`); the rejection also writes one window-deduped History line through `logEntryOnce`, because a rejection a card cannot read is the silence this lane exists to replace. Stale `running` rows (floor 45 minutes) are reclaimed `failed` with `stale-runner-reclaimed` - claim-first, because the finish CAS only settles rows the runner itself holds. Metadata is ids/outcomes-only (`taskId`, fixed `outcome`, optional `command`, fixed reason enums); command output, prose, and paths never enter the row. Emission is the FN-9175 bounded engine seam: an absent, throwing, rejecting, or hanging sink cannot alter the claim, the run, or the settlement. Both event names are literal members of the engine `DatabaseMutationType` union and are deliberately outside the curated delivery-pipeline catalogue, documented here as prose; the pass-level `sweep:pass-failure`/`sweep:candidate-failure` family covers the sweep itself under its registered name `reconcile-stale-verification-requests`.

The same card bounds the OTHER half of the STAS-552 trace without adding an event: a non-terminal post-merge-gate reseed refusal (`task-state-changed` is a `PostMergeGateReseedReason` but is NOT in `TERMINAL_POST_MERGE_RESEED_REFUSALS`, and refusals charge no dispatch budget) could repeat its transient-defer shape forever with no operator artifact. The transient-defer arm of `finalizeProvenAutoMergeTask` now reads the durable episode's own `refusalCount` (the same 15-minute-refresh-floor record the deferral already stamps) and, at `POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT` (6, roughly 1.5 h) records of one unchanged refusal signature, routes to the SAME bounded operator handoff the terminal arm uses - one mailbox row per cooldown window via `notifyUnreachablePostMergeGate` - plus one loud History line naming the escalation count through `logEntryOnce`. Below the count the transient-defer result, its sentence, and its blocked return shape stay byte-identical; a changed refusal signature restarts the episode at one record, so an old episode's count can never escalate a fresh refusal family. The core episode module (`post-merge-evidence-refusal-episode.ts`) and `post-merge-gate-reseed.ts` were consumed read-only: the bound is a consumer of the durable record, never a change to its schema or its writers. The escalation adds no new audit event; its artifacts are the mailbox row and the History line, both bounded. Shape is pinned by `packages/engine/src/__tests__/finalization-refusal-escalation.test.ts` (below-count regression, escalation at count, bounded repeat delivery, signature reset) against a fake store that applies `sourceMetadataPatch` as a real key-level merge and loses the reseed seam's fenced CAS on purpose - the exact production shape that answers `task-state-changed`.

## Durable-agent error-state

Events that make durable-agent error states and their recovery inspectable.

| Event | What it records / when it fires |
| --- | --- |
| `agent:auto-recover-error-state` | A recoverable, non-operator-actionable durable-agent error is cleared by the heartbeat/self-healing sweep and retried. |
| `agent:reset-error-state-on-startup` | An engine restart clears an eligible durable-agent error/exhaustion park and re-arms the heartbeat (startup-only). |
| `agent:error-retry-exhausted` | A durable-agent error retry budget is exhausted and the agent is parked `paused` with pauseReason `error-retry-exhausted`. |
| `agent:error-parked-unrecoverable` | An operator-actionable durable-agent error parks the agent `paused` with pauseReason `error-unrecoverable` for human repair. |
| `agent:heartbeat-move-skipped-soft-delete` | A heartbeat move races a soft-deleted task and is skipped without parking the durable agent. |
| `agent:unresponsive-recovery-cancelled` | An `unresponsive-recovery` episode, or the recovery wake it queued, stood down because run history proves the agent is alive. Metadata is ids and timestamps only: `agentId`, the `stuckRunId` that stopped ticking, the `completingRunId` that closed completed after it, that run's `completedAt`, and `reason` (`episode-start` at the decision, `queued-wake-fire-time` when the wake fired only after a clean completion landed). |

### Unresponsive-recovery settle disposition (RUFU-524)

`agent:unresponsive-recovery` records one unresponsive-recovery episode and names the settle disposition the engine acted on: `resumed` when the terminated execution provably settled (or this process never ran it), or `held-unsettled` when the dispatch was deferred because the execution recovery terminated had not settled within `graceMs`. Like the siblings above it is **deliberately outside the curated delivery-pipeline table** — it is a durable-agent lifecycle fact, not a delivery-stage verdict, and `run-audit-catalogue.test.ts` locks that table table-for-table against `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`. Metadata is ids/counts/fixed enums only: `agentId`, the terminated `runId`, `outcome`, `elapsedMs` (silence measured off the liveness clock), `timeoutMs` (the effective per-agent heartbeat timeout), and `graceMs` (how long the settle proof was awaited). Error prose, session content, and transcript text never enter the row.

The row exists because the disposition IS a dispatch decision. Recovery used to author `terminated`, pause, and resume in one breath while the provider prompt it had just abandoned could still be outstanding, which put two live heartbeat writers under one agent identity (`run-55fcf46c`, 1,533 rows, interleaved with `run-55b78955`, 1,627 rows). The settle witness is the execution body's own `finally` — the run row is closed `completed` at the `fn_heartbeat_done` boundary, so a status read can never answer the question — and an unsettled execution therefore produces the pause plus this row and no dispatch, with a one-shot that makes the agent runnable the moment it settles. Emission is the FN-9175 bounded seam, so telemetry can neither alter nor delay the recovery it reports, and a held episode emits exactly one row: the deferred dispatch that follows the settle signal adds none.

`agent:throttle-cooldown-armed` records the heartbeat arming one bounded re-probe after a run failed on a
provider throttle envelope (HTTP 429 `rate_limit_error` / `Rate limit exceeded` / `~~429~~`) rather than
parking the agent. Metadata is ids/counts/fixed enums only: `agentId`, the shared attempt count `attempt`,
the `limit`, the computed `backoffMs`, and fixed `source: "run-failure"`; the provider envelope, model
identifiers, and account text never enter the row. The row is written once per arming failure — subsequent
failures in the same episode raise the streak and widen `backoffMs` on the floor-doubling-cap ladder, and
an exhausted budget parks `error-retry-exhausted` (the sibling row above) instead of re-arming. While the
cooldown is live, heartbeat run entry skips the run with `resultJson.reason: "throttle-cooldown"` and emits
no audit row of its own — the wait is already represented by the arming row plus the agent's own recovery
metadata (`agent-heartbeat-throttle-cooldown.test.ts` pins both). The skip deliberately consumes no unit of
the shared retry budget; only a re-probe that actually runs and fails does. The write uses the FN-9175
bounded best-effort seam, so an absent, throwing, or hanging audit sink can neither delay the failure path
nor turn a transient throttle into a durable park, and the event is intentionally outside the curated
delivery-pipeline event catalogue.

## Idle heartbeat backoff (RUFU-268)

`agent:heartbeat-idle-ladder` records one CHANGE to an unassigned agent's idle streak — not one row per
deferred tick — so a long idle episode costs a handful of rows. Metadata is ids/counts/a duration only:
`agentId`, `outcome` (`advanced` when an acknowledged no-work heartbeat stretched the cadence, `cleared`
when a run found work), `priorStreak`, `streak`, and the resulting `stepMs` (0 on a clear). The row is
written from the single ladder writer (`recordAcknowledgedCompletion`), which is also the only place that
touches `runtimeConfig.heartbeatIdleStreak` / `heartbeatLastNoWorkAt`, so the row and the persisted row
cannot disagree about which rung the agent sits on. The write uses the FN-9175 bounded best-effort seam: an
absent, throwing, or hanging audit sink costs at most one idle episode's telemetry, never a dispatch. The
pair to read alongside it is the heartbeat run's own `resultJson.reason`:

- `idle_preflight_noop` — an admissible idle tick (timer source, no assignment at run start, and a delta
  confined to the auto-claim candidate table) was answered by the compact one-line question and spent no
  heartbeat session. The row still carries `heartbeatDoneAccepted` and the `wakeCursor` the next tick proves
  its silence against, so a cheap tick is as well-attested as a full one.
- a missing reason on a completed no-task run means the full path ran, which is what every non-idle outcome
  (assigned work, an unread message, a room entry, a new steering comment, an ambiguous or failed compact
  answer, a manual wake) still does.

The event is deliberately outside the curated delivery-pipeline event catalogue and documents as prose
here.

## Event-driven dispatch latency

`task:dispatch-latency-observed` (FN-519) answers "why did this card wait?" after the fact. Before
it, the binding gate existed only in a log line persisted nowhere, so a stall could not be attributed
to any of its five possible causes: a deliberate added wait, necessary I/O, real contention, a
missing signal, or provider latency.

Metadata is ids, bounded enums, and one duration only: optional `taskId` and `nodeId`, plus
`wakeOrigin` (`local-publication`, `remote-notification`, `capacity-release`, `owner-cleanup`,
`catch-up`, `periodic-backstop`), `phase` (`admission`, `claim`, `session-preparation`,
`node-entry`), `outcome` (`claimed`, `refused`, `no-candidate`), an optional rounded `observedMs`,
and an optional fixed `reasonCode` (`capacity`, `worktree-capacity`, `paused`, `awaiting-approval`,
`dependency`, `external-block`, `planner-live`, `deferred-deadline`, `lost-claim`,
`transport-degraded`). It never contains prompts, titles, task content, reviewer prose, error text,
blocker prose, connection URLs, or secrets.

Two reading notes. A `wakeOrigin` of `periodic-backstop` in a row means the EVENT path did not
deliver, which is the signal that a wake was lost or a transport is degraded; a `reasonCode` of
`transport-degraded` names that condition explicitly rather than leaving it silent. `observedMs` is a
wall-clock observation within ONE process and is never a duration computed between unsynchronized
clocks, so cross-process figures are presented as observations rather than measured latencies.

Emission uses the FN-9175 bounded engine seam (`emitBoundedRunAudit`) and is deduplicated on a
stable `(task, node, phase, outcome, reasonCode)` signature — deliberately excluding the duration, so
a persisting refusal collapses to one row while a CHANGED refusal reason is always reported and a
claim is never suppressed. It is never awaited before a claim or a handoff: the diagnostic that
measures dispatch latency must not be able to create any. Hostile-sink behaviour at the owning call
site is covered by `packages/engine/src/__tests__/dispatch-latency.test.ts`.

### The reviewer attempt that outlived its session (RUFU-559)

`task:reconcile-stranded-reviewer-runs` records one pass over reviewer attempts that are still occupying a
card's live slot after the liveness floor. A reviewer run row used to have no liveness reconcile at all, so an
attempt whose session died with the engine stayed `status='running'` indefinitely — measured on production: 275
such rows, not one of them live, the oldest 19 days old, with 20 in-review cards held by one. Because the review
dispatch sweep derives its anti-loop budget from those committed rows, a zombie reads as an unfinished attempt
and the stall classifier disposes the card as `completed-review-status-none`; every guard in the chain was
behaving correctly while the whole review lane sat still.

Age only selects a candidate. Death is proved with the canonical liveness triple (active session registry paths
for the task, the executing-task lock, `isTaskActive`), and the row is never deleted: it takes a terminal status
through the ledger's one-way completion, so a verdict that lands during the pass wins and the pass reports
`already-settled`. The close reason carries the shared `engine-lost:` prefix, which is also the prefix exempted
from the dispatch attempt budget — an attempt the engine orphaned was never an attempted review, and counting it
would turn "stranded" into "attempts exhausted, parked forever".

Since the checkout-unrecorded widening (2026-12-12), the close reason is composed from the ledger's closed
`REVIEWER_RUN_CLOSE_REASONS` enum and the audit row mirrors it in a fixed-enum `closeReason` key with exactly
two values:

- `engine-lost` — the generic engine loss: the liveness triple proved no session behind the attempt. The
  durable reason keeps the pre-existing sentence shape verbatim.
- `checkout-unrecorded` — the same proof plus one metadata fact the card row itself carries: the card records
  neither a `worktree` nor a `branch` (an empty or whitespace-only field counts as unset). The name claims
  only that. Nothing in the startup or maintenance path proves WHO cleared those fields, so "never had a
  checkout" and "checkout was removed" are indistinguishable at this seam and are deliberately NOT split into
  invented reasons (RUFU-425: a persisted path is a claim about the past, and its absence is a claim about
  nothing). The acquisition-time proof of the checkout class belongs to the dispatch containment writer's own
  wake decline, which it interpolates into its close reason; that writer draws its class from the same prefix
  constant and records no run-audit row, so its countable record is the durable `failure_reasons` value.

Metadata is ids/counts/fixed enums only:
`taskId`, `reviewerRunId`, `reworkRound`, `stalenessMs`, `outcome` (`closed` / `already-settled` /
`live-session` / `unparseable-start`), `closeReason` (`engine-lost` / `checkout-unrecorded`), the lease
attribution keys (`leaseOwner`, `claimRunId`, `leaseStalenessMs`, `leaseUnattributed`), and `source`.
Reason prose never enters the row — the sentence lives on the task row, the enum lives here. The registered
sweep runs at startup and in maintenance batch 2, alongside `reconcile-orphaned-pending-step-results`, whose
FN-8492 rules it deliberately mirrors.

### The reviewer reap that looked and found nothing (stranded-reap-noaction, 2026-11-30)

`task:reconcile-stranded-reviewer-runs-no-action` is the `-no-action` companion for the RUFU-559 sweep above: it
records a pass of `reconcileStrandedReviewerRuns` that finished without examining a single candidate. The
sweep previously reported itself only through its per-candidate row, so the pass that wrote nothing and the
pass that never ran were the same observation. Measured on production 2026-11-30: after the 01:10Z engine
restart `task:reconcile-stranded-reviewer-runs` produced **zero rows for the whole uptime**, while six reviewer
attempt rows sat `running` with `started_at` between 01:03 and 01:29 — older than the 30-minute
`REVIEWER_RUN_LIVENESS_FLOOR_MS` — with no `agent_task_sessions` row behind any of them, and the engine journal
recorded the maintenance pass 381 times since 01:10Z without ever naming this step. Nothing on disk could
separate "the sweep was never dispatched" from "the sweep ran and its candidate scan returned nothing", which
is the ambiguity every `-no-action` pair exists to close (RUFU-273's
`task:planning-admission-stalled-no-action`, RUFU-318's `task:merge-unrun-gate-park-no-action`).

Nothing about the reap changed: the floor, the scan limit, the liveness triple, the one-way completion guard,
and every lifecycle behavior are exactly where RUFU-559 left them. Only the silence is instrumented. The row
carries `scannedCount` (rows the ledger scan returned), `candidateCount` (rows that survived the pre-filters —
missing, deleted, or `userPaused` cards were skipped with no row of any kind, so a whole lane of operator-held
cards was its own silent arm), `floorMs`, `limit`, and `outcome` from the closed set `no-candidates`, `global-paused`, `engine-paused`,
`scan-failed`. `scannedCount`/`candidateCount` are **null** on the two arms
that never reached a scan, never a zero: an empty-looking count from a pass that never queried the ledger is
the false all-clear RUFU-372's honest-absence rule refuses. A pass that aborted inside its own outer `catch`
emits no row here either — RUFU-898's `sweep:pass-failure` family owns "the examination died", and folding an
abort into this vocabulary would make the two facts uncountable together.

**The row is window-bounded, which no other `-no-action` event in this family needs to be.** Every existing
`-no-action` row is candidate-gated, so it is naturally silent on a healthy board; `no-candidates` is this
sweep's steady healthy state and recurs on every maintenance pass (381 in the measured window). One row per
pass would be 381 rows a day reporting nothing that happened, so the row is claimed once per
`(outcome, WEDGE_RENOTIFY_COOLDOWN_MS window)` through the same prune-then-check helper RUFU-898's
`sweep-failure-audit` uses — at most four rows a day per cause, with the bucket inside the key so a rolling
window re-announces and a changed `outcome` is immediate news. **The project is part of that identity too.**
The sweep is per project and the measured host serves 28 of them; the first shipped key omitted the lane, so
the first project to state `no-candidates` claimed the shared bucket and muted every later project for six
hours — visible only as journal passes whose `scanned=9` / `scanned=2` counts matched OTHER projects'
live-slot populations while the project being asked about never got a row. A bound that omits its subject is
not a bound on that subject, it is a global mute filed under one project's counts. The memo is in-process, so the engine restart
that produced this measurement re-announces on the first pass after boot. Zero rows still means the sweep did
not run. The per-pass info log (`[self-healing] reconcile-stranded-reviewer-runs: pass looked — scanned=…
candidates=… closed=… floorMs=… limit=…`) is deliberately NOT bounded, because it is the `journalctl` heartbeat
and must print even when the audit row was deduped; the other batch steps log only when they act.

The event is intentionally outside the curated delivery-pipeline catalogue — that table is locked
table-for-table with the doc's table rows by `run-audit-catalogue.test.ts`, and a maintenance-pass no-op is not
a delivery-pipeline step — so it is documented here as prose, the same way RUFU-273, RUFU-318, and RUFU-898
registered theirs. Emission is the FN-9175 bounded seam; an absent, throwing, or hanging sink cannot change the
pass's return value. Pinned by `packages/engine/src/__tests__/self-healing-stranded-reviewer-runs-no-action.test.ts`
(one row for a no-candidate pass, none for a pass that closed a row, null counts on the unscanned arms, the
window bound, and the log line).

### The heartbeat review that had nowhere to publish (RUFU-531)

`task:review-verdict-recorded` is emitted once per heartbeat-lane review verdict that actually persisted a
pre-merge `code-review` row. The event exists because the lane previously had no verdict surface at all: U10/R9
deleted `fn_review_step` and nothing replaced it, so a reviewer could finish a real review and publish nothing.
The card kept its `no recorded code review verdict` merge blocker, the dispatch sweep counted each wake as a
`stalled-attempt`, and three wakes parked the card - while `agent-log.jsonl` held the completed reviews (RUFU-259:
six finished reviews, zero verdict rows). The row is what makes that class countable instead of anecdotal: N
`completed` wakes for a card with zero `task:review-verdict-recorded` rows and a `pending` gate is the signature.

Emission is the FN-9175 bounded seam (`emitBoundedRunAudit`, never `createRunAuditor`), under the reviewer's own
agent id and the wake's run id, so an absent, throwing, rejecting, or hanging sink cannot change the recorded
verdict. The row is written only on the `recorded` disposition - a refusal (`archived-carrier`, `content-drift`,
`already-proven`, `verdict-contradiction`, `fingerprint-unavailable`, `tip-state-unavailable`,
`workspace-unsupported`, `worktree-missing`, `no-live-gate`, `gate-not-pending`, `revise-without-finding`,
`task-not-owned`, or a `no-writer` / `fence-refused` / `aborted` / `scope-superseded` / `persist-error` persist
disposition) records
nothing here, because those outcomes are already carried on the card's History line and would otherwise double-count
a review that never delivered. That closed set is declared once, as `ReviewVerdictRefusalCode` in
`packages/engine/src/review/record-review-verdict.ts`; every guard arm names exactly one of them and none is a
fall-through.

The same seam also answers the wake-side question, so the refusal classes are visible before an agent spends a turn
on them: a task-scoped heartbeat wake asks the candidacy classifier and injects `fn_record_review_verdict` at all
only over a live, non-workspace, non-superseded pre-merge `code-review` row that is `pending`, verdict-less `failed`,
or RUFU-657's owed-verdict `skipped` shape, and that carries neither `reviewInputFingerprint` nor
`remediationArchivedAt` nor `bypassedBy` nor a registered `notRunReason`. Since RUFU-1243 that candidacy lives in ONE
module, `packages/engine/src/review/review-verdict-surface.ts`, whose `classifyReviewVerdictSurface` returns
`{ writable, code, owner }` — the offer is a thin consumer of it, and the write path's `gate-not-pending` guard
admits the same arm, so the two cannot drift again. An agent that finishes a review and finds no such tool is being
told one of those withheld things about its card - the sentence it must report, rather than a verdict it cannot
write.

Metadata is ids and fixed enums only: `taskId`, `reviewerAgentId`, `verdict` (`APPROVE` / `APPROVE_WITH_NOTES` /
`REVISE`), `fingerprintState` (`fingerprint` when the review-input digest bound, `empty` when the branch genuinely
delivered nothing and the row carries the shared `empty-review-input:v1` sentinel, `absent-revise` when the probe
could not measure and only a blocking verdict was writable), and `ledgerClosed` (true only when this call settled
this card's live reviewer-run row). The fingerprint digest itself, the one-line summary, the findings, and any error
text stay on the durable step row and never enter run-audit - reviewer prose in a store that anything with query
access can read is exactly the leakage rule this event honors. Like RUFU-279's `memory:*` trio and RUFU-462's
`runtime:heap-ceiling`, the event is declared in the engine's `DatabaseMutationType` but deliberately outside the
curated delivery-pipeline catalogue table above, which `run-audit-catalogue.test.ts` locks table-for-table.

## Review attempt-budget epoch decisions (RUFU-532)

`task:review-dispatch-budget-revived` and `task:review-dispatch-budget-exhausted` record the two decisions
`ReviewDispatchSweep` makes when a card's reviewer-attempt ledger (`project.task_reviewer_runs`) reaches
`maxAttempts` while the card still holds no review verdict. Before RUFU-532 step 2 the exhausted state was the
engine's own dead end: the only code able to retire ledger rows was `dispatch()`'s supersession, which a parked
card can never satisfy, and the sole trace was a `log.warn` on a bucket-change edge — so a card sat in the review
lane for hours with no reviewer, no badge, no owner and no evidence it had ever been refused.

Both rows come from one recorder (`packages/engine/src/scheduling/review-budget-revival-audit.ts`) and one rule:
**a row exists only where a card-level fact was written.**

- `revived` follows an accepted epoch close. The rate is bounded by the state change itself — after the close the
  card is no longer `parked`, so the arm is not reached again.
- `exhausted` follows a `logEntryOnce` write that actually landed (RUFU-382's marker-proves-emission rule). The
  arm is reached on every 15 s tick for a card that stays parked, so a row keyed on the refusal alone would be
  one row per tick; a deduplicated (unwritten) History line emits no row.

Metadata is ids/counts/fixed enums only: `outcome` (`revived`/`exhausted`), `attempt`, `limit`,
`retiredRunCount`, and `failureKind` from the newest non-retired attempt's first reason prefix
(`dispatch-failed`/`engine-lost`/`lane-declined`/`unknown`) as **attribution only** — the latter two classes are
exempt from the budget (RUFU-559, RUFU-682), so their presence describes the card's history, not why it is
parked. No reason prose, no reviewer text, no paths and no attempt ids enter the row. The recorder takes the
awaited outcome seam for the reason `review-dispatch-decline-audit.ts` documents: since RUFU-453 an accepted void
emit is not yet a durable row, and this record's whole value is being queryable after the fact.

The card-side half is deliberately not run-audit: `logEntryOnce` writes the exhausted sentence on the card naming
both sanctioned exits (Retry — which closes the epoch and re-arms the automatic bound — and the FN-7720 audited
review bypass), because no board surface reads run-audit. `task.stallReason` is not set: RUFU-559's stranded-runs
row and the review-stall notification already own alerting for a review-lane wait.

```sql
-- Which cards has the engine handed a second chance, and how many attempts did that retire?
select task_id, min(timestamp) as first_revival, count(*)
  from project.run_audit_events
 where mutation_type = 'task:review-dispatch-budget-revived'
 group by task_id order by min(timestamp) desc;

-- Which cards are now waiting on an operator, and for how long?
select task_id, timestamp, metadata->>'attempt' as attempt, metadata->>'failureKind' as failure_kind
  from project.run_audit_events
 where mutation_type = 'task:review-dispatch-budget-exhausted'
 order by timestamp desc limit 50;
```

Like `task:review-verdict-recorded`, RUFU-279's `memory:*` trio and RUFU-462's `runtime:heap-ceiling`, both
events are declared in the engine's `DatabaseMutationType` and deliberately sit outside the curated
delivery-pipeline catalogue table above, which `run-audit-catalogue.test.ts` locks table-for-table.

## The review wake that was refused its verdict surface (RUFU-1243)

`task:review-verdict-surface-withheld` is the sibling of `task:review-verdict-recorded` above: it records the wake
that was DECLINED the surface, which is the other half of the same countable question. Before it existed, a refused
wake left nothing attributable. RUFU-657's owed-verdict `skipped` row produced 26 individually recorded wakes on
2026-11-27, each of which ended with a task document plus a History line the agent wrote about itself; nothing on
the card and no audit row said WHY the tool was missing, so the three-attempt park at
`DEFAULT_REVIEW_MAX_ATTEMPTS = 3` could not be traced to a cause from board state at all. The two events now answer
the question against each other: a card with `task:review-verdict-recorded` rows has a working surface, and a card
with `task:review-verdict-surface-withheld` rows names the class and the owning lane that refused it.

Metadata is ids and fixed enums only: `taskId`, `reviewerAgentId`, `withheldCode` and `ownerCode` (closed vocabularies
declared as `REVIEW_VERDICT_SURFACE_CODES` and `REVIEW_VERDICT_SURFACE_OWNERS` in
`packages/engine/src/review/review-verdict-surface.ts`), `attemptRound`, and `attemptRoundSource`
(`reviewer-run-ledger` / `row-only-fallback`). `attemptRound` is the ledger's own `reworkRound` — the attempt number
the DISPATCH authority charged for this wake — so each burned attempt is attributable to the class that consumed it
instead of surfacing only as a total that eventually tripped the park. It is `null` beside the `row-only-fallback`
source when no live ledger row proved a round; a round is never guessed as `1`, because a fabricated round would
attribute a burn to an attempt that may not have happened. No exclusion detail, review input, verdict, or error text
enters the row; the sentence an operator reads lives on the card's History.

Two bounds make the row trustworthy rather than decorative. The audit row is written ONLY when the paired
`logEntryOnce` History write actually appended, so the row count is the number of announced episodes — at most four
per card per `WEDGE_RENOTIFY_COOLDOWN_MS` — and not the number of wakes, and the dedupe key is
`review-verdict-surface-withheld:<taskId>:<class>:<reviewerAgentId>` with no growing counter, because a key that
changed each wake would make every wake a first sighting. And the write runs under its own wall-clock bound, so a
log sink that never settles costs a missing notice instead of a stuck wake (the RUFU-1028 shape).

A THIRD bound decides whether the wake may speak at all, because the injection seam runs on every task-scoped
heartbeat wake of every durable lane: only a genuine review wake narrates. Signal one is a live reviewer-run row
naming THIS agent on this card — direct dispatch evidence, and the only source of `attemptRound`. Failing that, the
row-only fallback requires every conjunct the shipped wake candidacy asks: the card did not exclude code review, it
has reviewable work, no verdict is recorded yet, AND its column is a review-class lane of its own workflow
(`resolveWakeReviewCandidacyContext`, the same resolver the wake decline uses). The lane conjunct is load-bearing:
without it an executor or triage wake bound to a `todo`/`in-progress` card whose graph has not created its
`code-review` row yet — a narrated `gate-row-absent` card — would announce "this card stays in review" on a card
that never entered review, with a non-reviewer `agentId` on the row, and the count would answer the wrong question.
An unresolvable lane vocabulary fails soft to silence for the same reason a missing ledger does: a missing notice
is a smaller error than a false one.

Silence is a named list, not a negation: `review-excluded`, `no-commits-expected`, and `task-read-failed` announce
nothing, because a card whose own plan contract said it wants no code review has a correct absence and turning it
into noise would train an operator to ignore the line that matters. Every OTHER withheld class defaults to narrated,
so a class added later cannot be silently forgotten. The exclusion is keyed on `isCodeReviewExcluded` /
`hasNoCommitReviewExclusion` and never on a review-level NUMBER — the intake's own exemplar card was labelled
"Plan Only" while its `enabledWorkflowSteps` actually contained `code-review`.

Attribution is read-only by construction: this seam never writes the reviewer-run ledger, never touches the attempt
budget or the park, and performs no task-row write. RUFU-532 owns that budget and explicitly disclaims this surface,
so a second writer to the same counter is the drift that card exists to prevent.

The dispatch side reads the same classifier and writes no new event. When `ReviewDispatchSweep` observes a card in
its terminal `parked` bucket whose gate the classifier says a woken reviewer may not answer, it writes one History
line naming the withheld class and the owning lane (`logEntryOnce`, dedupe key
`review-dispatch-parked-withheld:<taskId>:<class>`, same refusal window as the capability-decline narration) plus one
warn line. Before that, `parked: <id> (attempts=3) — no reviewer work dispatched` reported only a total, which reads
as "the reviewer never showed up" even when every wake had been refused the tool. No `ReviewDispatchClass` bucket was
added and no skip arm was introduced: a withheld class whose automatic owner is not proven to run on this board would
make the card ownerless, which is the outcome the standing rule refuses, so the sweep keeps dispatching and the
narration carries the cause.

The bucket that decides this narration is the pass's FINAL one, read AFTER RUFU-532's bounded revival has had its say,
for the same reason the class count and the `logBucketChange` line are read from it: a card whose exhausted epoch the
revival just retired is dispatched in that very pass, so announcing "Review attempts for X are spent" about it would
put a durable "the attempts are spent and nothing will review this" sentence on a card that is being reviewed right
now, and would consume the `logEntryOnce` episode window that the real terminal park later needs. Both arms read one
variable; `review-dispatch-parked-attribution.test.ts` pins the pair against a shared in-memory ledger, because the
interaction belongs to neither card's own suite.

Like RUFU-531's `task:review-verdict-recorded`, RUFU-279's `memory:*` trio, and RUFU-462's `runtime:heap-ceiling`,
the event is declared in the engine's `DatabaseMutationType` but deliberately outside the curated delivery-pipeline
catalogue table above, which `run-audit-catalogue.test.ts` locks table-for-table: a wake-side candidacy refusal is a
tool-availability verdict, not a delivery-pipeline step.

## The review that was never owed (RUFU-1263)

`task:review-nothing-to-review` records the one review-lane dispatch decision RUFU-1263 added: the sweep withheld
a reviewer session because the card provably delivered nothing and recorded nothing. Measured instance (RUFU-1242,
2026-11-30): the card sat `in-review` with its branch at the integration tip (zero own commits ever authored - nine
`reset: moving to <main tip>` reflog entries and nothing else), zero recorded step results, and reviewer sessions
were still burned on it three times in one day, each finding no payload. Review-lane admission asked structural
questions only - which gate rows exist, whether a waiver carrier is present, which lane the card sits in - and a
card that delivered literally nothing answered every one of them satisfactorily.

The withheld class is a conjunction of two independently-provable legs, and both are required. The DELIVERY leg is
tri-state and git-backed: the card's canonical branch ref exists in the main checkout and is contained in the
integration branch with a zero outstanding-commit count, read through the canonical `probeBranchPresence` /
`probeBranchContainment` pair only, never at the card's worktree leg (the lane-leg measurement invariant) and never
against a merge-detail field. The EXECUTION leg is pure and zero-I/O: the card's row holds no non-superseded
step-result rows. The delivery leg alone is not sufficient - a squash-landed card's branch is also contained with
zero outstanding commits, and that population's disposition is finalize, not review - and the execution leg alone is
not sufficient either. `unknown`, an absent branch, an unaskable repository, a `No commits expected` card, and a
workspace-shaped card never produce the class; collapsing any of them into it is the over-refusal failure mode the
positive controls exist to catch.

One row is written per ANNOUNCED episode, not per tick: the audit row follows only when the paired `logEntryOnce`
History write actually appended (RUFU-382's marker rule), so the row count IS the number of announced episodes.
Metadata is the closed set `taskId`, `deliveryCensus` (the closed
`proven-zero`/`has-delivery`/`unknown` enum), `stepCensus` (the count of non-superseded step-result rows),
optional `gateCount` and `branchPresence`, and `outcome` (`announced`). Ids, counts and fixed enums only: never
diff text, git stderr, an error message, a branch tip sha, or reviewer prose. Emission is the bounded seam
(`emitBoundedRunAudit`), so an absent, throwing, rejecting, or hanging sink cannot alter the withhold, delay the
pass, or wedge the card.

The recovery owner is named on the card, not only here: the History sentence names execution re-entry (the operator
Retry / `fn_task_retry` surface) as the sanctioned exit for a card whose steps never ran, plus the audited review
bypass for an operator who decides to close the gate instead. The row itself writes no column, no status, no pause,
no stall field, and no attempt-budget change - lifecycle containment holds, and this lane adds no automatic mover.

Like its neighbours above, the event is declared in the engine's `DatabaseMutationType` but deliberately outside the
curated delivery-pipeline catalogue table, which `run-audit-catalogue.test.ts` locks table-for-table: a review-lane
candidacy diagnostic is not a delivery-pipeline step.

## Review-lane decline attribution (RUFU-478)

`task:review-dispatch-declined` records the one review-lane state an operator could previously read only in a
log file: a project whose review lane has cards waiting and **no enabled reviewer to hand them to**.
`ReviewDispatchSweep` already said it out loud — `E4: no enabled reviewer agent exists; review-lane cards stay
undispatched by design.` — on a 5-minute cooldown, and wrote nothing durable. Measured on a deployed node: 214
identical warn lines across ~7 hours, none naming a project, while 12 of 24 projects genuinely have no enabled
reviewer agent. That made an operator's *configuration* state indistinguishable from a dead engine, and after
log rotation the evidence was gone entirely.

The row is written once per project episode, from `runPass()` immediately after the reviewer pool resolves,
and deduped on `(projectId, reasonCode)` — a lane that stays unconfigured for a week costs one row, not one
per 15 s tick. When the same sweep later resolves a NON-empty pool the episode is cleared, so a project whose
reviewer was enabled and then removed produces a NEW row instead of being suppressed by its own first episode.

`target` is the **project id** and `task_id` is **NULL by design**: the decline belongs to a project, not a
card, and a card-scoped row would make "which projects" a scan over every waiting card. A host whose store
cannot name a project falls back to the stable literal `unknown-project` rather than an empty string, which
would satisfy the NOT NULL column and still be unattributable. Metadata is ids, counts and one fixed reason
code: `reasonCode` (the only live value is `no-enabled-reviewer`), `enabledReviewerCount`, `waitingCount`, and
`candidateTaskIds` capped at 20 in the sweep's own oldest-waiting-first order. **No reviewer names, roster
contents, warn sentences, or error text are ever recorded** — configuration prose in a store anything with
query access can read is the same boundary every other row here honors.

Two absences make the row trustworthy rather than decorative. A decline always means a waiting card: the pass
returns before the pool is ever resolved when the candidate list is empty, so `waitingCount` is a measured
queue depth and an idle lane writes nothing. And a broken roster read is never reported as a configuration
gap: the pass has no try/catch around the pool resolution, so a rejecting `listAgents()` leaves the tick before
this row can be written (`review-dispatch-decline-attribution.test.ts` pins both).

**Which seam writes it, and why that is not an implementation detail.** The recorder awaits
`emitBoundedRunAuditWithOutcome`, the *outcome* lane, whose write is direct and settles before the tick
returns. The `dispatch-latency.ts` recorder one file away deliberately takes the *void* lane instead, because
its whole contract is "never delay the lane it measures" — and since RUFU-453 that lane hands the row to the
sink drain, so an accepted emit is **not yet a durable row**. Here the record's entire value is being queryable
after the fact, which is the same reason the `store:open` provenance row chose the awaited variant. The await is
bounded at 2 s and deduped to one write per episode, so it adds no per-tick latency, and the sweep never
branches on the result — telemetry still cannot change a dispatch.

The operator queries, both directions:

```sql
-- Which projects' review lanes cannot run, and since when?
select target, min(timestamp), max(timestamp), count(*)
  from project.run_audit_events
 where mutation_type = 'task:review-dispatch-declined'
 group by target
 order by max(timestamp) desc;

-- Is THIS card sitting behind a decline, and which project owns it?
select target, timestamp
  from project.run_audit_events
 where mutation_type = 'task:review-dispatch-declined'
   and metadata->'candidateTaskIds' @> '["RUFU-0000"]'::jsonb;
```

Read the row as **diagnosis, not repair**. The fix is an operator action in Agents — create or enable a
reviewer for that project — and the engine deliberately does not paper over the gap by inventing a reviewer or
routing the review elsewhere. A project with two or more enabled reviewers dispatches (since RUFU-530 every
enabled reviewer is a slot), so it writes no decline row; `multiple-enabled-reviewers` was never emitted and is
retired, so it is not a "missing" arm waiting to be re-added. Like `task:review-verdict-recorded`, RUFU-279's
`memory:*` trio and RUFU-462's `runtime:heap-ceiling`, this event is declared in the engine's
`DatabaseMutationType` but deliberately **outside** the curated delivery-pipeline catalogue table above, which
`run-audit-catalogue.test.ts` locks table-for-table — that is why it is documented here as prose and not as a
table row.

## The reviewer lane with no usable model (RUFU-916)

`task:review-no-usable-model` records the infrastructure cause the review lane previously could not name:
every candidate model refused the reviewer's request with the provider's 400 `Model is unavailable`
envelope (measured live on RUFU-540 across five consecutive reviewer attempts spanning 12 days). That
sentence is not a review outcome — it is a provider outage that self-clears without operator action
(measured: the models answered normally at the next dispatch 5 h 18 min later) — so the lane escalates it
instead of spending the bad-review budget, and this row is the durable trace of the episode.

Two sources write the same event name and the `source` key tells them apart:

- `reviewer-escalation` — the reviewer lane classified the death as no-usable-model BEFORE the
  bad-review fallback ladder. Metadata: `taskId`, `source`, `outcome: "escalated"`, and `witness`
  (`recorded` when the core ledger witness landed on the terminal `task_reviewer_runs` row, `absent`
  when the ledger write itself failed — the escalation is never contingent on telemetry). The optional
  `reviewerAgentId` names which lane member saw the outage; no model identifiers, roster contents, or
  provider error bodies are ever recorded.
- `dispatch-sweep-deferral` — the review dispatch sweep found the terminal witness in
  `task_reviewer_runs`, exempted it from `unfinishedAttempts`, and deferred the card for the durable
  exponential re-probe (BASE 15 min, CEILING 4 h, derived from the ledger rows' own `completedAt`).
  Metadata: `taskId`, `source`, `outcome: "deferred"`, `witnessedAttempts`, and `backoffMs`. The
  announcement on the card is window-deduped per episode, so one sustained outage costs one History
  line per window plus one row per deferral pass that re-announced.

Both sites emit through the FN-9175 bounded seam, so an absent, throwing, or hanging sink cannot alter
the escalation or the deferral it reports. The predicate that owns the classification is core's
`isNoUsableModelForLaneError` (`transient-error-patterns.ts`), re-exported by the engine's transient
error detector; the row's payload never carries the sentence it matched.

This event is deliberately OUTSIDE the curated delivery-pipeline catalogue: like the
`task:planning-admission-stalled` family it is a lane-state diagnostic rather than a delivery-pipeline
step, and `run-audit-catalogue.test.ts` keeps the catalogue's table-for-table lock-step against the
document's category event tables — a prose-documented event must not appear in those tables.

## The in-review Retry refusal that blamed merge authority (RUFU-1102)

`task:merge-retry-admission-refused` records each refusal the chat `fn_task_retry` tool issues for a card that
stalled as an in-review merge retry (`isInReviewMergeRetryStall`: in-review lane, owned `status` null, and every
step done or skipped). Before this lane existed the refusal branch answered a single false merge-authority
sentence — the host had failed to pass a merge-recovery callback, yet the card was told merge ownership was
unavailable — and left no History line and no run-audit row, so `status` stayed null and the card looked
unretriable for a reason that was really a wiring gap. Every refusal arm now answers from core's closed
`MergeRetryAdmissionRefusalCode` set, writes one window-deduped History line through `recordRetryRefusalNotice`,
and fire-and-forgets one bounded audit row through `emitBoundedRunAudit` (FN-9175), so a refusal is never silent
and a wiring gap is never dressed as merge authority.

The closed code set is `merge-queued-or-active` (a merge is queued or active), `merge-ownership-unavailable`
(the reset provider genuinely reported unavailable), `review-state-changed` (the card's review state changed
under the fence), `review-recovery-unavailable` (the no-verdict review reroute reported unavailable),
`reset-provider-unwired` (the host wired no reset provider — a named host-wiring class, never a merge verdict),
`reroute-provider-unwired`, `not-an-in-review-merge-retry`, and `auto-merge-disabled`. Metadata is the closed set
`taskId`, `reasonCode`, `source`, `column`, `resetProviderWired`, `noVerdictProviderWired`; `target` is
`task:<id>`, `agentId` is the synthetic `agent-tools`, and `runId` is synthetic
(`merge-retry-refusal:<taskId>`) because no agent run refused anything — the tool did. The two provider-wired
booleans let an operator tell a genuine `merge-ownership-unavailable` (provider wired and it answered) from a
`reset-provider-unwired` (provider absent). The refusal sentence, findings, and error text never enter the row;
the sentence lives on the card's History line, the surface an operator actually reads.

The retry partial-application narration added by RUFU-1213 deliberately writes NO run-audit row of its own: when a retry surface's `moveTask` fails after the fenced reset committed, the command narrates through `recordRetryRefusalNotice` (one window-deduped History line per card+target, sources `cli` / `extension-tool` / `dashboard-restart` / `chat-tool`) and throws an error naming what landed and what did not. The refusal-notice seam is a card-observable write, not an audit emit — the curated catalogue above stays table-for-table, and the History line is the operator's record of the partial application.

`reset-provider-unwired` and `reroute-provider-unwired` are the classes that close the motivating defect: a host
that merely failed to forward a provider now names that wiring gap instead of asserting merge ownership is gone.
The four dashboard chat hosts (direct, room, mentioned-agent responder, and the board restart route) all build the
toolset with `deriveMergeRecoveryProviders(engine)` and spread the result, so a host that forgets a provider fails
`pnpm typecheck` rather than shipping the false verdict; the board route's unwired no-verdict fence skip is
narrated on the card for the same reason. Like `task:review-verdict-recorded`, RUFU-478's review-lane decline
rows, and RUFU-595's isolation refusal, this event is declared in the engine's `DatabaseMutationType` but
deliberately **outside** the curated delivery-pipeline catalogue table above, which `run-audit-catalogue.test.ts`
locks table-for-table — that is why it is documented here as prose and not as a table row. Shape is pinned by
`packages/engine/src/__tests__/agent-tools-merge-retry-refusal-audit.test.ts` (one row and one History line per
refusal arm, the provider-wired booleans, the code-construct scan that no production source carries the removed
sentence) and by `packages/dashboard/src/__tests__/chat-toolset-merge-recovery-wiring.test.ts`.

## Suspended-run diagnostics

`task:workflow-run-suspended` is emitted by the executor whenever a graph run ends in the `suspended`
disposition and, since RUFU-1055, by the hold/release sweep's park publisher for each accepted sweep episode
write (the sweep-arm paragraph below). It carries no task error by design, so it is the only durable trace of a card that waits at
the same node on every dispatch. Before RUFU-372 the row named the node and a `reason` of `capacity` and
nothing else, which made a board that suspended 185 times in an hour across 27 cards countable but not
diagnosable: a full WIP pool, a full worktree pool, and a scheduler-owned seam all read identically.

Two additions make the row answer the question instead:

| key | meaning |
|---|---|
| `suspendSource` | Fixed enum naming the refusal that parked the run: `scheduler-seam` (a hold→wip boundary the scheduler owns — no capacity pool was consulted at the seam itself), `column-capacity` (a real `capacity-exhausted` transition rejection), or `capacity-rejection-without-facts` (a rejection written before this change or restored from a payload that dropped the block). |
| `capacityColumn`, `capacityOccupants`, `capacityLimit` | The gate that refused and how full it was, forwarded from the refusal's structured `CapacityRejectionFacts` (the moving task is excluded from `occupants`). Present only on a real pool refusal — they are the refusal's own numbers, never a later recount. |
| `reason` | The deferral class, from one shared vocabulary: `capacity` (a transient resource refusal whose remedy is to wait for a slot), `scheduler-owned-seam` (a structural hold→wip crossing only the release sweep may make), `pause`, `hold`. Before RUFU-372's second revision the first word covered both, and measured 2026-11-02 that mislabelled 98 of 152 rows on a card whose project held zero in-progress cards. |
| `capacityGate` | WHICH ceiling bound: `columnWip` (an explicit per-column WIP config), `schedulerAgentActive` (the assigned agent is active and already at its `maxConcurrentRuns`), `maxConcurrent` (the cross-project read-through ceiling), or `unknown`. It names the knob an operator can turn, which the counts alone never identified. |
| `capacityUsed` | Occupancy at the measurement instant — the refusal's own triple on a refusal row, one live snapshot elsewhere. `null` when no gate binds. |
| `capacityHeldBy` | Holder ids, capped at **5** on this row (`CAPACITY_HOLDER_ID_CAP`). The durable park episode on the card carries a wider cap of 20 (`WIP_ADMISSION_HOLDER_ID_CAP`) — a different surface with a different bound, so size a "who holds my slot" query off the row's 5. `[]` means the pool was consulted and is genuinely empty; the key's ABSENCE means holders were never recorded. Those two sentences are different claims and the card face renders them apart. |
| `capacityOldestHolderAgeMs` | Age of the longest-held occupant, or `null`. Answers "is a slot busy or just wedged?" — 5 s old is normal churn, 2 d 19 h is the incident shape. |
| `capacityComputeOutcome`, `capacityStoreOutcome`, `capacityAgentGateError` | Fixed enums describing how much of the snapshot could be taken at all: `complete` / `partial` / `timed-out` / `threw`, `ok` / `failed` / `not-required` / `unreached`, `store-rejected` / `unavailable`. The failure of the diagnostic is itself reportable, because a diagnostic that fails silently is what left 185 rows unanswerable. `not-required` means the HOST-FREE wiring only (store present but `listTasks` missing, or carried-facts-only construction); `unreached` (RUFU-946) means the compute was cut off, or gave up, before it could decide whether the store host was needed — a row that never consulted the store may never claim `not-required`, `ok`, or `failed`. `unavailable` means no agent ledger was reachable at all — agent rows live on `AgentStore`, never on the `TaskStore` the other inputs come from, so both production wirings resolve a reader explicitly (the executor's own store, else the task store's `getIntakeOwnerAgentStore()`); a row that says `unavailable` names missing wiring, not an empty agent set. |
| `capacityStallPhase` | Closed enum `ambient` / `ir-resolve` / `store-read` / `gate-walk` (RUFU-946): which await phase consumed the bounded compute's time budget. Present iff `capacityComputeOutcome` is `partial` / `timed-out` / `threw` AND a phase was actually entered; ABSENCE means the phase is unproven (e.g. a synchronous programmer error before the first await), never "no stall". A completed row never carries it. The measured 2026-11-11 defect this answers: 227/227 scheduler-seam rows in a 28 h window paired `timed-out` with `not-required` because the IR-resolution await ate the whole 750 ms bound before `listTasks()` ran — a pair that described neither the lost race nor the real cost. Queries that counted `timed-out`-with-`not-required` as "the diagnostic failed uselessly" now split by phase. |

<!-- FNXC:CapacityAttribution 2026-11-24-16:42 (RUFU-1059): whose numbers these are, widened without changing one key on this row. -->

**Whose numbers these are (RUFU-1059).** Every row above describes the gate that refused *this* run. The
hold/release sweep is a second, separate producer of the same fact, and it previously got this wrong in a
way no row could expose: the reservation seam answered with a bare `null`, so a refusal authored by a
file-scope lease, a symbol lock, or a pause was labelled `move-rejected-or-no-slot` and then published with
the pool counts the sweep had sampled minutes earlier at the room-check that had just concluded there was
room. Three consequences now bind that producer:

- **A refusal names its gate.** The reservation seam returns its verdict together with the refusing gate
  from the closed `TaskWipRefusalGate` vocabulary, and the sweep publishes that gate rather than guessing.
  `unknown` is the floor a branch earns by refusing without naming itself; silence is unreachable.
- **A non-pool gate records no counts.** `poolId`, `occupants` and `limit` reach the durable episode only
  through core's `wipAdmissionCountsAreOwn`, so a refusal that never consulted a pool carries none of them —
  and carries no pool identity either, because a pool named beside a lease-shaped refusal points an operator
  at a place where the blocker is not. RUFU-372's honest-absence rule holds unchanged: absent means "no pool
  was asked", `[]` means "asked and empty".
- **Holder identity reaches the operator off the card, not off this table.** The audit row caps holder ids
  at 5 and is readable by nobody on the board; the answer an operator actually sees travels through the
  episode (cap 20), the History line the refusing branch writes, and the stall chip on the card face — all
  three from the same accepted write, so they cannot disagree. A `holders not recorded` History line beside a
  card whose own History already named a lease holder was the measured symptom this removed.

The keys are emitted by TWO sites through the bounded
wrapper: the graph arm (`execute-workflow-graph.ts`'s suspended branch) and, since RUFU-1055, the sweep arm
(`publishWipAdmissionHold` in `packages/engine/src/execution/wip-admission-park.ts`, whose emit site lives
INSIDE the publisher itself so no caller can silently discard the recorder's decision again). The wrapper owns a wall-clock bound, never rethrows, and resolves its own store/settings/IR reads inside
that bound — a deferral `catch` may perform at most one await and it must be the wrapper's, because in this
file a throw from that catch converts an explain-wait into a terminal `task:graph-failed` park. A refusal
row never re-samples the pool: a second count would describe a different instant than the refusal it
reports. A seam row pays for exactly one snapshot, and `unknown` beside nulls is treated as an answer —
while a `pause` row, a `hold` row, and every structural-hold sentinel row grow no capacity keys at all,
since keys there would claim a limit was consulted when none was. A static scan
(`capacity-gate-facts-call-site-ratchet.test.ts`) forbids both the
raw compute spelling and any direct await of the facts provider.

Two shipped changes keep the seam snapshot inside its bound (RUFU-946). **Seam rows forward the boundary's
own IR**: the hold→wip seam park carries the run's resolved IR on the in-memory suspension payload, so the
bounded snapshot skips the duplicate workflow-selection/definition store read that measured 2026-11-11 as
the phase eating the entire 750 ms budget on every scheduler-seam deferral; the forwarded IR is an
in-process reference only — the durable continuation keeps carrying `irHash`. **The IR fallback carries its
own sub-budget**: for payloads without the IR (older producers, harnesses) the lazy resolver races a 350 ms
sub-budget inside the compute, and its abandonment is visible as `partial` +
`capacityStallPhase: "ir-resolve"` with the store facts the snapshot still proved, instead of silently
consuming the wrapper's whole budget in front of the store read it sits in front of.

**The sweep arm's row (RUFU-1055).** `publishWipAdmissionHold` emits its own `task:workflow-run-suspended`
row inside the publisher itself, reached only when the recorder reported an accepted episode write
(`auditRowWarranted`), so exactly one row accompanies exactly one accepted episode write and the 15-minute
refresh floor remains the only rate bound (at most four rows an hour per card at any poll cadence). Its
producer discriminator is `nodeId: "hold-release-sweep"` — or the inherited graph node when a graph episode
already owns the signature, because both writers share one episode identity. Its `reason` comes from one
total `Record<TaskWipAdmissionStallCode, WorkflowDeferralReason>`: `downstream-full`,
`move-rejected-or-no-slot`, `column-capacity` and `capacity-rejection-without-facts` map to `capacity`;
`scheduler-seam`, `no-downstream-capacity-column`, `awaiting-planning`, `awaiting-approval`,
`plan-premise-unmet` and `reservation-gate-refused` map to `scheduler-owned-seam`. The capacity block is
built host-free (no store, agents, IR resolver or source provider — only the pass's prefetched IR and
settings snapshot), so it lands on the documented host-free pair `capacityStoreOutcome: "not-required"`
beside the wrapper's own `capacityComputeOutcome`, never the `timed-out` pair RUFU-946 owns. Keys the sweep
never measured are ABSENT, never null-filled: `suspendSource`, `continuationId`, `continuationNodeId`,
`continuationState`, `capacityColumn`, `capacityOccupants` and `capacityAgentGateError` (the sweep has no
graph run, no store rejection triple, and no agent surface), the capacity block itself unless the
full-pool condition held (park code `downstream-full`, all of `poolId`/`occupants`/`limit` measured, and a
real `toColumn`), and `stallPoolId` when no pool was consulted — the sweep omits the key rather than copying
the graph arm's `?? null` spelling. Holder ids follow one precedence rule: `capacityHeldBy` and
`capacityOldestHolderAgeMs` from the classifier first, filled from the accepted episode only where the
classifier left them absent.

Two rules keep the surface honest. **Absence is meaningful**: a non-capacity row carries no capacity block at
all — `pause`, `hold`, and the principal-routing / human-merge sentinels. The sentinel test runs on the
marker's `irHash` and BEFORE the reason test, because the reason is not a safe proxy for the class:
the principal-routing and overlap-wait holds suspend with `reason: "capacity"`, and only the human
merge-delivery barrier suspends with `hold`. Classifying on the reason alone therefore gave the principal
sentinel a `capacityGate: "unknown"` beside a row a `reason=capacity` monitor also counts — the exact
misleading-unknown plus inflated-monitor pair this event exists to delete. Inventing `occupants: 0`
for a branch that never asked a pool would be a fabricated measurement.
**Counts describe the first sample of an ongoing wait**: RUFU-442's notice signature stays
over node, reason, and column boundary only, so a card polling a full pool keeps one row rather than one
row per poll. Folding the fluctuating occupant count into wait identity would restore the flood this event
exists to bound — which is also why `capacityHeldBy` and `capacityOldestHolderAgeMs` stay out of it.

### Dedupe authority moved onto the card (RUFU-393)

RUFU-372 made the row diagnosable; it did not make it *bounded*. A capacity suspension is re-observed on every
dispatch, and until RUFU-393 the only bound was an in-process memo (`noteWorkflowRunSuspended`) that a restart
wipes and that puts nothing on the card — so `SKEN-009` recorded **16 536** refusals for the same
`todo → in-progress` crossing across 2 d 19 h at ~3/minute while its `column`, `status` and `updated_at` never
moved. The row is now gated by a **durable episode** on the card itself
(`sourceMetadata.wipAdmissionStall`, written through key-level `sourceMetadataPatch`), and one accepted episode
write accompanies exactly one audit row, so the two surfaces cannot disagree about how many times a wait has
been reported. A repeated dispatch whose episode is unchanged writes neither.

| key | meaning |
|---|---|
| `stallCode` | The gate that is holding the crossing, from the closed vocabulary: `scheduler-seam`, `column-capacity`, `capacity-rejection-without-facts`, `downstream-full`, `move-rejected-or-no-slot`, `no-downstream-capacity-column`, `awaiting-planning`, `awaiting-approval`, `plan-premise-unmet`, `reservation-gate-refused`. `reservation-gate-refused` (RUFU-1059) arrives from the sweep as the parameterised held reason `reservation-gate-refused:<gateId>`; the park code stays unparameterised and the gate identity rides the episode, never the code (FNXC:WipRefusalAttribution, `packages/engine/src/execution/wip-admission-park.ts`). Present when this row accompanied an accepted episode write. |
| `stallCount` | How many *records* this one wait has produced — the refresh-floor count, not wall-clock passes. |
| `stallFirstAt` | ISO instant of the first refusal in the episode. Age is read here, never from `task.updatedAt` (RUFU-350's trap: naming a card bumps the shared clock). |
| `stallPoolId` | The capacity pool the refusal was measured against, or `null` when no pool was consulted — the same honest-absence rule as the `capacity*` block above. |

**The bound is arithmetic, not intent**: an unchanged episode re-emits at most once per
`WIP_ADMISSION_STALL_REFRESH_FLOOR_MS` (15 minutes), so one card cannot exceed four records an hour no matter
how often the sweep or a dispatch runs, and one hour of per-minute passes produces exactly four rows
(boundaries at t=0, 15, 30, 45 min) — pinned by test, not by comment. None of these four keys enters the notice
signature: `stallCount` increments on every accepted refresh, and RUFU-442's measured failure was a bound whose
key changed each cycle.

**Two identities over one episode, and only one of them may churn (RUFU-1110).** The episode `signature` is the
capacity-boundary identity (`wipAdmissionSignatureFrom`) and it deliberately names no gate and no arm, because it
is what protects `firstAt` — the age of a wait that has not changed (RUFU-442's bound-keyed-on-a-churning-field
defect). The card's History announcement has a second identity: `wip-admission-park:<signature>` for a capacity
refusal, plus `:readiness:<gate>:<arm>` for a readiness one. Keying the announcement on the bare signature alone
lets the first arm to announce hold the dedupe key for the whole wait, so a card that moves `seed-prompt` →
`plan-review-pending` → `approval-gate` announces exactly once and every later, genuinely different condition is
silenced by its first announcer; keying the *episode* on the arm instead would restart the wait's age on every arm
change. The suffix is added for readiness refusals only, so a deploy does not re-announce every card honestly
waiting on a slot — those keep the key they already hold. No new audit key, event, or metadata field joins this
family: the readiness arm and its class reach the operator through the card's episode, its History line, and the
`stallReason` wire row (`readinessReason`, `readinessClass`), never through `run_audit_events`.

The sweep publishes its own arm verdicts onto the same episode (`publishWipAdmissionHold`), which is why the
code list above carries more members than the graph seam alone can observe: `downstream-full` and
`move-rejected-or-no-slot` are measured by `runHoldReleaseSweep` against the real pool and the in-transaction
move, and they arrive under the graph's node id when a graph episode already owns the signature, so one
identity stays one identity whoever measured it last. Arms with no gate to name — `timer-not-elapsed`, and the
`manual` / `external-event` human waits — publish nothing at all.

**`move-rejected-or-no-slot` means the move, and nothing else** (RUFU-758). The sweep forwards the refusal its
release primitive actually returned, so a card refused by its own plan-premise contract records
`plan-premise-unmet` — the plan document was unreadable, malformed, stale, exhausted, or overtaken by the
card's own delivery. It is neither a pool nor a move: the premise door refuses before any slot is requested,
so the pool facts riding the same episode show the lane with room, and those facts are what make the old
capacity reading refutable from the row alone. `move-rejected-or-no-slot` is now the label for a refusal that
carries no code at all — no reservable slot, the in-transaction capacity-exhausted transition, or a live row
that paused or left its column under the move lock.

The mapping from refusal code to gate is total by construction (`Record<WipAdmissionRejection, …>`), because
the alternative is not a wrong label but silence: `publishWipAdmissionHold` returns before writing anything
when it cannot name a gate, so an unmapped refusal would cost the card its badge, its History line and this
row. `plan-premise-unmet` ranks at PARITY with `downstream-full` and `column-capacity`, and that rank is what
keeps the newest refusal winning — the sweep reports a capacity arm or a release refusal per pass, never both,
so a higher rank would keep advertising a plan problem after the plan had been repaired, and a lower one would
let a single earlier `downstream-full` mask a real premise refusal forever. The episode itself is not a run-audit row and
holds no prose: it is card state, and the parked marker is never a refusal (FN-7648's durable refusals stay
confined to `promoteHeldTask` / `releaseHeldByEvent`).

This event stays deliberately outside the curated delivery-pipeline catalogue and documents as prose here.

Still not carried, and the reason this section is not called a solution: **who holds the slots**. Holder
identity is not in the refusal, so the row answers "which gate, how full" but not "which cards occupy it".

### Why the cadence needed a second bound (RUFU-642)

This row counts suspensions, and on 2026-11-16 production work item `2f14204e-f832-4cdc-896e-af5ca60aebad` it
counted honestly. The skeny project held 466 of them, 451 tagged `capacity` and 15 `scheduler-owned-seam`, while
the same board's `workflowWorkItem` transitions showed 16 239 `runnable -> running` and 16 159
`running -> runnable` rows all at `attempt` `0` - a peak of 1 066 rows in a single hour on one `kind: "task"`
continuation at node `parse`. That is the number this event was built to make visible, and it is also the number
that proved a notice bound cannot fix it. RUFU-442 bounded how often a wait may be *restated* on the card - per-wait
episode, 15-minute floor, five records per wait and eight per card per hour - and on the worst card it worked: 449
notices against ~32 300 transition rows. The 72:1 ratio between those two figures is the count of cycles the notice
bound was never meant to stop, because it bounds records, not runs.

So the fix writes no row of its own. The release bound (`settlePlanningContinuationDispatch` stamping a growing
`retryAfter` on a repeated identical wait — 45 s, 90 s, 180 s, then a 6-minute ceiling) changes the *volume this
section reports* rather than adding to it: a stalled item's durable transitions fall from 1500 an hour to the
ladder's saturated 20, and this event's rate falls with them, since one suspension per claim is exactly what
produces one row. Two consequences for anyone querying these rows. A card that is repeating now spends most of an
hour outside the due set, so **a falling `task:workflow-run-suspended` rate on a card that is still stuck is the
fix working, not the stall ending** — read the card's History line (one per 15-minute window, naming the bound) to
tell the two apart. And because the bound never fires on a first occurrence, a single isolated suspension still
looks exactly as it did before: this event has no notion of a rung, and the ladder's state lives only in process
memory as a task-keyed episode, so a restart re-learns the repetition from scratch. The invariant is written up
in `docs/architecture.md` as the no-progress release bound.

Nothing is added to this store: no new mutation type, no new metadata key on `task:workflow-run-suspended`, and no
new audit surface for the bound itself - the only new prose is one card-History line per 15-minute window, which
lives on the card and never in `run_audit_events`. The bound does reuse `runSuspendedNoticeSignature`'s
`[nodeId, reason, "from->to"]` field set as its own wait identity, and that is key-reuse and nothing more: the
notice's own window, caps, and per-card budget are untouched, so `capacity_suspends` stays as readable as the row
above describes it.

## The release sweep that ran out of budget before reaching the card (RUFU-807)

RUFU-807: `task:hold-release-starved` records one armed card that a truncating hold/release pass never
evaluated. It is a different fact from `task:hold-release-declined`, which reports a card the sweep *reached*
and refused for a named reason — so the pair answers "did the scheduler look at me, and if so, what did it
conclude?", which is the question RUFU-805 could not answer. That card sat in `todo` for five hours with its
plan review armed while every pass truncated past it, and each release surface — `fn task promote`,
`fn_task_promote`, the dashboard move, `fn task retry` — answered that its review "is queued for this card
and will run". Only the first half of that sentence was true.

Prevention ships ahead of reporting: the sweep now orders its budget by partition, evaluating armed
(continuation-backed) cards before the rest, so a card whose plan review is already queued is not competing
for budget with cards that merely sit in a `hold` lane. The read behind that partition is membership, not
content — `TaskStore.listActiveTaskContinuationTaskIds`, bounded and folded into the queue-order read that
already ran, because the planner's own admission gate reads the same continuation table and a costlier sweep
lane was measured to collapse first (RUFU-382: 30 min, 45 rows, zero releases). Partitioning is a priority,
not a budget raise: the per-pass wall-clock bound (`SWEEP_BUDGET_MS`, 10 s) is untouched, and the only new
number is `MAX_ARMED_PRIORITY_IDS` (200) — the cap on how many armed cards the front partition may hold,
not a cap on how many cards the pass evaluates.

**What `fairness-advanced` may report changed (RUFU-1296); its name and its spelling did not.** RUFU-1064's
weave of the armed and queued front streams never wove: its turn flip sat in the branch reached only when the
stream whose turn it was had run out, so a successful take left the leader in place and the two partitions
were concatenated leader-first. Alternating the leader therefore only chose *which* partition consumed the
whole pass, and the field's honest zeros were not the passes RUFU-1064 described — they were the ordering
itself. On `proj_9326d74a133b421a` that read `fairness-advanced=0` on 16 of 39 loop-truncated lines while
`fairness-queue=418` never moved. The contract is now enforced at the reach the field runs at: a truncating
pass that reaches two or more cards advances the queue on EVERY such pass and reaches the armed partition on
every such pass; at reach 1 the per-pass lead alternation bounds a queued card's wait to the one pass this
section's "never behind one merely-waiting card" rule already allows. Two legitimate zeros remain and are
named rather than suppressed: a pass that truncates in the preamble built no order to advance through, and a
pass whose reach is one card and whose leader is the armed stream spends that card where this section put it.
The same commit removed the in-budget `queue.clear()`; an in-budget pass now empties the queue by
measurement (`consume` for ids it examined, `prune` for ids that are no longer candidates) instead of by
declaration, so a queue member the pass deliberately skipped keeps the aged position it earned.

Metadata is `taskId`, `column`, the fixed `code` `release-sweep-budget-starved`, `stallCount`,
`unevaluatedCount`, and `oldestDeferredAgeMs` only when the pass could age the deferred tail. The `outcome`
/ `source` / `stallPoolId` block that RUFU-372 added to the *suspend* row is deliberately not replicated:
this pass never reached the card, so it knows no refusal, no gate, and no pool. `target` plus `agentId:
"scheduler"` and a per-card `runId` (`hold-release:starved:<taskId>`) are explicit, because RUFU-430 lost
13 926 rows to a row that could not be found by the usual query.

Cadence is carried by the card, not the process: the episode lives in `sourceMetadata.holdReleaseStarvation`,
written at KEY level through the same discipline as RUFU-393's park, so an unchanged observation re-emits at
most once per 15 minutes and one truncating pass names at most 100 cards — half its own partition budget —
so the diagnostic can never charge more than half the budget it exists to explain (RUFU-871's shape). The
clear is one site for all three lanes the card can leave: any real column change clears the episode at the
core move seam. A Manual Retry clears it as its own first act, alongside RUFU-393's and RUFU-826's markers,
because a fresh budget makes the claim false immediately and an operator who asked for a retry is exactly who
must not keep seeing "not reaching you".

The badge is armed-only by construction: the starved set is the intersection of the truncation tail with the
armed partition, never every held card. Naming all deferred cards would put "the dispatcher is not reaching
me" on every ordinary queue-waiter and kill the signal. And this stall code is deliberately **wedge-silent**
— the card face and the bounded audit row are its surfaces. The wedge discovery path never reaches a
card in a planning lane that writes no `status`/`error`/`pausedReason`, and review-lane delivery revalidation
clears wedges for cards in `hold`-trait lanes, so a wedge would only double-announce in the mailbox a cause
the card already names.

This event stays deliberately outside the curated delivery-pipeline catalogue and documents as prose here.

## Resume-placement coherence diagnostics

RUFU-300: `task:resume-placement-mismatch` records one classified pin/column disagreement observed while an
automatic re-entry decided where to place a run. It exists because the two facts it joins are visible to
nobody else at once: `workflowIrPinColumnId`/`workflowIrPinNodeId` (what the run's pin claims) and
`task.column` (where the card actually is). The measured motivating case, RUFU-292, carried
`workflowIrPinNodeId: "parse"` with `workflowIrPinColumnId: "in-progress"` while sitting `column: "todo"`
for 6 h 33 min — `updatedAt` moving, zero new agent-log lines, and no row, History line, or badge anywhere
recording the contradiction.

Two producers write it, and they are the same seam rather than two opinions: `announceResumePlacement`
on a dispatched graph run (`workflow-graph-executor.ts` / `execute-workflow-graph.ts`), and the
`reconcile-pin-column-coherence` self-healing sweep for a card nobody dispatches — a wedged card emits no
run, so without the sweep the row would exist only for cards that keep getting picked up.

| key | meaning |
|---|---|
| `taskId`, `column` | The card, and its column at the moment of re-entry. |
| `workflowIrPinColumnId`, `workflowIrPinNodeId` | What the pin claims, `null` when that half of the triple is absent — a half-null pin is reported as it is, never guessed at. |
| `placedNodeId` | The node the resolver chose. `null` when the caller keeps its own fallback. |
| `placementSource` | Fixed enum of what justified the placement: `continuation`, `column`, `after-released-gate`, `ledger-progress`, `start`, or `ir-pin` (RUFU-1157: the resolver placed the run AT an outstanding remediation node because entering it was legal). |
| `mismatchKind` | Fixed enum: `pin-at-release-seam`, `pin-ahead-of-column`, or `pin-behind-column`. |
| `outcome` | `awaiting-scheduler-release` for the legal seam park, `announced` for genuine incoherence, `obligation-reported` for an outstanding remediation obligation the placement could not execute (RUFU-1157), or `obligation-honored` for a placement that entered the obligation node (RUFU-1157). |
| `obligationNodeId`, `obligationColumnId`, `obligationGateStepId` | RUFU-1157: the remediation node the obligation names, its column, and its owning gate step. Absent on every row that owes no obligation. |
| `source` | `coherence-sweep`, present only on rows written by the self-healing sweep. |

**A legal park is never an alarm, and that distinction is the event's whole shape.** The KTD-2 refusal
(`workflow-column-boundary.ts`) writes the pin *before* it refuses a `hold → wip` crossing, so
`pin(in-progress) / column(todo)` is the designed signature of a card waiting for the scheduler — the only
mover across that boundary. Such a card reports `pin-at-release-seam` with
`outcome: "awaiting-scheduler-release"` and claims nothing about delivery; only `pin-ahead-of-column` with
no live release reason, and `pin-behind-column`, are incoherence. Without the enum every capacity-bound
card would announce forever and the signal would die the way the pre-RUFU-372 `reason: "capacity"` row did.

Bounding follows the `reconcile-stranded-*` convention: one row per `(card, mismatch signature)` episode,
where the signature is `(kind, pinNodeId, pinColumnId, column, obligation identity)` and carries no growth
counter, so a sustained wedge collapses instead of re-announcing per pass. Marking happens *before* the
emits, so a sink that explodes cannot turn a bounded notice into a flood, and a pass with no sink wired
consumes no episode — the first sink-less pass would otherwise swallow every later real announcement.
Emission is the FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot change
the placement.

RUFU-1157: the resolver gained ONE obligation read at the same authority — `outstandingRemediationObligation`
reads positive evidence only (the gate's latest row is `failed`/`REVISE`, not superseded, not operator-
bypassed) and refuses to treat missing evidence, paused cards, complete-role columns, drifted pins, or
absent gate steps as an obligation. Where entering the obligation node is legal (same column or forward;
never the hold→wip seam, never backward), placement executes it with `source: "ir-pin"` and the row records
`obligation-honored`. Where it is not legal — the measured RUFU-565 shape, a card `in-review` with a live
failed `code-review` row and the IR pinning the `code-review-remediation` node in `in-progress` — the
placement keeps the lane answer byte-identically and records `obligation-reported` with the obligation ids;
the History line names the obligation and its OWNING seam (`code-review-revise-remediation` in
`ENGINE_BACKWARD_MOVE_REASONS`) instead of an ownerless `pin-behind-column` complaint. The lane crossing
the obligation needs belongs to the sanctioned remediation seams, never to resume placement or to the
sweep: both producers stay report-only, and the core transition policy still refuses the review→wip
node-column entry (measured as Measurement A). The event remains ids/fixed enums only — no step-result
content, verdict text, or findings enter the row.

**Neither event may carry step-result content.** No `workflowStepResults` body, verdict text, review
findings, prompt text, blocker sentence, or error string enters the row; the sentence a human reads lives
on the card's History line. It complements `task:workflow-run-suspended` and never duplicates it: that row
says a run suspended and which gate refused, this row says the card's own pin disagrees with its column
and how that disagreement was classified. The companion notice — the bounded
`[workflow-graph] ... resume skipped released gate(s): ...` History line recording that a placement left a
released gate behind — is deliberately task-log only, because a released gate is skipped on nearly every
resume of a planned card and an audit row per skip is the 185-rows-an-hour flood shape.

The event is intentionally outside the curated delivery-pipeline event catalogue; its shape is pinned by
`packages/engine/src/__tests__/pin-column-coherence.test.ts`,
`packages/engine/src/__tests__/resume-placement-after-passed-gate.test.ts`, and the RUFU-1157 pair
`packages/engine/src/__tests__/resume-placement-remediation-obligation.test.ts` /
`packages/engine/src/__tests__/pin-column-coherence-remediation-obligation.test.ts`.

## Planning re-seed ceiling

RUFU-768: `task:planning-reseed-cycle` records one planning escalation for one card, either the cycle
that was granted or the ceiling that stopped it. Metadata is ids/counts/fixed enums only (`taskId`,
`cycles`, `limit`, `outcome` from `re-seeded`/`parked`). Planning transport text, generated spec text,
and error prose never enter the row; the parked card carries its reason as its own task `error` with the
`PLANNING_RESEED_CYCLE_EXHAUSTED:` prefix and a History entry, which is the operator-facing record.
The row exists because the park is the whole point of the fix: without it a stopped card is a plain
`failed` row indistinguishable from any other planning failure. The event is deliberately outside the
curated delivery-pipeline catalogue, following the same precedent as `task:planning-admission-stalled`,
which is why it is documented here as prose rather than as a catalogue table row.

## The task-log append that could not be proven (RUFU-817)

RUFU-817: `task:log-append-not-persisted` records the one arm of `logEntryImpl` where the persisted state
cannot confirm the entry that was just appended: the append resolved, but the hydrated merged History
view does not carry the entry the writer minted (matched on exact timestamp plus action - never on the
outcome, which `appendTaskLogEntries` truncates). The core seam then rejects with the not-persisted
wording before any success-side effect runs, and the CLI prints no success line for the write. Metadata
is the closed set `{ taskId, outcome: "not-persisted", hadRunContext }` under `agentId: "task-log-append"`
and a run id derived from the task and the entry timestamp; entry text, action prose, and error messages
never enter the row. Emission is the FN-9177 bounded core seam on the lost-write arm only, so an absent,
throwing, rejecting, or hanging sink cannot alter the rejection: the throw and its message are identical
in every sink state. The event sits deliberately outside the curated delivery-pipeline catalogue - the
same precedent as `task:planning-reseed-cycle` - because a lost append is a write-honesty diagnostic on
one card, not a delivery-pipeline step, which is why it is documented here as prose rather than as a
catalogue table row.

## Stuck-kill budget charge (RUFU-901)

RUFU-901: `task:stuck-kill-charged` records one stuck-detector kill charging the shared
`stuckKillCount` budget, on every lane. Before this event the executor lane's kills were invisible
in durable state — card GEDA-1092 burned 138 killed sessions over six days with a counter that
stayed 0, because the only writers were the planning-lane increments inside `triage.ts`. Metadata is
ids/counts/fixed enums only (`taskId`, `lane` from `planning`/`execution`, `count`, `limit`,
`source: "stuck-detector"`, `reason` from the detector classification `inactivity`/`loop`/
`no-progress-churn`, `outcome` from `charged`/`charged-and-parked`/`charge-failed`). Error prose,
model identifiers, and step-session keys never enter the row. Emission goes through the FN-9175
bounded seam, so an absent, throwing, or hanging sink cannot alter or delay the kill. The event is
deliberately outside the curated delivery-pipeline catalogue, following the same precedent as
`task:execution-rearmed` and `task:planning-reseed-cycle`, which is why it is documented here as
prose rather than as a catalogue table row. The operator-facing records are the card's History line
(count over limit) and the in-place exhaustion park (`STUCK_LOOP_EXHAUSTED:` error plus the shared
`stuck-loop-exhausted-manual-intervention-required` pause reason, released by any operator Retry).

## The queued marker that named nobody (RUFU-892)

`task:reconcile-unowned-queued-marker` and `task:reconcile-unowned-queued-marker-no-action` record one pass of `reconcileUnownedQueuedMarkers` over the cards stranded on `status: "queued"`: the first row per marker it cleared, the second per card it examined and deliberately left standing. Metadata is a closed set — `taskId`, `column`, `code`, `outcome`, `ageMs`, `thresholdMs` — where `outcome` is `cleared`/`no-action` and `code` answers the one question the row exists to answer, *who owns this card right now*:

- `marker-cleared` — nobody did, so the marker is gone and the card is back in the dispatch pool.
- `not-aged`, `age-unmeasurable` — the row clock says the wait is inside the column's `recovery.stalenessMs`, or cannot be read at all.
- `off-planning-lane` — the card's own workflow does not plan in the column it stands in.
- `receipted`, `pending-overlap-wait`, `dependency-waiting` — a predecessor is named on the row (`blockedBy`, `overlapBlockedBy`) or a durable overlap-wait episode is still pending, so the dependency or file-scope family owns the wait and already says so through its own surfaces.
- `workspace-card`, `executing`, `recovery-scheduled` — the workspace lane, the executor, or a scheduled recovery attempt holds it.
- `triage-claimed`, `capacity-refused` — triage's planning-admission episode is inside its ownership floor, or a withheld hold→WIP crossing sits inside the release sweep's refresh floor, and that sweep is the only lane allowed to make that crossing.
- `raced` — the live row disagreed with the snapshot at write time, so nothing was written.

`ageMs` and `thresholdMs` ride every refusal because together they are the evidence the refusal was made from, and both are measured **before** the pass's own write — RUFU-350's rule that a post-write clock reports the row the write just touched. Refusals dedupe per `(card, code)` for the process lifetime, so a card that keeps refusing for the same reason is one row, not one row per pass, while a card that starts refusing for a *different* reason still announces itself. The refusal sentence, the branch, the worktree path, the marker's provenance and any error text never enter the row: the branch name and the park sentence belong to the card's History line, which is the surface an operator can act on.

The class had **no record at all** before this pass existed, which is the whole reason it was invisible: `status: "queued"` is stamped by six scheduler sites and three executor dispatch gates, and four of those sites stamp it with neither `blockedBy` nor `overlapBlockedBy`. The only code that clears that shape (`clearBlockedStatusOnly`) is reached from the dependency-unblock and overlap-resolution paths, i.e. it fires on the *blocker's* movement — so when no blocker was ever named, nothing was ever going to move. The measured card carried the marker for 42 days with its plan-review row already `passed` and 12 of 13 completed steps intact, while the badge authority deferred on the marker as "a status belongs to whoever wrote it". The pair is what makes both directions of that silence queryable: a pass that ran and found nothing is now distinguishable from a pass that never ran, and a card that stayed queued says which lane is holding it.

Like `task:planning-admission-stalled` and `task:planning-reseed-cycle`, the pair sits deliberately outside the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts` locks table-for-table — a reconciliation pass over a stuck status marker is not a delivery-pipeline step every card passes through — and is declared in both barrels (`@fusion/core`'s `RunAuditMutationType` and the engine's `DatabaseMutationType`) because the emitter reaches the sink through `emitBoundedRunAudit` (FN-9175), so an absent, throwing, or never-settling sink cannot cost a clear or delay the pass reporting it. Registration is startup recovery plus maintenance **batch 2**: batch 1 is catalogued as housekeeping that is safe against a paused board, and this pass hands a card back to the dispatch pool. The placement is pinned structurally by `packages/engine/src/__tests__/self-healing-unowned-queued-marker.test.ts`.

## Planning window outcome accounting

RUFU-1069: `task:planning-window-outcome` records one planning-continuation drain pass over the due window in which the pass examined rows and dispatched none of them. Metadata is counts, ids, and fixed outcome buckets only: `limit`, `examinedCount`, `examinedTaskIds` (capped at 20, order preserved because the order is the rank the store returned), `dispatchedCount`, `capacityDeferredCount`, `claimRefusedCount`, `supersededCount`, `inFlightLeakCount`, `plannerLiveDeferredCount`, `pausedSkipCount`, `approvalSkipCount`, `orphanCount`, `throwCount`, `dueSetTruncated`, `windowHeadTaskId`, `windowHeadItemId`. Error text, card text, prompts, spec text, lease owners, and paths never enter the row; the throw bucket is a count, never a message.

The event exists because the class it describes was uncountable by construction. `admitPlanningContinuation()` returned a `boolean`, and four of its arms returned `true` while doing nothing: an in-memory run key still held for a task whose due row is by definition unleased; a same-slot hand-off whose result was discarded; a shared-capacity or compare-and-set refusal; and a dispatch that threw (the planning-lifecycle advisory-lock grant timeout) and escaped a drain that awaited `deps.dispatch` with no per-item guard. Each of those left the row `runnable`, `retryAfter` NULL and lease NULL, so the next 2 s pass re-read it, refused it again silently, and refused it again forever. Every sibling starvation class in this file already had an event. This one had none, so its cardinality was literally zero.

One record per stalled window, re-emitted at most once per 15 minutes **per accounting instance** (one per runtime and project), matching RUFU-393's stall-record floor: at four rows an hour a sustained starvation stays countable, at one row per pass it would be 43 200 a day for one wedged window. The counts describe that one pass and are not folded into the wait identity, which is why a refresh re-measures rather than accumulates. A window that dispatched anything emits nothing, so the row set answers "how often did planning admission examine work and move none of it?" and nothing else.

The bound is keyed on the **class**, never on the window head. The first cut deduped on `windowHeadItemId`, and that is not a bound: the drain now arms every examined non-dispatch row, so the armed head drops out of the due set and the next pass reads a different `items[0]`. At the shape this card was measured on — 219 due rows, the whole window refusing at the 45 s capacity horizon — a head-keyed floor emitted roughly one row per twenty rows examined, near 880 an hour, which is RUFU-442's defect restated: a bound whose key changes every cycle is no bound. `windowHeadTaskId` and `windowHeadItemId` therefore describe the recorded pass and are metadata only.

The row is attributed to the window head's card (`taskId`, and `target` likewise) because retention reaches a run-audit row only through `task_id`: `pruneOperationalLogsAsync` deletes by task, so a taskless row is immortal and `store:open` had to be given an explicit bounded per-project exception for exactly that reason (RUFU-344). Attribution to the head card is the self-clearing choice — the row is collected with the card it describes — so no new retention exception was added, and a summary that cannot name a head card writes no row at all rather than writing an uncollectable one.

The paired card-side record is one History line per `(card, reason)` written through the store's once-seam with dedupe key `planning-window-outcome:<outcome>`, saying which admission refused this card and how long it is deferred. It writes no column, status, pause or stall field and releases no lease: like the row, it is a record and not a state change. The write is started **detached** while the drain is still walking the window and flushed once at the end of the pass under a single deadline, because `logEntryOnce` opens a transaction and takes the per-task advisory lock: awaited inline it put one store round-trip per examined row inside a pass meant to run every two seconds, so a contended store would have re-created, in the reporting path, the starvation this card removes from the dispatch path (RUFU-453's rule — best-effort telemetry never sits on the owning lane's critical path).

Like `task:planning-admission-stalled` and `task:planning-reseed-cycle`, this event sits deliberately outside the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts` locks table-for-table — a drain pass that dispatched nothing is not a delivery-pipeline step every card is expected to pass through — which is why it is documented as prose. It is declared in the engine's `DatabaseMutationType` because its emitter reaches the sink through `emitBoundedRunAudit` (FN-9175), so an absent, throwing, rejecting, or never-settling sink cannot cost a dispatch or delay the drain that is reporting it.

## Post-merge evidence refusal episode

RUFU-450 adds no new event type: it bounds how often the existing `task:auto-merge-finalize-column-mismatch-no-action`
row is written by the pending-evidence arm of auto-merge finalization. Before this, that arm restated an
unsatisfiable refusal at the poll rate — five rows inside one measured minute for one card that had been waiting
for days — because the only bound was a process-local signature that reset on every engine restart. The refusal is
now a durable episode on the card (`sourceMetadata.postMergeEvidenceRefusal`), keyed by which gate, which evidence
state, and which post-merge gate re-seed refusal produced it, and the audit row is written only on the passes
whose episode write was accepted: an unchanged refusal records at most once per 15 minutes, while any change of
gate, state, or refusal records immediately. The row's metadata is untouched — the same `taskId`, `previousColumn`,
`targetColumn`, `commitSha`, `status`, `blockedBy`, `overlapBlockedBy` and `reason` fields it carried before this
change, one of which (`reason`) is the blocker sentence RUFU-431 already keys its in-process bound on. The episode
adds nothing to the row: the gate id, evidence state, re-seed refusal, and notification outcome live on the card's
History line and in `sourceMetadata`, not in run-audit — which is why bounding this row needed no new event. A second event for the same fault was
deliberately not added: it would split the very count this bound exists to make honest.

Nothing was added to the `DatabaseMutationType` union in `packages/engine/src/util/run-audit.ts` either, and that
union must not be read as the authoritative catalogue — several emitted merge events are absent from it
(`task:auto-merge-finalize-post-merge-gate-unreachable`, `task:merge-unrun-gate-park-repaired`, the
`merge:publish-before-finalize` pair), so a missing entry there is not evidence an event does not exist. What the
union does declare, this change reuses: the refusal's outcome vocabulary is the fixed `PostMergeGateReseedReason`
enum returned by `resumeMissingPostMergeGate` (`gate-not-resumable`, `rerun-budget-exhausted`, `no-post-merge-node`,
`unsupported-store`, `operator-held`, …) paired with the gate's evidence state (`missing` / `not-approved`); the
episode stores both verbatim under `gateId` / `state` / `reseedReason`. The notification word on a History line
comes from `PostMergeEvidenceNoticeOutcome` — `inserted`, `deduped`, `unavailable`, or `not-sent` for an arm that
has no terminal notice to send — and it states what the mailbox actually did rather than implying a hand-off.
`deduped` is the word RUFU-408 added, and it is the reason the History line stopped lying: the collapsed
`delivered` routed a key-suppressed repeat into the "was not sent (this refusal is still retryable)" sentence, so
the card asserted the operator had never been told about a refusal they had already been told about. `deduped`
claims neither a new hand-off nor silence.

The row remains outside the curated delivery-pipeline catalogue, following the same precedent as
`task:planning-reseed-cycle`, because the episode is a record of a wait rather than a step of the delivery
pipeline. Two queries answer the operator's questions now: the row count per card answers "how often did the lane
refuse this card", and `sourceMetadata.postMergeEvidenceRefusal` answers "which refusal, since when, and how many
times" — which the row alone could not, because it carried no wait identity at all. No dashboard surface reads
either the row or the episode; both are read through the store, which is why this section lives here rather than in
`docs/dashboard-guide.md`.

The same pass can now also settle the wait instead of only counting it. When a required post-merge gate has no
report and the delivery surface shows the task ref gone or fully contained in the merge target, the landing durable,
and no producer left that could be dispatched, the gate resolves `not-applicable` with reason `producer-unreachable`
and the card finalizes; the card's History records which gate was released on which git verdict. A refusal that stays terminal (a workspace lane, a
lane with no post-merge node, an exhausted re-run budget, an unsupported store) still notifies the operator once
per six-hour window as before, and now also writes its own History line naming the observation and the mailbox
outcome it actually had.

## Store-open provenance

RUFU-344: `store:open` records one process that opened a `TaskStore`, so a mutation on a shared database can be
attributed to the writer that made it. Metadata is ids/paths only (`pid`, `ppid`, `execPath`, `entry`, `cwd`,
`nodeVersion`) and the row's `target` is the bound project id, or `unscoped` for a layer bound to the legacy default
partition. The emitter sits at the single store-open site — `initImpl` in
`packages/core/src/task-store/lifecycle-ops.ts` — and the promise is **per store open, not once per process**:
`TaskStore.init()` runs its body on every call, so a second open by the same process records a second row, and every
host that opens its own store — engine runtime, dashboard/CLI extension host, desktop, and the PostgreSQL test harness
— is stamped. Connection material (database URL, provider, pool sizing) is deliberately excluded: `entry` and `cwd`
already answer "which process", and run-audit carries no credential or connection string.

The row is deliberately **not** a row in the curated delivery-pipeline catalogue: `run-audit-catalogue.test.ts` locks
that table table-for-table against this document, the catalogue enumerates delivery-pipeline events, and store
provenance is not one — the same precedent as `task:planning-admission-stalled` and `task:planning-reseed-cycle`,
which are likewise documented here as prose. It is also invisible to the task-keyed and agent-keyed reads:
`queryRunAuditEvents` narrows only by `task_id` / `run_id` / `agent_id` / `domain` / `mutation_type` inside a project,
this row's `task_id` is NULL, and its `agent_id` is the synthetic `store` — deliberately not `system`, which already
authenticates real engine-authored mutations — so it surfaces on no card's history and under no real agent's runs.
It is found by mutation type, which is precisely how the writer of a shared-database mutation gets attributed. The
symptom suite asserts that nullability and key set directly.

**Awaited but bounded.** The write is `await`ed through the bounded **outcome** seam (`emitBoundedRunAuditWithOutcome(store, …, { log })`),
never through a direct `recordRunAuditEvent` call. An unawaited write is lost exactly where the event matters most: a
one-shot `fn` CLI invocation opens the store, does its work, and exits, so a void write that has not landed dies with
the process and no later reader can reconstruct it. Awaiting the *unbounded* call would instead make an unreachable
audit store a lifecycle dependency of opening the store, which FN-9175/FN-9177 forbid. The bounded seam resolves both:
absent, synchronously throwing, rejecting, never-settling, and late-settling sinks all let `init()` resolve, and the
rejection reaches the operator as a `phase: "init:store-open-stamp"` warning through the seam's own logger instead of
an unhandled rejection. RUFU-453 chose the outcome variant over the plain void seam for one reason: the void seam is
the one that hands the row to the sink drain, and queueing a row is contradictory with awaiting it — the caller would
be told "recorded" about a row still in memory in the process most likely to vanish. The outcome seam writes directly
and settles before returning, which is what this row's own purpose requires. The behavior is pinned by
`packages/core/src/__tests__/postgres/store-open-provenance.pg.test.ts` and
`packages/core/src/__tests__/excluded-awaited-run-audit-store-sites.test.ts`.

**Retention.** The general rule deletes a run-audit row only through a row that owns it (task → agents → runs →
sessions → continuations → work items → worklogs). A `store:open` row owns nothing, so under that rule alone it is
immortal — one row per store open, i.e. one per `fn` CLI invocation and one per PostgreSQL test-harness boot, forever.
`pruneOperationalLogsAsync` therefore carries a bounded exception for this one mutation type, keyed `storeOpenAuditEvents`
in its per-table result: aged `store:open` rows are deleted for the project the retention pass is bound to, under the
same window every other run-audit retention uses, and never across projects. The project is provable without a task
because the emitting data layer is project-bound (the partition trigger assigns `project_id`); a pass with no bound
project deletes only the `__legacy_unscoped__` partition, which is where a row written by an unbound layer lands, so
such a row is collectable rather than stranded. Rows of any other mutation type with no owning task stay uncapped by
design; this exception is not a general taskless sweep.

## Build provenance at boot

RUFU-359: `build:provenance-stale` records one boot of a Fusion source-workspace installation whose
**loaded artifact file** is older than the `HEAD` of the git checkout that owns it. It exists because a
long-lived deployment otherwise has no way to answer "is the fix I just merged actually running?":
measured on the operator's live install, the deploy worktree's branch sat 5 commits behind `main`, the
running `bin.js` bundle carried no embedded revision, and the 80 MB boot log held no version or age line,
so several open cards reasoned about a defect that was not in the running code. The row is what makes
"this deployment warned" distinguishable from "this deployment is current" without a task, a card, or an
operator reading a terminal.

**Emitted on exactly one verdict.** A boot that measures fresh, measures inside the 60-second build grace,
or cannot resolve `HEAD` writes no row and logs nothing, and an installation that is not owned by a Fusion
source workspace writes nothing at all. The row therefore has no false-positive population: it appears
only when the running bundle is proven stale against a repository that Fusion itself owns. Only the two
long-lived operator surfaces emit it — `fn daemon` and `fn dashboard`. `fn serve` and every one-shot
command emit nothing by design.

Metadata is timestamps/counts only: `bundleMtime` (artifact mtime, ISO), `headSha` (40-hex `HEAD`),
`headTime` (HEAD committer time, ISO), `ageMs` (how much newer HEAD is than the bundle), and
`commitsBehind` (a number, or the literal `"unavailable"` when `rev-list` gave no usable count — never a
misleading `0`). `target` is the artifact's **basename** (`bin.js`), not its path. The row never carries an
absolute filesystem path, a HEAD ref name, git stderr, the rendered warning sentence, or the operator
remedy; those live in the boot log, which is the operator-facing record. `agentId` is the synthetic `boot`
with `runId` `build-provenance`, and `domain` reuses `git` — the verdict is computed entirely from git
plumbing (`rev-parse`, `log`, `rev-list`) and every existing `domain: "git"` query is `taskId`-scoped, so a
taskless boot row cannot be pulled into an existing surface. `verification:resource-bound-engaged` is the
precedent for a reused domain plus a synthetic agent/run pair rather than a widened `RunAuditDomain`, which
stays a closed four-member set.

The row is deliberately **not** a row in the curated delivery-pipeline catalogue: `run-audit-catalogue.test.ts`
locks that table table-for-table against this document, the catalogue enumerates delivery-pipeline events,
and boot provenance is not one — the same precedent as `store:open`, `task:planning-admission-stalled`, and
`task:planning-reseed-cycle`. Like them it is found by mutation type.

**Ownership is the false-positive defence.** Before any subprocess exists, the probe requires
`pnpm-workspace.yaml` plus a root `package.json` named `fusion-workspace`, and then requires
`git rev-parse --show-toplevel` to resolve to that same root or a directory inside it. A published
`@runfusion/fusion` installed under a host project's `node_modules` therefore answers `unknown` with
**zero** git invocations and zero stat calls, so a user who commits to their own repository can never
receive "your Fusion build is stale" measured against *their* `HEAD`, and a vendored Fusion checkout
inside an unrelated repository cannot trigger it either. The zero-git-call and zero-row guarantees for that
shape are asserted in `packages/core/src/__tests__/build-provenance.test.ts`, including fixtures that build
the packaged-install and vendored trees on disk rather than mocking the filesystem.

**Bounded and retention-honest.** Emission goes through the FN-9177 bounded seam (`emitBoundedRunAudit`),
never a direct `recordRunAuditEvent` call, so an absent, throwing, rejecting, or hanging audit store cannot
change the boot verdict, delay startup, or lose the operator's log line. The row is taskless and keeps the
general retention rule (collect only through an owning task), so it persists beyond the retention window
like other taskless rows; its volume is bounded by how often a proven-stale owned installation boots, and
because staleness ends at the next rebuild the population is self-limiting. If it ever needs pruning,
the `storeOpenAuditEvents` branch in `pruneOperationalLogsAsync` is the shape to copy.

## The isolation-mode refusal a boot used to swallow (RUFU-595)

`project:isolation-mode-refused` records one engine start of a project stored as `child-process` on a host that
the engine then measures as unable to run it. `central.projects.isolation_mode` accepts the value on every
surface — the dashboard POST, the dashboard PATCH, `fn project add --isolation`, a direct `UPDATE` — but a
`ChildProcessRuntime` is constructed only inside `HybridExecutor`, so measured on production the whole
four-surface handshake produced **nothing**: a mode flip, a restart, no worker process, no log line, no error.
The row plus its paired `runtimeLog.warn` is the evidence that replaced that silence, and it is deliberately
outside the curated delivery-pipeline catalogue (it is a boot-time host-capability advisory, not a stage
verdict), which is why it appears here as prose and has no table row — `run-audit-catalogue.test.ts` locks that
table table-for-table.

**The host condition is asked, not assumed.** The stored mode records what an operator requested, which is not
evidence about the running process, so the start calls `shouldUseHybridExecutor()` — the same predicate
`serve.ts`, `daemon.ts` and `dashboard.ts` consult before constructing an executor — and emits nothing when that
predicate reports `enabled`, because on such a host `ProjectManager.addRuntime()` is building exactly that
project's `ChildProcessRuntime` while the sentence would be spoken. A row that could be false would be worse than
no row: this event is the class's only queryable evidence, and a false write makes "not applied"
indistinguishable from "applied". A probe that rejects, throws, or never settles resolves to `enabled: false`
under `ISOLATION_CAPABILITY_PROBE_TIMEOUT_MS` — the direction the gate's own `central-unavailable` arm already
takes — so an unanswered question costs a conservative row rather than a return to silence. Metadata is
`{ projectId, projectName, requestedIsolationMode: "child-process", effectiveIsolationMode: "in-process", reason:
"host-cannot-honor-child-process" }`: ids and fixed enums only, never the gate's reason token, paths, or error
text. `in-process`, `null`, absent, and unrecognized modes emit nothing at all, and a reconciliation tick that
reuses a cached engine emits nothing — only an actual start counts. Emission is the FN-9175 bounded seam, so
telemetry can neither gate a boot nor duplicate a start, and the row is taskless, collecting through retention
only like the other boot advisories above. The HTTP siblings that share its sentence are not run-audit rows at
all: they answer `503` with the gate's own reason token as `gateReason`, so a refusal states which condition
produced it. Shape is pinned by `packages/engine/src/__tests__/project-engine-manager.test.ts` and the two
`packages/dashboard/src/__tests__/routes-project-*-isolation*.test.ts` suites.

## The sink drain: how a best-effort row is queued, counted, and spilled (RUFU-453)

Measured 2026-09-30 21:35Z on production: 1332 `[run-audit] timed out recording` lines in the last 20 MB of the
redeploy log, and RUFU-451's `task:reconcile-workspace-partial-land-no-action` proof row had never been written even
though the sweep demonstrably ran. The seam kept its contract exactly — nothing blocked, nothing failed — and the
evidence disappeared with no counter and no surface. The cause was never query time: a standalone audit insert costs
about 1.3 ms (measured p50 on an idle pool, p95 1.68 ms), but it has to check out one of the runtime-pool
connections (the ceiling is `DEFAULT_POOL_MAX = 10` today — read the live value from `resolvePoolMax()` in
`packages/core/src/postgres/connection.ts` or the `fusion_postgres_pool_max` gauge, never from this sentence; it
was 3 when this incident was measured and RUFU-483 raised the default), and under ordinary engine load the wait for
a slot beats the 2 s emit bound. One test
measured that wait directly: with every slot held by a 2 s `pg_sleep`, an audit insert took 1993 ms — the timer was
never racing a slow write, it was racing a queue for a connection.

The fix sits **below** the sink, so the seam's rule ("no retry, backoff, or queueing") stays literally true at the
seam: `emitBoundedRunAudit` hands the row to a per-store drain and returns. `packages/core/src/run-audit/audit-sink-writer.ts`
coalesces a 25 ms window into one batched insert of up to 50 rows (measured 8.1x the throughput of single-row writes
and 50x fewer pool check-outs per row — the second number is what relieves a small pool), keeps at most 1000 rows in
memory, runs one drain at a time, and reports a write that passes 2 s without ever abandoning it. Queue overflow
spills the **newest** row rather than growing without bound. The row's primary key is assigned at submit, so a
spilled-then-replayed row collides with `(project_id, id)` instead of duplicating. The pool size is deliberately
unchanged: contention, not capacity, was the binding constraint, and raising it multiplies per-store connections in
embedded multi-project hosts without removing the queue.

**Every accepted row is accounted, and there is no `dropped` counter.** The vocabulary is `accepted`, `coalesced`,
`written`, `batches`, `batchFailures`, `queueDepth`, `queuePeak`, `timedOut`, `lateRecorded`, `slowWrites`,
`maxLatencyMs`, `spilledToDeadLetter`, `deadLetterSuppressed`, and `pid`. `timedOut` means a write still in flight
past the bound, and `lateRecorded` counts the ones that then actually landed — that pair is the incident's shape made
queryable, because the old warn line asserted a loss that usually had not happened. A row can legitimately be counted
in BOTH `spilledToDeadLetter` and `lateRecorded`: a write that ran out the clock was spilled so the operator could
see it, then landed anyway, and the `(project_id, id)` `ON CONFLICT DO NOTHING` makes that late insert a no-op.
The accounting identity is `written + spilledToDeadLetter + deadLetterSuppressed <= accepted`. Any deficit is the
shortfall that the terminal line prints as `queued=`; a non-zero shortfall is a loss signal, never a normal steady
state. `lateRecorded` is not a fourth terminal bucket: a slow write that landed on its own is credited in both
`written` and `lateRecorded`, while a shutdown-claimed batch that landed is credited in `lateRecorded` and
`spilledToDeadLetter` but never `written`. Therefore `lateRecorded` must not be added to either counter as though
it were disjoint, and `written + lateRecorded` is not a valid landed-row identity on this code.

**Shutdown writes before it spills (RUFU-1093, bounded as one cycle by RUFU-1188).** A one-shot `fn task comment` /
`fn task steer` emits its audit row and then closes the store a few hundred microseconds later, still inside the 25 ms
coalescing window. The original drain treated that as a loss: `stop()` saw a non-empty queue and spilled it under
`shutdown-drain` WITHOUT ever issuing the insert, so the row the operator was told was recorded never reached
`run_audit_events` — 501 such rows sat in one host's dead-letter file, a whole process-lifetime of comment delivery
proof written zero times. Now `stop()` gives still-queued rows a bounded write before it spills, but the write slice
is ONE deadline for the whole cycle: an in-flight drain's remaining wait plus every subsequent batch draws from the
same remaining budget, and no insert is issued after that deadline expires. The spill reserve
(`RUN_AUDIT_SINK_SHUTDOWN_SPILL_RESERVE_MS`, 500 ms) is enforced as a ceiling on the appends inside it, including an
append that never settles. A batch already mid-write when shutdown fires is claimed rather than re-issued — shutdown
credits only `lateRecorded` for it and never sends a second insert. Rows the ceiling cannot name stay countable, so
the terminal line prints a non-zero `queued=` with `status=LOSSY` instead of a clean line over a hidden leftover;
`flush()` on a stopped writer returns at once. Naming the tail costs one `mkdir` plus one `appendFile` per row, so a
very large tail may not fit the reserve; this guarantee is that such a tail is REPORTED, not silently absorbed.
Raising that naming capacity would require a batched backup append in `run-audit-dead-letter.ts`, which this card
deliberately does not own. After accounting, the writer prints a terminal line once with the fields `accepted`,
`written`, `batches`, `queued`, `timedOut`, `late`, `spilled`, `suppressed`, `identityRepaired`, `rowRejected`,
`status`, and `reason` — bypassing the mid-flight summary throttle, because that throttled snapshot was otherwise
the last line a one-shot process ever emitted and it always read `spilled=0`. `reason=close` names the writer's own
`stop()` line; when the host abandons the drain (the sink-host deadline wins the race), the fallback names
`reason=shutdown-deadline` instead, so a card never leaves both the row and the accounting unattributed. "shutdown
never fails because telemetry could not be flushed" still holds: the drain is bounded and never throws.

**The backup lives where PostgreSQL cannot reach it.** A refused batch is retried once and then appended as JSONL to
`<rootDir>/.fusion/logs/run-audit-dead-letter.jsonl` - one line per row because every `fn` process on the host
appends to the same file - under a byte cap (8 MB by default, `FUSION_RUN_AUDIT_DEAD_LETTER_MAX_BYTES`, measured
against the file's existing size so a shared cap stays shared). The `run_id` a spill carries is the capped value
(RUFU-881, [The run-id length cap](#the-run-id-length-cap-what-a-read-may-return-what-a-write-may-store-rufu-881)):
the drain shapes the row before it can be spilled, so the durable copy holds the same identifier the table would
have, and because a spill file outlives the build that wrote it, `readRunAuditDeadLetter()` bounds each id again
on the way back out - a row from an older build cannot smuggle an uncapped id into `?rows=N` or into the replay
insert. A byte-level failure is counted as `writeFailures`,
never thrown. Replay runs once at writer construction and is otherwise an explicit operator action
(`TaskStore.replayRunAuditSinkDeadLetter()`). It considers at most `RUN_AUDIT_DEAD_LETTER_REPLAY_ROW_MAX` rows per
pass, offers them in `RUN_AUDIT_DEAD_LETTER_REPLAY_BATCH_MAX`-row batches, and removes a line only when the insert
resolved for it — a resolved batch means every row it offered is now in the table, newly landed or a no-op against
the `(project_id, id)` conflict target, which is the durability proof the removal waits for. Anything the pass did
not account for is written back **verbatim** from the bytes that were on disk at rename time, so a sibling that
appended mid-pass keeps its line. What a clean pass used to do — archive by rename only when nothing at all was
retained — is now: rename aside whenever the pass settled anything, then rebuild the canonical file from the
remainder with an O_EXCL create that **refuses** to truncate a file a sibling created (`rewriteRefused`).

**A row the schema can never accept is quarantined, not retried forever (RUFU-969 / RUFU-963).**
`project.run_audit_events` declares `agent_id`, `run_id`, `domain`, `mutation_type`, and `target` NOT NULL, so a
spilled row lacking one of them is permanently uninsertable — and 2 348 of the 3 568 rows in the live spill file
(66 %) carried no `runId`. Retrying them was the defect: every batch threw, `retained === considered` held, the pass
warned "recovered nothing" on every boot and every `fn` invocation, and the file never shrank. So the class is now
identified from the row's own columns **before** any INSERT (`classifyRunAuditDeadLetterRow`), set aside verbatim in
`<rootDir>/.fusion/logs/run-audit-dead-letter.jsonl.quarantine.jsonl` under its own byte cap, and counted per code in
the replay result (`quarantined`, `quarantinePath`, `quarantineCodes`: `missing-agent-id` | `missing-run-id` |
`missing-column` | `constraint-violation`). The disposition vocabulary per pass is therefore `replayed` (rows the
insert reported newly landed) + rows durable-but-already-present + `quarantined` + `retained` = `considered`, with
`malformed` counted separately for lines that never parsed. Nothing is deleted to shorten a queue, and no quarantine
row is ever re-offered — which is what lets a poison-only file reach an empty canonical file instead of looping.
A refusal that is not about the row (a transport failure or a missing relation, classified from the Postgres error
code, never from prose) stops the per-row degrade after one probe, so a down database costs one extra check-out per
batch rather than fifty against a pool whose ceiling is single digits.

**What the seam still refuses to do.** `emitBoundedRunAuditWithOutcome` keeps writing directly and awaiting, because
its callers branch on whether the row landed — `recorded` must keep meaning "settled", not "queued". The same rule
moved one emit site the other way: `store:open` is now emitted through `emitBoundedRunAuditWithOutcome`, since a row
whose entire purpose is to be durable before a one-shot CLI exits contradicts its own `await` if it is queued.
`recordRunAuditEvent`, `recordRunAuditEventBackend`, and `recordRunAuditEventWithinTransaction` are untouched.
`FUSION_RUN_AUDIT_BUFFERED=0` is the kill switch and restores the direct bounded write. `store.close()` drains under
its own 2 s deadline before the connections go away.

**The consequence for readers, stated plainly:** an accepted emit is not yet a durable row. Any reader that counts
rows a producer in the same process just emitted — a spec asserting on a sweep's audit, or an operator refreshing a
surface a heartbeat wrote a frame earlier — takes the drain's bounded hand-off first
(`TaskStore.flushRunAuditSink({ timeoutMs? })`). That hand-off is what makes "what did this pass record?" a question
with an answer instead of a race against a 25 ms window; the shared PostgreSQL harness drains in `afterEach` so a
previous test's still-queued telemetry cannot land inside the next test's freshly wiped database.

The operator surface is `GET /api/diagnostics/run-audit-sink` (see
[Run-audit sink diagnostics](diagnostics.md#run-audit-sink-diagnostics-get-apidiagnosticsrun-audit-sink)), which
reports the daemon's own queue with its `pid` — every process owns its writer, so per-process numbers are never a
cluster total — plus the backup file's path, bytes, and row count. `available: false` beside `buffered` distinguishes
"switched off or not durable" from "nothing queued", and reading the rows themselves is an explicit `?rows=1`.

Bounds are env-tunable for a host whose pool is genuinely different (`FUSION_RUN_AUDIT_SINK_QUEUE_MAX`,
`FUSION_RUN_AUDIT_SINK_BATCH_MAX`, `FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS`,
`FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS`). Pinned by `packages/core/src/__tests__/audit-sink-writer.test.ts`,
`packages/core/src/__tests__/run-audit-sink-host.test.ts`, `packages/core/src/__tests__/run-audit-dead-letter.test.ts`,
and the symptom fixtures `packages/core/src/__tests__/postgres/run-audit-sink-saturation.pg.test.ts`, which saturates
a real runtime pool and proves `workflowWorkItem:reconcile-stranded-no-action` survives both the drain and a
spill-plus-replay into the real table, and `packages/core/src/__tests__/postgres/run-audit-sink-shutdown.pg.test.ts`,
which closes a real store over both CLI comment-delivery shapes and proves the drain WRITES them to `run_audit_events`
rather than spilling them. The end-to-end exit path is covered at the CLI layer in
`packages/cli/src/commands/__tests__/task.test.ts` for both `fn task comment` and `fn task steer`.

### One aggregated `audit sink degraded` signal per window (RUFU-576)

The drain fixed the write path, but the **log** still flooded: the operator's report was 2 677
`[run-audit] timed out recording` lines in one window spread across seven event types, plus separate `failed to
record` lines. Three shapes produced that: the awaited lane (`emitBoundedRunAuditWithOutcome`) printed one warn per
event with no throttle at all (both the core and engine mirrors, three sites each); the seam's two hand-off notices
were throttled *per mutation type*, so seven event types meant seven allowances per minute; and only the drain writer
owned a single shared throttle. No signal answered "how bad was the last minute?" in one line.

`packages/core/src/run-audit/sink-health-window.ts` is now that line. It is a process-wide windowed aggregator: the
six awaited-lane warn sites (core and engine mirrors), the seam's two hand-off notices, and the writer's own
notice channel all fold into ONE window of `SINK_HEALTH_WINDOW_MS` (60 s, matching the two intervals it replaced),
and each window emits at most one line, reported at the window's FIRST degradation event:

```
[run-audit] audit sink degraded stalled=<n> failed=<n> queued=<n> worstLatencyMs=<n>
```

The counts in a summary are the counts known at its onset: the line fires the instant the window's first
degradation arrives, so an isolated degradation - the awaited lane's one-shot `store:open` stamp in a
short-lived `fn` CLI, for example - is reported without waiting out the window and without depending on a
shutdown flush. Sustained volume is read from the writer's own cumulative accounting lines (`sink
accepted=...`, the exit line, `/api/diagnostics/run-audit-sink`); the aggregate is the degraded-family
signal, not the volume census.

Three contracts, all load-bearing:

- **LOG-ONLY.** The aggregate is never written as a `run_audit_events` row. A degraded sink reporting its own
  failure through the same sink would be a second write path through the thing that is slow, and would make the
  signal a source of the load it reports.
- **COUNTS AND LATENCY ONLY.** No mutation type, no target, no error text, no payload — the FN-9175 metadata
  discipline applied to the log line itself. The per-event detail (which names the mutation type) is demoted to
  debug below the aggregate and may never return at warn: the original `timed out recording` / `failed to record`
  sentences are byte-stable on their first emission but travel at debug, and the saturation fixture pins that they
  are absent from the warn channel.
- **ONE SUMMARY PER WINDOW, REPORTED AT THE WINDOW'S FIRST EVENT, AND SILENCE IS THE RECOVERY.** A window opens on
  its first degradation event and emits its single summary immediately; every later event in the same window
  counts silently, and an elapsed window is dropped at the next event's roll-over WITHOUT a second summary
  because it already reported. A quiet period emits nothing and the absence of the line IS the recovery
  signal. There is deliberately no separate "clean window" note — a health claim from traffic this module
  never observes would be noise. The counts fold into what the writer already accounts: `stalled` is a write that
  gave up before settling but may still land (the 2 s bounds), `failed` is a refusal or rejection, `queued` is the
  backpressure moment (hand-off found the drain queue at or past half its ceiling). Nothing is silently dropped:
  every counted degradation is a row the writer already accounts as accepted, written, timed out, late-recorded, or
  spilled.

The window lives in core and is consumed by the engine exactly the way `submitRunAuditToSinkWriter` is — exported
from both `packages/core/src/index.ts` and `index.gate.ts` (barrel parity is mandatory and pinned by
`gate-barrel-run-audit-parity.test.ts`). It exposes `record()`, an explicit force-report `flush()` that no
production path calls today (the onset report is what keeps an isolated degradation from going unreported),
and a test-only `reset()` so no test inherits another's window.

**The emit, write, and batch budgets are unchanged.** `RUN_AUDIT_EMIT_TIMEOUT_MS`,
`CORE_RUN_AUDIT_EMIT_TIMEOUT_MS`, and `RUN_AUDIT_SINK_WRITE_BOUND_MS` all remain 2 000 ms, and
`RUN_AUDIT_SINK_BATCH_MAX` / `RUN_AUDIT_SINK_FLUSH_WINDOW_MS` are untouched; the operator ruled raising or
lowering any of them out of contract, and the aggregate exists precisely so nobody reaches for that knob. The
measured cause of the residual stall, the decision table, and the rejected remedies (batch self-cancel, new index)
are recorded in
[docs/solutions/reliability/run-audit-sink-timeout-and-bloat.md](solutions/reliability/run-audit-sink-timeout-and-bloat.md).

## The run-id length cap: what a read may return, what a write may store (RUFU-881)

An FN-8869 workflow-container instance-id accretion episode (2026-08-08) wrote 17,833 rows whose
`run_audit_events.run_id` is 1,025-82,889 characters. Measured on the 2,946,607-row developer database that
holds them, those rows carried 693,822,377 of the column's 808,462,553 characters. The intake counted 18,217
rows for the same episode by matching the accretion *pattern* in the id (`(#[0-9]+:[a-z-]+){3,}`) rather than
its length, so it is slightly larger than the over-cap population at a 1,024-character cap; the two numbers
describe one episode counted two ways, and the length-based count is the one this section's guarantees bound.
The read of that column is what turned a telemetry row into an availability defect: a heap snapshot taken after
one audit read held 0.92 GiB of retained run-id strings (7,557 nodes at 0.462 GiB plus 7,556 at 0.462 GiB),
and a second snapshot showed them gone - a single read's allocation, not a leak.

One code-owned constant, `RUN_AUDIT_RUN_ID_MAX_CHARS` (1024 code points, in
[`packages/core/src/run-audit/run-id-cap.ts`](../packages/core/src/run-audit/run-id-cap.ts)), is the single
answer to "how long can a run id be", and it is enforced in three independent places so no one of them has to
be correct for the guarantee to hold:

- **Reads** project the column in SQL - `left(run_id, cap)` plus a `char_length(run_id) > cap` companion flag -
  in `projectRunAuditEventColumns()`, which is the only projection any run-audit SELECT uses. Truncating in the
  backend is the point: a route-level slice or a JS map happens after the bytes crossed the socket and after V8
  allocated the string, which is exactly where the incident's allocation was. `runIdTruncated` is out-of-band,
  so the returned string stays exactly the stored head prefix and an in-band ellipsis can never corrupt a
  comparison. The saving is the socket and the reader's heap, not the disk read: an over-threshold value lives
  in its TOAST relation and `left()` still detoasts it to compute the prefix.
- **Writes** normalise before the row is assembled, at every seam that can name the column
  (`recordRunAuditEventWithinTransaction`, `insertRunAuditEventsBatched`, the sink drain's own shaping, the
  merge-coordination direct insert) plus the dead-letter spill, which is a durable copy read back later.
- **History** is brought under the cap by `store.neutralizeOverlongRunAuditRunIds()`. Shortening is lossless
  about the one question an audit row exists to answer: a shortened row gains `metadata.runIdChars` (the
  original code-point count) and `metadata.runIdFingerprint` (the first 16 hex characters of its SHA-256), so
  "which run was this?" survives its own tail being cut, and the keys stay absent on a row that fit - the only
  reading in which they mean anything.

**The two arms cost different amounts, deliberately.** The maintenance arm is registered in batch 1, runs at
most once per `RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS`, and always bounds its candidate set by `timestamp` - the
one indexed column (`idxRunAuditEventsTimestamp`). Measured on the real 2,946,607-row table, the windowed
candidate statement is an `Index Scan` whose Index Cond is the floor (cost 16,812); the same statement with the
window removed keeps the node name but loses the Index Cond, so every index row is filter-checked (cost 607,010,
36x). Batch width changes neither plan; it exists to bound rows per transaction. The historical tail is reached
only by the open-window arm, which `fn db neutralize-run-ids --yes` invokes explicitly — one bounded pass per
invocation, finite (it terminates on a zero pass), with the 5,000-row per-pass budget owned by core. It is
registered nowhere on a cadence, and no scheduler or startup path will register it: write normalisation makes
a new over-long row impossible and a recurring whole-table search therefore buys no discovery while costing a
TOAST-fetching scan. Running the command repeatedly converges; when nothing is left it reports the project
drained.

**What the measurement corrected, because the lesson is the durable part.** The cap was first set to 512 by
enumerating every run-id *template* in `packages/{engine,core}/src` and instantiating each with its widest
realistic parameters, which concluded "max 117 characters, zero producers exceed 512". That method cannot see
what a loop puts inside an id. Grouping the real column by the id's first `:` segment instead measures every
shape a lane has actually emitted, and `overlap-acquisition-park`'s run id reaches **756 characters** - live,
not historical - because `episodeKey()` joins every overlapping episode hash into the key. A template read
shows a shape; only the column holds the truth about a producer whose length is a function of its input.

**Two consequences an operator needs to know.** `runId` remains an exact-match filter on the stored column, so
once a row is neutralised a query for its original long id stops matching it; filter by `taskId`, timestamp
range, or `metadata.runIdFingerprint` instead. And the rewrite that `fn db neutralize-run-ids --yes` performs
leaves dead tuples - 380,760 of them after the pass that cleared the developer database's 17,833 over-cap
rows, with `pg_relation_size` going 1,366 MB to 1,394 MB - so the column loses 83.6 % of its text while the
table gains no free space until you run `VACUUM`. Physical shrink (`VACUUM`) remains the operator's separate
decision; this command never runs one.

This event family is deliberately outside the curated delivery-pipeline catalogue above (it adds no event
name); the parity test stays table-for-table. Pinned by
`packages/core/src/__tests__/run-audit-run-id-cap.test.ts` (the cap, code-point counting, the at-boundary case),
`packages/core/src/__tests__/postgres/run-audit-run-id-cap.pg.test.ts` (what the COLUMN holds, the projection,
the arm separation, convergence, and a budget stop reported as a budget stop), and
`packages/core/src/__tests__/run-audit-read-surface-ratchet.test.ts`, which closes the set of files allowed to
hold a SELECT over the table and refuses a raw-SQL read of `run_id` that does not bound itself with the same
constant - because the regression here is not a wrong projection, it is a second SELECT written three files
away.

## The non-null identity invariant: every insert guarantees a run id (RUFU-765)

`run_audit_events` declares five NOT NULL columns with no defaults - `agent_id`, `run_id`, `domain`,
`mutation_type`, `target` - and PostgreSQL rejects a row missing any of them with
`null value in column "run_id" ... violates not-null constraint`. On rtm3 (image `33118e21a`,
2026-10-21) that rejection reached the container log through the `[startup-factory]` lane, which is
embedded-PostgreSQL stderr forwarding (`startup-factory.ts` `onError`) and NOT evidence about which lane
emitted the row: the real defect was a class. Three layers now close it, and each names what it owns:

- **The emitter supplies the identity, and the compiler enforces it.** Both bounded seams
  (`packages/core/src/run-audit/emit-bounded-run-audit.ts` and
  `packages/engine/src/util/emit-bounded-run-audit.ts`) dropped their loose union arm
  (`RunAuditEventInput | { mutationType: string; [key: string]: unknown }`) and the dead
  `as RunAuditEventInput` casts: every event is now a full `RunAuditEventInput`, so an emitter that omits
  `agentId`, `runId`, `domain`, `mutationType`, or `target` is named by the compiler at its own call site.
  The engine seam pins this with two `@ts-expect-error` compile-time directives beside the RUFU-430 domain
  directive - one for the forbidden domain value, one for an event without `runId` - so re-widening the type
  makes a directive unused and fails `pnpm typecheck`. An incomplete event is an emitter bug, fixed at the
  emitter; that layer is now compile-enforced.
- **The statements guarantee non-null, whatever the caller.** A module-local
  `normalizeRunAuditRequiredColumns` in `packages/core/src/postgres/data-layer.ts` runs at BOTH audit
  inserts - the transaction-paired funnel (`recordRunAuditEventWithinTransaction`) and the batched
  statement (`insertRunAuditEventsBatched`, per row) - and repairs a missing, empty, or whitespace-only
  `runId` with `RUN_AUDIT_UNATTRIBUTED_RUN_ID`, an absent `agentId` with `RUN_AUDIT_UNATTRIBUTED_AGENT_ID`,
  and an absent `domain` with `RUN_AUDIT_UNSPECIFIED_DOMAIN`, reusing the constants RUFU-969 exports from
  `audit-sink-writer.ts` (never redefining the literals, never inventing a third sentinel convention). This
  is what covers the lanes the compiler cannot see: the awaited funnel behind
  `emitBoundedRunAuditWithOutcome`, the outcome lane, hosts running with the buffered-write kill switch
  (`FUSION_RUN_AUDIT_BUFFERED=0`) or without a durable backend, the dead-letter replay's direct batch calls,
  and any future caller. A supplied value is never rewritten, an over-cap id still truncates per RUFU-881
  (normalization composes AFTER the cap), a row's `id` is never rewritten (it is the `(project_id, id)`
  idempotency key), and normalization never throws: an audit write inside a transaction shares its caller's
  transaction and a throw would roll back an unrelated lifecycle mutation (FN-9175 doctrine).
  The third raw insert site - the merge-queue values objects in
  `packages/core/src/task-store/async/async-merge-coordination.ts` - pins all five required columns as
  literals (`runId: "unknown"`) under an FNXC note pointing at the funnel rule. A static insert-site
  ratchet (`packages/core/src/__tests__/run-audit-insert-site-ratchet.test.ts`) refuses a fourth insert
  appearing unguarded.
- **The buffered drain degrades per row.** RUFU-969's submit-time repair (the default lane for best-effort
  emits) and its per-row replay quarantine stay exactly as landed; this section adds nothing to them.

**Sentinel conventions, and how an operator queries them.** Two placeholder vocabularies coexist and mean
different things: `"unknown"` is RUFU-881's absent-run-id placeholder (the pre-existing convention the raw
merge-queue inserts pin), while `"unattributed"` / `"domain-unspecified"` are RUFU-969's unattributed
sentinels. RUFU-765 reuses the RUFU-969 sentinels at the statements so both lanes store byte-identical
values for the same condition:

```sql
-- rows repaired by the statements or the submit-time drain:
SELECT mutation_type, count(*) FROM run_audit_events
 WHERE run_id = 'unattributed' GROUP BY mutation_type;
-- rows carrying the older RUFU-881 absent placeholder:
SELECT mutation_type, count(*) FROM run_audit_events
 WHERE run_id = 'unknown' GROUP BY mutation_type;
```

Any surviving row under either sentinel names a mutation type whose emitter should be supplying a real
identity. The developer-visible signal is a throttled warn at the shared sink hand-off keyed
`incomplete-identity:<mutationType>`, naming the missing fields, firing before the hand-off so a dynamic-shape
omission is visible on the buffered lane instead of failing silently inside the drain later.

**The NOT NULL constraint is intentionally NOT relaxed.** No default was added to any of the five columns,
no migration touches the table, and `task_id` stays the only nullable column and is never synthesized.
`mutationType` and `target` remain the emitter's responsibility end to end: the narrowed seam makes them
compile-required, the buffered lane isolates their absence (`rowRejected`), and the awaited funnel keeps
failing loudly on their absence rather than fabricating a target.

Pinned by `packages/core/src/__tests__/postgres/run-audit-required-columns.pg.test.ts` (Cases A-F: awaited
funnel repair, sibling columns, no rewrite of healthy rows, the buffered-lane regression control, batch
collateral, and the replay shape), the insert-site ratchet above, and both bounded-seam test files. This
section adds no event name; the curated catalogue table stays unchanged in both directions.

## Launch refusals: the port promise and the database engine claim (RUFU-1166)

Two startup facts used to be unqueryable because neither produced a row: a boot that could not have the port
it was told to use, and a boot that started a second set of engine lanes against a database another process
already owned. Both looked healthy — the first rebound to a random port while `/api/health` answered ok, the
second ran a duplicate scheduler/triage/executor/merge fleet that no port or health check reveals. The four
rows below are declared in `@fusion/core`'s `RunAuditMutationType` and documented here as prose, deliberately
OUTSIDE the curated delivery-pipeline catalogue (the same exclusion RUFU-462's `runtime:heap-ceiling` and
RUFU-279's `memory:*` trio carry): a launch refusal is not a delivery-pipeline step.

- `dashboard:explicit-port-refused` — a launch that asked for a fixed port by name (`--port`, `-p`, `PORT`, or
  an `--interactive` choice) and could not have it. Metadata `{ port, host, portSource, holderPid, stage,
  outcome: "refused" }`, where `portSource` is `flag` | `env` | `prompt` | `default` and `stage` is `probe`
  (the pre-store bind probe refused), `holding-page` (the migration page could not bind), or `listen`
  (the port was free at the probe and gone by the bind). `holderPid` is the pid the OS socket table named at
  failure time — never a pid file, which can be stale — and `null` when no socket tool answered.
- `dashboard:inspector-port-refused` — a launch whose requested `--inspect` never bound. Node prints
  `Starting inspector on 127.0.0.1:9229 failed: address already in use`, continues with exit code 0, and does
  NOT auto-increment, so detection keys on `inspector.url()` rather than on a log scan. Metadata `{ port,
  host, holderPid, outcome: "refused" }`.
- `engine:database-claim-refused` — a process that asked to run engine lanes against a database whose single
  engine claim another live process holds. Metadata `{ symbol, role, holderOwnerTaskId, outcome: "refused" }`.
  `symbol` is the digest lease key (`fusion:database-engine:<sha256 prefix>`), never `host:port/database`: the
  audit store is readable by anything with query access, and a database identity is not something a refusal
  row needs. `holderOwnerTaskId` is the lease owner string (`pid:<pid>:<role>`).
- `engine:database-claim-waived` — a launch that took the operator opt-out (`--allow-multiple-engines` or
  `FUSION_ALLOW_MULTIPLE_ENGINES=1`) and started lanes beside another owner. The waiver has no visible effect
  on a board that already serves ok, so without this row "I meant to do that" and "two owners collided by
  accident" are indistinguishable after the fact. Metadata `{ symbol, role, source, outcome: "waived" }` with
  `source` from `flag` | `env`.
- `engine:database-claim-lost` — one row per runtime claim-loss episode, emitted by the CLI guard after a
  renewal verdict. Metadata is the closed set `{ symbol, role, outcome, consecutiveUnrenewedRenewals,
  holderOwnerTaskId, leaseMs, renewMs, lanesStopped }`, where `outcome` is `lost-to-foreign-owner`,
  `lapsed-reacquired`, or `lease-unaskable`. It uses the FN-9177 bounded core seam under agent id
  `database-engine-claim` (not a `<role>-boot` id), and the emit is handed off before any lane-stop
  teardown so telemetry cannot delay or change the decision. The row is deliberately outside the curated
  delivery-pipeline catalogue.

**The absence of a row is a fact too.** A port refusal raised by the pre-store probe writes no row by
construction: refusing before `createTaskStoreForBackend` means no `store:open` provenance and no pool to
write through, which is the point of that ordering (see `docs/architecture.md` → Port-request promise). So
`stage` exists: the `probe` shape is exit 87 plus a startup error line and no row, and the `listen` shape is
exit 87 with a row. Boot-time engine-claim refusals always have a store open and therefore write their row;
runtime claim-loss rows are emitted by the already-open guard, while a pre-store port refusal still writes none.

The boot-time rows emit through the FN-9177 bounded core seam under their surface/boot agent ids
(`dashboard-boot` / `serve-boot` / `daemon-boot`), so telemetry can never alter, delay, or fail the boot it is
reporting. The runtime `engine:database-claim-lost` row instead uses the fixed `database-engine-claim` agent
id because it is not a boot. To count the class:

```sql
SELECT metadata->>'stage', metadata->>'portSource', count(*)
FROM run_audit_events
WHERE mutation_type = 'dashboard:explicit-port-refused'
GROUP BY 1, 2
ORDER BY 3 DESC;
```

## Orphaned file-scope holds (RUFU-1232)

`task:reconcile-orphaned-file-scope-hold` records one release performed by the self-healing sweep
`reconcile-orphaned-file-scope-holds` (`packages/engine/src/self-healing/orphaned-file-scope-holds.ts`), and
`task:reconcile-orphaned-file-scope-hold-no-action` records one held row the pass examined and deliberately
left held. Both are emitted through the FN-9175 bounded seam under the synthetic `self-healing` agent and run
id, and both are deliberately outside the curated delivery-pipeline catalogue, which is locked table-for-table
against `packages/engine/src/run-audit/run-audit-catalogue.ts`.

**Why the class needed an owner.** A `held` workflow work item whose `blocked_reason` is
`file-scope:<blockerId>` is woken by `releaseFileScopeWaitingContinuations`
(`packages/engine/src/runtimes/in-process-runtime.ts`), which is **event-driven**: it runs only with an
explicit list of blockers that have just released their scope. A blocker that never produces such a release -
because it already landed, was deleted, or is itself waiting behind another card - leaves its waiters `held`
forever, and nothing in the engine ever looks at them again.

**Measured 2026-11-26T15:40Z** against production rows in `project.workflow_work_items` (213 `held` `task`
rows naming a file-scope wait, `lease_owner` NULL, `retry_after` NULL on 212 of them, so every one is visible
to `listDueWorkflowWorkItems` and invisible to no one): 186 waiters sat behind a blocker in `todo`, and 169 of
those blockers were themselves `overlap_blocked_by`; 10 sat behind a blocker in `in-review`; **9 sat behind a
blocker already in `done`**, the oldest waiter authored 2026-09-23; 7 behind a blocker in `in-progress`, all 7
of those blockers themselves blocked; 1 behind a soft-deleted blocker.

**Metadata is a closed set of ids and fixed enums** - `{ taskId, itemId, blockerTaskId, code, outcome }` -
where `outcome` is `released | withheld` and `code` names what was measured:

| `code` | Meaning | Disposition |
| --- | --- | --- |
| `blocker-missing` | No task row answers to the id the reason names. | released |
| `blocker-deleted` | The blocker row exists and is soft-deleted. | released |
| `blocker-terminal` | The blocker sits in a `complete`-trait column: it has landed or closed. | released |
| `blocker-itself-waiting` | The blocker is itself blocked by an overlap or a dependency, so the chain head cannot deliver. | released |
| `blocker-operator-held` | A human hold stands on the blocker. | withheld |
| `blocker-progressing` | The blocker is alive and unblocked. This is a real wait. | withheld |
| `waiter-not-releasable` | The waiter is paused, human-held, deleted, or holds a live checkout. | withheld |
| `marker-already-released` | This `(waiter, blocker)` pair was released in an earlier episode. | withheld |
| `lease-held` | The held row carries a live lease; its holder owns the transition. | withheld |
| `reason-unreadable` | The reason string does not parse to a blocker id. | withheld |
| `transition-failed` | The fenced transition lost the race or was refused. | withheld |

The blocker's column label, commit sha, error sentence, and every file path stay out of the row: they belong
to the card's History line. A sweep that decides from prose is the defect this pair exists to remove.

**The release is once per `(waiter, blocker)` for the life of the card**, recorded at key level on
`sourceMetadata.fileScopeHoldOrphanRelease`. An absorbing condition needs an absorbing record: a blocker in
`done` stays in `done`, so a time floor would re-release the same pair on every maintenance pass. Releasing
the hold cannot let two cards edit the same files - the hold is an admission convenience, while the collision
guard is re-enforced at acquisition (`executor/file-scope-lease-dispatch-gate.ts`) and at merge, both of which
re-read live leases and refuse with the audited `task:overlap-acquisition-parked` row.

```sql
-- Was any unsatisfiable hold ever released, and for what reason?
SELECT metadata->>'code', count(*) FROM run_audit_events
WHERE mutation_type = 'task:reconcile-orphaned-file-scope-hold' GROUP BY 1 ORDER BY 2 DESC;
-- Which refusals dominate, i.e. what the next slice still has to own?
SELECT metadata->>'code', count(*) FROM run_audit_events
WHERE mutation_type = 'task:reconcile-orphaned-file-scope-hold-no-action' GROUP BY 1 ORDER BY 2 DESC;
```

## Finished work that cannot be merged (RUFU-1071)

A card whose implementation is finished and whose Code Review approved can still be unmergeable for two
reasons that share one shape: the board says one thing and the merge door reads another. Both are now
owned by `reconcile-review-lane-delivery-gaps.ts`, registered in startup recovery and maintenance batch 1,
and each repair emits the RUFU-318 pair — a `-repaired` row when it acted, a `-no-action` row naming the
refusal code when it did not. Like the memory and resume-placement families, these four events sit
deliberately outside the curated delivery-pipeline catalogue and are documented here in prose.

**Face A — a gate row the card no longer requires.** `hasFailedPreMergeWorkflowStepRow` now takes the same
resolved required-gate identity the approval side already used, so a `failed` or `pending` row belonging to
a gate the card's own workflow no longer requires no longer refuses the merge. `deriveRequiredPreMergeStepIds`
is the single derivation that feeds it, and it keeps the two empties apart: `not-workflow-aware` answers
`undefined` (no identity at all, so the scan stays results-only), while a Fast-lane card and an explicit
empty selection answer a real but empty `Set`. An empty set is never read as "no gates" — reading it that
way would release a merge whose only gate is a prompt node.

`reconcile-orphaned-pre-merge-gate-rows` is the owner for the row itself. It stamps `supersededAt` and
nothing else (`supersededReason` is replanning's closed `"dependency-change" | "respecify"` enum and is not
widened), never deletes a row, and never moves the card. Its test is "is this gate required on this card?",
not "is this node in the IR?" — an optional-group node the card deselected is still in the IR, which is
exactly the RUFU-1050 shape the sweep retires.

- `task:reconcile-orphaned-gate-row-repaired` — `{ taskId, column, retiredGateIds, retiredRowCount, outcome: "retired" }`.
- `task:reconcile-orphaned-gate-row-no-action` — adds `code` from the closed vocabulary `no-orphan-row`,
  `identity-unavailable`, `required-identity-empty`, `lane-vocabulary-unreadable`, `required-gate-row`,
  `operator-waiver`, `remediation-carrier`, `signature-drift`, `operator-held`, `paused`, `live-session`,
  plus `workflowStepId` when a specific row caused the refusal.

`identity-unavailable` covers the three weak-identity shapes together — a store with no workflow-selection
reader, a selection read that failed, and a degraded default provenance (the same condition the merge doors
themselves refuse on) — because retiring evidence against an identity the sweep could not read is the
failure this card exists to prevent. `required-identity-empty` is separate and deliberate: an empty required
set is a proven identity that names no gate, and it is NOT a license to retire every row the card carries.
`signature-drift` is the fenced re-read's abort: `updateTaskAtomic` re-derives the row-set signature from the
live row and writes nothing when it disagrees with the observed one.

**Face B — a review-lane card with no queue row.** A card moved into a review lane without the normal
completion handoff has no `merge_queue` row and no live merge session, so no merge is ever attempted: the
card is not refused, it is simply never asked. `reconcile-review-lane-merge-queue-gap` admits a card whose
door answers either clear or the "enabled pre-merge workflow steps that never ran" refusal — the masked
Face A shape — and enqueues it, then re-emits the auto-merge request.

- `task:reconcile-review-lane-queue-gap-repaired` — `{ taskId, column, reEnqueueCount, mergeBlocker, outcome: "enqueued" }`,
  where `mergeBlocker` is the fixed enum `none | gate-not-run | other` and never the blocker sentence.
- `task:reconcile-review-lane-queue-gap-no-action` — adds `code` from `not-aged`, `merge-owned`,
  `auto-merge-off`, `merge-request-not-recoverable`, `operator-held`, `awaiting-approval`, `paused`,
  `status-held`, `live-session`, `blocker-not-admissible`, `enqueue-failed`, `requeue-not-accepted`,
  `re-enqueue-exhausted`, plus `withheldAgeMs` when the lane residency was measurable.

Two bounds are code-owned rather than configured, because a knob here would let the repair outrun the door
it is waiting on. `REVIEW_LANE_DELIVERY_GAP_GRACE_MS` (30 min) is the minimum lane residency before a card
is eligible, measured from `columnMovedAt` and falling back to `updatedAt` — a fallback that can only ever
age a card *more* conservatively, since every writer bumps `updatedAt`. It is the neighbouring review-lane
owners' floor, not `COMPLETION_HANDOFF_LIMBO_RECOVERY_GRACE_MS` (6 h), which is longer because that sweep
*parks* a card and this pair never parks anything. `MAX_REVIEW_LANE_QUEUE_GAP_REENQUEUES` (3) caps the
cadence in the card's own `sourceMetadata.reviewLaneQueueGapEpisode`, written as a key-level
`sourceMetadataPatch` so no sibling key is orphaned and no schema field is added. The episode grows only
when the requeue was actually accepted, so a rejected requeue cannot consume the budget; a card whose door
keeps refusing after three re-enqueues stops being re-enqueued rather than oscillating with it forever.
The bound counts ONE review-lane residency, not one card's life: an episode whose `lastAt` predates the
card's `columnMovedAt` describes a delivery attempt that already ended (a Code Review `REVISE` moved the card
back to WIP and it was re-handed-off later), reads as absent, and the budget restarts at 1. An unprovable
lane-move stamp keeps the episode instead of losing the bound, and such a card is refused `not-aged` by the
grace window anyway. The row's `reEnqueueCount` therefore counts the residency the sweep is acting in, which
is what makes `re-enqueue-exhausted` mean "this stay in review has been asked three times" rather than
"somewhere in this card's history a merge was asked three times".

Both events emit through the FN-9175 bounded seam under the synthetic `self-healing` agent and a
sweep-scoped run id, with ids/counts/fixed enums only — no blocker sentence, verdict text, review finding,
or gate-row content ever enters a row. Each published record also writes one History line through
`logEntryOnce` (fallback `logEntry`) deduped over core's `WEDGE_RENOTIFY_COOLDOWN_MS`, because no board
surface can read run-audit and a withheld repair the operator cannot see is the defect this card removes.
The emission claim is per-store (a `WeakMap`) with the window bucket inside the key, so central mode cannot
let one project's remembered refusal swallow another project's identical one.

Covered by `packages/engine/src/__tests__/reconcile-review-lane-delivery-gaps.test.ts`, which reproduces the
RUFU-1050 row shape (an approved Code Review plus a `plan-review / failed / REVISE` row left behind when
Plan Review left the card's selection) and asserts that shape retires while `no-orphan-row` and
`required-identity-empty` are *not* what it reports, that required and waived rows survive byte-identical,
and that absent or throwing audit and History sinks change neither the row state nor the card's column.

## Intake hygiene: budget folds and TTL retirements (RUFU-313)

Two opt-in mechanisms govern the never-executed backlog an autonomous intake can accumulate. Neither event joins the curated delivery-pipeline catalogue - both are declared in `@fusion/core`'s `RunAuditMutationType` and documented here as prose, the same exclusion RUFU-462's `runtime:heap-ceiling` carries: an intake-hygiene row is not a delivery-pipeline step.

- `task:intake-budget-folded` - the per-creator open-card budget (`autonomousIntakeOpenCardBudget`, unset = off) refused to create a card whose creator already holds the budget, and folded the surplus onto that creator's oldest eligible open card in the same lane instead. Emitted by the core task-creation seam (`maybeFoldIntakeBudgetSurplus`) through the FN-9177 bounded core seam, BEFORE any id reservation, so a refused-then-folded create burns no sequence number. Metadata is ids/counts/fixed enums only (`taskId` of the holder, `creatorSourceType`, `openCount`, `budget`, fixed `outcome: "folded"`); titles, descriptions, and paths never enter the row. The fold also writes a History line and a bounded `intakeEvidence` entry on the holder, so the fold is visible on the card it landed on.
- `task:intake-ttl-retired` - the self-healing sweep `reconcile-stale-intake-cards` soft-deleted an aged never-executed intake card (`intakeTtlDays`, default 30, 0/unset = off) through `deleteTask` with `callerKind: "engine"`. Exactly ONE row per retirement, emitted through the FN-9175 bounded engine seam BEFORE the mailbox notice: a mailbox outage suppresses the notice, never the retirement or its row. The notice key `system:intake-ttl-retired:<taskId>` deliberately carries NO UTC-day bucket (the retirement is permanent, so the card can never re-age into a second notice), a documented deviation from the bucketed-key pattern RUFU-690 uses for report-only findings. Metadata is the closed set `{ taskId, ageDays, ttlDays, sourceType, outcome }` with `outcome` fixed `"retired"`; the spec's `notice-suppressed` arm is unrepresentable under the settled emit-before-notice ordering, and a mailbox failure is logged and counted in the pass summary instead. Refusals are typed, never prose-matched: `TaskHasDependentsError` / `TaskHasLineageChildrenError` defer the card with no row and no notice, and every other hold (young, non-intake lane, execution evidence, paused, status-set, external-block fence, workspace mid-land, row-touched-this-pass, live session, cap-reached, delete-failed) is a counted outcome, not an audit row.

SQL examples:

```sql
-- Every fold this project performed:
SELECT created_at, metadata FROM run_audit_events
 WHERE mutation_type = 'task:intake-budget-folded' AND project_id = '<pid>'
 ORDER BY created_at DESC;

-- Every card the TTL retired, oldest first:
SELECT created_at, metadata->>'taskId' AS task_id, metadata->>'ageDays' AS age_days
  FROM run_audit_events
 WHERE mutation_type = 'task:intake-ttl-retired' AND project_id = '<pid>'
 ORDER BY created_at;
```

Both emitters absorb absent, throwing, rejecting, hanging, and late-settling sinks; neither row is load-bearing for the fold or the retirement it describes.

## The dashboard child death the supervisor used to swallow (RUFU-460)

On the motivating host the dashboard died 28 times at 3.90-4.03 GB under a V8 default ceiling, and no surface
recorded ANY death: the supervisor journal did not survive the process that wrote it, `/proc` counters were
unread after the fact, and the crash budget itself was unreachable because a 60 s exit-timestamp reset
consumed every restart. `dashboard:child-exit` is the death record for that class. It is declared in
`@fusion/core`'s `RunAuditMutationType` and documented here as prose, deliberately OUTSIDE the curated
delivery-pipeline catalogue (the same exclusion RUFU-462's `runtime:heap-ceiling` carries): a child process
death is not a delivery-pipeline step.

- `dashboard:child-exit` - one row per supervised dashboard child death. The supervisor parent holds no
  TaskStore and cannot write the row itself, so it writes one pending record file per recordable death into
  `<fusionDir>/dashboard-child-exits/pending/` (the named project-directory handoff; `getFusionDir()` is the
  single seam that names it); the next dashboard child boot drains the directory at startup and emits the
  rows through the FN-9177 bounded core seam under the synthetic `agentId: "dashboard-supervisor"`, with
  `runId` `dashboard:child-exit:<pid>:<recordedAt>`. A file is deleted only after its row landed (`recorded`)
  or the host proved it can never land (`absent`); a failed or timed-out host keeps the file for the next
  boot's retry, so delivery is at-most-once per landed row and never all-or-nothing across a batch.
  Metadata is ids/counts/fixed enums/byte counts and exactly these keys: `pid`, `exitCode`, `signal`,
  `uptimeMs`, `restartCount`, `wasStopping`, `cause` (fixed `crash` | `startup-error` | `crash-loop-give-up`
  | `recycle`), `episodeId`, `childSample`, `sampleRejection`, and the three host-pressure readings
  (`hostMemAvailableBytes`, `hostSwapFreeBytes`, `hostOomKills`) taken by the parent at record time through
  `readHostMemoryProbe` (`/proc/meminfo` SwapFree, `/proc/vmstat` oom_kill, process available memory).
  Unmeasured quantities are `null`, never `0`; `oomKills` is the CUMULATIVE kernel counter, so a delta
  between two records is the per-episode signal.
  - The pid-match provenance rule: `childSample` is populated ONLY from the child's own rolling
    self-sample file whose `pid` equals the dead child's pid. A stale sample from a previous generation,
    a sample from any other process, an unreadable or malformed file, or a dead pid the parent never knew
    yields `childSample: null` plus the fixed `sampleRejection` code (`pid-mismatch`, `no-sample`,
    `no-pid`, `unreadable`, `malformed`). A sample that cannot be attributed to the dying pid is not
    evidence about it.
  - The mailbox notice: the FIRST death of each crash episode (`episodeId`) raises one
    `MessageStore.sendMessageOnce` notice, deduped on `dashboard-child-exit:episode:<episodeId>`, so a
    28-death loop announces itself once. The notice content (prose, on the mailbox row - never in the
    audit metadata) names what WAS and was NOT measured: the child sample or its rejection code, and each
    host reading or its null.
  - The give-up episode: the terminal `crash-loop-give-up` record reuses the episode its preceding crash
    opened, so the terminal death and the loop it ended share one notice. The parent has no message store
    by construction, so the notice reaches the operator through the next boot's drain - the durable record
    is the honest ceiling of what the dying process can deliver.
  - Clean exits, operator stops, and operator restarts (`FUSION_RESTART_EXIT_CODE`) write no record at all;
    a crash that races an operator stop is still recorded with `wasStopping: true`.

SQL example:

```sql
-- Every supervised dashboard death, newest first, with the child's own last measurement:
SELECT created_at,
       metadata->>'pid' AS pid,
       metadata->>'cause' AS cause,
       metadata->>'exitCode' AS exit_code,
       metadata->'childSample' ->> 'heapUsedBytes' AS child_heap_used,
       metadata->>'sampleRejection' AS sample_rejection,
       metadata->>'hostOomKills' AS oom_kills
  FROM run_audit_events
 WHERE mutation_type = 'dashboard:child-exit' AND project_id = '<pid>'
 ORDER BY created_at DESC;
```

The emitter absorbs absent, throwing, rejecting, hanging, and late-settling sinks; the row is never
load-bearing for the drain, the notice, or the boot that emitted it.

### The health payload beside the record

`GET /api/health` carries an additive `crashes` object (`count`, `lastExitCode`, `recent` — a bounded ring,
each entry with its `source`) projected from the same drained records, and `status` stays `ok | degraded`:
it is never a function of crash count. When the health snapshot itself ages past its stale ceiling the
endpoint fails closed with a 503 whose body acknowledges its own staleness additively — the pre-existing
payload is spread unchanged and two new keys ride beside it: `snapshotStale: true` and `snapshotAgeMs`
(the snapshot's age in ms, `null` when the age is not finite). A monitor that only reads the pre-existing
fields sees exactly what it saw before; the staleness facts never replace them.

## The agent-text charset warning the plan lane saves instead of refusing (RUFU-886)

RUFU-307 added an explicitly enumerated agent-text allowlist (printable ASCII, CR/LF, and the Slovak diacritics) and wired refusal-or-warn at every agent-tool surface that writes operator-visible prose. Every refusing surface answers with a tool result naming the offending code points as `U+XXXX` and persists nothing. The single exception is the PROMPT.md write lane (`fn_task_prompt_write`), and the exception is a lifecycle decision, not softness: the plan's `## Original Description` block is copied verbatim from the stored card description, so a guard that refused there would make any card carrying disallowed code points un-plannable forever - the planner cannot rewrite text the plan contract requires it to preserve, the write fails every attempt, and the card dead-locks. The locked contract is therefore save-with-warning: the content persists, the tool response appends a `WARNING:` sentence naming every offending code point, and `task:agent-text-charset-warned` makes the retained text queryable instead of silent.

The event is emitted from `packages/engine/src/agent-tools.ts` through `emitBoundedRunAudit` (the FN-9175 bounded seam, awaited after the write), so a dead or hanging audit sink cannot alter, delay, or fail the published plan. Metadata is the closed key set `{ source: "fn_task_prompt_write", field: "content", disallowedCodePointCount, disallowedCodePoints, persisted }` with `disallowedCodePoints` capped at 20 entries and every code point recorded as `U+XXXX` notation - never the raw characters, which would put the contamination back in front of the operator who has to read the row. The row's `run_id` is the caller's run context when one exists and a synthetic `prompt-write-charset` id otherwise, because `run_id` is a NOT NULL column with no writer-side default (RUFU-1025: before that fix this event carried no `runId` for its whole life and the database refused every row, leaving 2,905,434 audit rows with zero of this mutation type).

This event is deliberately **outside** the curated delivery-pipeline catalogue in `packages/engine/src/run-audit/run-audit-catalogue.ts`: it is plan-authoring telemetry with no delivery surface, and the catalogue is locked table-for-table against this document's table rows by `run-audit-catalogue.test.ts`. It is declared in the engine's `DatabaseMutationType` union (`packages/engine/src/util/run-audit.ts`) and documented here as prose, the same exclusion shape RUFU-462's `runtime:heap-ceiling` and RUFU-313's intake-hygiene events carry. `packages/engine/src/__tests__/agent-text-charset-audit-contract.test.ts` pins the union declaration, this documentation, the catalogue exclusion, and the bounded-seam emit construct together, so the vocabulary, the doc, and the emit site cannot drift apart.

```sql
-- Which plans were saved with disallowed code points, and how many offenders each carried?
SELECT task_id, metadata->>'disallowedCodePointCount' AS offenders,
       metadata->'disallowedCodePoints' AS code_points, timestamp
  FROM project.run_audit_events
 WHERE mutation_type = 'task:agent-text-charset-warned'
 ORDER BY timestamp DESC;
```

## The stored-text charset guard and the report-only census (RUFU-1098)

The tracked-file sentinel cannot see stored card text: `.gitignore` ignores `.fusion/`, and stored task rows never live in a tracked file, so a contaminated comment, steering note, description, or memory line reached the board with no probe at all. RUFU-1098 added the stored-text half of the same rule - one rule file (`packages/core/src/text-integrity/non-latin-rule.json`) consumed by the repository gate, the runtime guard, and the census - and three events that make the guard and the census observable without ever carrying the scanned text.

**`task:stored-text-charset-refused`** (core lane, declared in `RunAuditMutationType`, emitted from `packages/core/src/text-integrity/stored-text-charset.ts` through the FN-9177 core bounded seam): a REFUSE-surface write was rejected - authored comment/steering/rewrite text at the store seam, or newly produced memory content at the append boundary. Metadata is ids/counts/fixed enums only: `taskId`, `surface`, `field`, `mode`, `authorKind`, `disallowedCodePointCount`, `disallowedCodePoints` capped at 20 entries as `U+XXXX` labels, `scriptNames` capped at 8, and `noticeDelivered` (whether the History line and mailbox notice landed). The rejected payload, its substring, and the raw offending character never enter the row - the refusal sentence lives on the CLI stderr, the dashboard 400 body, and the card's History line, never in the audit store.

**`task:stored-text-charset-observed`** (same declaration and seam): a REPORT-surface write was stored byte-identical and the finding announced - task title/description at create/update, external-import text, engine-lifecycle text, and whole-file memory rewrites. Same closed metadata shape; `mode` reads `report`. A report event never claims a refusal, and a refusal event never claims a write.

**`task:stored-text-nonlatin-census`** (engine lane, declared in `DatabaseMutationType`, emitted from the `report-stored-text-nonlatin-census` sweep through the FN-9175 engine bounded seam): one row per census pass, reporting the already-stored backlog the guard cannot fix by design. Metadata is ids/counts/fixed enums only: `scanned`, `cardsWithFindings`, `byField` counts, `distinctCodePoints`, `unreadable`, `outcome` (`findings-recorded` when any card carried a finding, `clean` otherwise) and `source: "self-healing"`. No card id, no field text, no code point, and no script name enters the row - the per-card detail is announced on the two operator surfaces (one deduped History line per affected card, one idempotent mailbox notice per window) where the operator reads it, and the finding list itself is the census script's stdout, never a database row. A pass that dies inside its own read emits the RUFU-898 `sweep:pass-failure` family row instead (the sweep joined `SWEEP_FAILURE_SWEEPS` at creation), so a broken census never reads as a clean board.

All three events are deliberately **outside** the curated delivery-pipeline catalogue: they are text-integrity telemetry with no delivery surface, and `run-audit-catalogue.test.ts` locks the catalogue table-for-table against this document's table rows. They are documented here as prose, the same exclusion shape RUFU-886's `task:agent-text-charset-warned`, RUFU-462's `runtime:heap-ceiling`, and RUFU-279's `memory:*` family carry. The structural invariants (policy table total and enumerated, census write-free, every supported locale legal under the shared rule) are pinned by the blocking static member `scripts/check-nonlatin-stored-text-policy.mjs` (`test:gate:static` only).

```sql
-- Which cards had authored text refused, and how many offenders did each rejected write carry?
SELECT task_id, metadata->>'surface' AS surface, metadata->>'field' AS field,
       metadata->>'disallowedCodePointCount' AS offenders, metadata->'disallowedCodePoints' AS code_points, timestamp
  FROM project.run_audit_events
 WHERE mutation_type = 'task:stored-text-charset-refused'
 ORDER BY timestamp DESC;

-- Is the already-stored backlog still growing? One row per census pass.
SELECT metadata->>'scanned' AS scanned, metadata->>'cardsWithFindings' AS cards_with_findings,
       metadata->>'outcome' AS outcome, timestamp
  FROM project.run_audit_events
 WHERE mutation_type = 'task:stored-text-nonlatin-census'
 ORDER BY timestamp DESC;
```

## Store transport drops (RUFU-1196)

A dropped PostgreSQL connection is a transient transport state, not a lifecycle defect, and it is now recorded
wherever it is caught instead of only being printed. Two events carry it, both through the FN-9175 bounded seam,
both deliberately OUTSIDE the curated delivery-pipeline catalogue (the same placement `runtime:heap-ceiling`
uses), because a drop is an infrastructure fact and not a step in a card's delivery.

### `db:connection-drop-observed`

Written by `reportStoreDrop` (`packages/engine/src/observability/store-drop-observation.ts`) — the ONE emitter,
shared by the hold/release sweep, the heartbeat tick, the heartbeat run close, and the review dispatcher's busy
probe. One row per caught drop, at the lane that caught it.

Metadata is closed by construction:

| key | meaning |
| --- | --- |
| `lane` | `hold-release` \| `heartbeat-tick` \| `heartbeat-close` \| `review-dispatch` \| `plan-poll` \| `mission-loop` \| `notify-wedge` \| `other` |
| `token` | one of core's `STORE_TRANSPORT_TOKENS` — never derived from the message text |
| `syscall` | `write` \| `read` \| `connect` \| `unknown` |
| `lagMaxMs`, `driftMaxMs` | the event-loop witness at the moment of the drop; `null` means NO window had been measured yet, which is a different fact from `0` (the loop stayed responsive) |
| `dropBurstCount` | drops this process has seen inside the current 2 s burst window |
| `gapSincePreviousDropMs` | ms since the previous drop, `null` on the first |
| `elapsedInPassMs` | how far into the current pass the drop landed, when the lane measures a pass |
| `idleTimeoutConfiguredSeconds` | the pool's idle window, mirrored from `DEFAULT_IDLE_TIMEOUT_SECONDS` and pinned to it by value equality in `store-transport-drop.pg.test.ts` |

What is NEVER recorded: SQL text, `host:port`, connection strings, and error prose. The incident's own line was
`write CONNECTION_ENDED 127.0.0.1:54321`, and the only durable truth worth keeping from it is the token
(`CONNECTION_ENDED`) and the syscall (`write`) — both from a closed set, neither by substring of the message.

One naming asymmetry is deliberate and will look like a mistake: the audit metadata key is `token`, while the
in-memory verdict field and every LOG line spell it `dropToken`. `check-bearer-token-sink.mjs` rule R1 cannot tell
a `drop.token` interpolation inside a logger call apart from a credential, and it is right to refuse that
ambiguity — an audit metadata object is not a log stream, so the documented row shape keeps the short name and
only the log sinks carry the long one.

The classifier's negative arm is the part that keeps this event trustworthy: a cancelled advisory-lock wait
(`55P03`, `canceling statement due to lock timeout`, `SchemaMutationLockTimeoutError`) is NOT a drop, because
that statement reached the server and the server cancelled the wait. Its owner is
`SchemaMutationLockTimeoutError` (RUFU-1235/RUFU-496), and it stays loud. Folding the two classes into one would
make every lock refusal look like an outage and would hide the holder an operator is hunting.

### `agent:heartbeat-run-closure-deferred`

Written when a heartbeat run's terminal close failed on a drop and the closure was handed to the bounded pending
registry instead of being lost. Metadata: `agentId`, `runId`, `attempt`, `ageMs`, and `outcome` from exactly
three values — `deferred` (the close dropped; the debt is armed), `drained` (a retry landed the same result),
`dropped-already-terminal` (another writer had already settled the row, so the debt is released and that verdict
is left untouched). The registry is bounded at 3 attempts; past that the row is left to the existing stuck-run
sweeper and no further retry is armed.

### Querying it

Both events use synthetic run ids under the synthetic `agentId` of the emitting lane, so no board surface reads
them and no durable-agent heartbeat run resolves them:

```sql
SELECT metadata->>'lane' AS lane,
       metadata->>'token' AS token,
       count(*),
       max((metadata->>'dropBurstCount')::int) AS widest_burst,
       max((metadata->>'lagMaxMs')::int)       AS worst_lag_ms
FROM   run_audit_events
WHERE  mutation_type = 'db:connection-drop-observed'
  AND  created_at > now() - interval '24 hours'
GROUP  BY 1, 2
ORDER  BY 3 DESC;

SELECT metadata->>'outcome' AS outcome, count(*), max((metadata->>'attempt')::int) AS max_attempt
FROM   run_audit_events
WHERE  mutation_type = 'agent:heartbeat-run-closure-deferred'
GROUP  BY 1;
```

The `lane`/`token` pair is the successor to the log grep that found this defect (`grep -oE
"(CONNECTION_DESTROYED|CONNECTION_ENDED)" | sort | uniq -c`), which stays the right way to count the BURST
shape; the row is the way to ask which lane lost work and whether the process was stalled when it happened.

## Maintenance contract

Adding a new catalogued run-audit event requires updating **both** the typed catalogue module (`packages/engine/src/run-audit/run-audit-catalogue.ts`) **and** this doc together — the parity test (`packages/engine/src/__tests__/run-audit-catalogue.test.ts`) fails if the documented event set and the catalogue module's set ever diverge, keeping the observability surface truthful as the real `DatabaseMutationType` union evolves. Removing an event likewise requires updating both in the same change.

### Core barrel parity

`@fusion/core` has two barrels: `packages/core/src/index.ts` (the package barrel) and `packages/core/src/index.gate.ts`, which the `engine-core` merge-gate vitest project aliases `@fusion/core` to and bundles into one file per run (FN-7667, to keep gate forks from transforming the whole graph). The gate barrel deliberately re-exports everything except a named list of modules the curated gate files never touch. That makes an unmirrored export a silent failure, not a build error: a module-scope import of a missing symbol binds `undefined` **inside `engine-core` only**, so a call site throws there and stays green everywhere else — including `pnpm typecheck`, `pnpm build`, and every other vitest project. Measured on RUFU-453: the drain hand-off `submitRunAuditToSinkWriter` was added to the package barrel only, the engine seam's synchronous hand-off threw, best-effort callers swallowed it, and 55 audits in `merger-merge-lifecycle.test.ts` vanished as `recordRunAuditEvent` called 0 times with no error naming the cause. Two defenses are in place: the seam treats an unresolvable hand-off helper as "write the row directly", so a barrel gap cannot silence telemetry, and `packages/core/src/__tests__/gate-barrel-run-audit-parity.test.ts` compares the two barrels' export lists directly for a **registry of module families** — `./run-audit/*` since RUFU-453, plus `./task-store/work-item-claim-liveness.js` since RUFU-1222, the second time this exact gap reached review with `tsc`, lint, build and every scoped suite green. A module joins that registry when engine gate-lane production code imports its exports by name. It stays family-scoped rather than whole-barrel on purpose: measured 2026-11-28T11:19Z through the guard's own scan, `index.ts` re-exports 426 module specifiers over 4,276 names against the gate barrel's 337 over 3,384, so 92 specifiers and 948 names are legitimately absent because those modules sit outside the curated gate closure — a general assertion would be red on arrival with hundreds of entries and would get switched off. Mirror ordinary additions to a registered family into the gate barrel; if a module genuinely stays out of the gate closure, say why where the exclusion is recorded.

### Emit-seam policy

All engine telemetry must use `emitBoundedRunAudit` from `packages/engine/src/util/emit-bounded-run-audit.ts`. It is best-effort and never load-bearing for lifecycle correctness: absent/non-function, synchronously throwing, rejecting, never-settling, and late-settling sinks are absorbed without altering the owning branch. The seam swallow-logs and bounds each write; it intentionally adds no retry, backoff, or queueing. Since RUFU-453 the queue exists — but one level **below** the sink, in the store's drain, so the seam itself still contains none of it; see [The sink drain](#the-sink-drain-how-a-best-effort-row-is-queued-counted-and-spilled-rufu-453).

This applies to executor, run-auditor, self-healing, merger, PR reconciliation, scheduler, project-engine, plugin, mission-loop, hold-release, goal diagnostics, overseer advisor, mesh-lease, in-process runtime, credential rotation, and workflow-column-boundary emitters. `packages/engine/src/merge/merge-write-fence.ts` retains its bespoke non-`RunAuditEventInput` recorder. New engine emitters must ship with a behavioral sink-health regression covering hostile sink states, not only a source-routing assertion.

### Core emit-seam policy

Core best-effort emitters use `packages/core/src/run-audit/emit-bounded-run-audit.ts`. This is a deliberate copy of the engine seam because `@fusion/core` cannot import `@fusion/engine`; it synchronously invokes a valid sink, then absorbs throws, rejection, timeout, and late settlement without making telemetry lifecycle-load-bearing. `emitBoundedRunAudit` is the default void seam. `emitBoundedRunAuditWithOutcome` returns `recorded`, `absent`, `failed` (with the original error), or `timed-out` where a forensic throw ordering or caller-visible skipped payload depends on the audit result; workflow-switch torn reconciliation and phantom committed-reservation reconciliation use it. FN-9181 applies FN-9178's class-A decision to detached recall capture: `memory:capture-recorded` and `memory:capture-failed` are bounded, while the injectable `deps.audit` adapter remains a test seam with its existing bare-metadata contract. Transactional writers and explicitly awaited durability/ordering writers remain unbounded. `packages/core/src/__tests__/core-run-audit-sink-health.test.ts` and `core-run-audit-emitter-isolation.test.ts` respectively enforce hostile-sink behavior and source routing.

### Awaited core exclusion decision

FN-9178 classified awaited sites with hostile-sink characterization tests. RUFU-344 adds `store:open` as a class-C site that is awaited **through the bounded seam** rather than directly: it claims a durable forensic record before the open returns, and a void write would not survive a one-shot CLI exit, while the seam's settle-or-timeout bound keeps telemetry out of the store-open lifecycle; `init()` resolves for an absent, throwing, rejecting, never-settling, and late-settling sink. Since RUFU-453 the awaited void seam also *queues* (see [The sink drain](#the-sink-drain-how-a-best-effort-row-is-queued-counted-and-spilled-rufu-453)), so an awaited site uses `emitBoundedRunAuditWithOutcome` to keep its direct write — which is where `store:open` now sits, still bounded, still never a lifecycle dependency. FN-9180 routed the class-A `task-deleted-outbox:catch-up`, `:reconciliation-fallback`, `:lease-fenced`, and `:retention-pruned` rows through `emitBoundedRunAudit`; each remains awaited at its post-acknowledgement, post-cursor, or post-DELETE position so bounded telemetry preserves ordering. FN-9181 routed detached recall capture through the same bounded seam. `task:workflow-switch-torn` and `task:reconcile-phantom-committed-reservation` are class B and use the bounded outcome seam because their throw/result payload depends on audit outcome. `task:bypass-review`, `task:resume-step`, and both resurrection-blocked records are class C and intentionally unbounded: they claim persistence before return, destructive cleanup, or a forensic throw.

All `recordRunAuditEventWithinTransaction(tx, ...)` calls and the `recordRunAuditEventBackend(tx, ...)` transactional call are permanently out of scope. Their audit row shares a transaction with the mutation it describes; bounding would split that atomicity. The full matrix and evidence pointers are in the FN-9178 `decision` task document; `excluded-awaited-run-audit-store-sites.test.ts`, `excluded-awaited-run-audit-layer-sites.test.ts`, and the core routing ratchet pin this boundary.

### Review convergence events

`task:review-finding-disputed`, `task:review-convergence-escalation`, `task:review-arbitration`, and `task:review-convergence-human-escalation` record review-cycle progression. `task:review-convergence-escalation` includes the fixed `escalationSource` outcome (`dedicated`, `execution-fallback`, or `none`); its `hasModelTarget` flag is true only when a distinct model pair was resolved and persisted. Metadata contains only ids, counts, and fixed outcomes; provider/model identifiers, dispute rationales, findings, reviewer feedback, and arbiter output are never recorded. All five emission sites use the FN-9175 bounded best-effort seam, so hostile telemetry cannot alter or block the ladder, arbitration release, or dispute result.

`task:review-empty-content-parked` records the one-time terminal close for a provably empty Code Review input. Its metadata is limited to task and workflow-step ids, the resting column, and the fixed failed outcome; reviewer prose and findings remain off audit rows. The empty-merge finalize-blocked events also include the fixed `parkedStatus: "failed"` outcome. These writes use bounded best-effort emission and are intentionally outside the curated delivery-pipeline event table.

`task:review-input-recaptured` records a positive review lane that proved its own checkout fast-forwarded and re-bound its identity to the final reviewed content. `task:merge-stale-content-review-rerouted` records a singular stale-content merge refusal, from merge admission or self-healing, that attempted graph-owned review re-entry. Self-healing may recover the bounded-retry rejection, raw merge-door blocker, retry-exhausted park, or the engine's own review-stall deadlock park; the first three only after re-seeding the stale lane. Metadata uses task and workflow-step ids, fixed reroute reason/source, and fixed park outcome fields (`parkShape`, `parkCleared`, `mergeRetriesReset`) only.

RUFU-343 corrects `parkShape` to the closed set `retry-rejected`, `raw-blocker`, `retry-exhausted`, `stall-deadlock` and adds one fixed `reason` value, `park-release`. The shape names the terminal that wrote the park, and a review-stall deadlock park reports itself: its `error` is a container written by the stall watchdog that embeds the earlier merge-retry sentence, so a marker read by prefix would have attributed the card to a merge-retry terminal that never wrote the row. `park-release` is the fourth way this row can be written and it burns no review cycle — the seed lane asked the real merge door what is blocking now and the door named nothing, which proves the parked sentence false (the approval fingerprint equals the door's own recomputed content identity), so the row records the pause lift and the retry-budget reset with `parkShape` set, `parkCleared: true`, `mergeRetriesReset: true`, and no `workflowStepId`. An engine-authored park is therefore admissible, releasable, and disprovable; an operator pause, a `userPaused` card, and a soft-deleted card remain refused on every read. Neither event records fingerprints, diffs, paths, findings, or reviewer prose. Both use the FN-9175 bounded best-effort seam.

| Event | Metadata |
| --- | --- |
| `review-remediation-appended` | Task id, gate id, wave, and count only. |
| `review-remediation-parked` | Task id and fixed park outcome only. |

### External block lifecycle

`task:external-block-parked` records a task entering a durable external freeze, and `task:external-block-cleared` records operator Retry publishing its exact resume continuation. Metadata is IDs and fixed classifications only: task id, origin, code, source, column, and resume node id. The `project-configuration` origin and `dependency-readiness` source use the same event pair for proven repeating worktree initialization failures. Command strings, diagnostics, repository paths, and worktree-state tokens remain on `Task.externalBlock` or its private worktree record and are never copied into run-audit metadata. Both writes use the bounded best-effort emitter and are intentionally outside the curated delivery-pipeline event catalogue.

#### Operator closure park (RUFU-648)

The same vehicle and the same event pair carry a second disposition whose cause does **not** self-clear: `externalBlock.origin: "operator-closure"` with code `OPERATOR_CLOSE_REQUIRED`, written by `fn_task_park_for_operator` or by `fn_task_done` with `operatorClose: true`. It states that a card's work is already delivered or withdrawn and that only a human may close it. Nothing about the row says that today: before this the disposition existed only in a card's title and `PROMPT.md`, so every planning poll and every executor re-discovery re-admitted it, each pass buying a real model session and a slot of the global running-agent planning-admission cap while ordinary cards waited. Eight cards sat in that shape (`RUFU-617`, `RUFU-481`, `RUFU-371`, `RUFU-449`, `RUFU-370`, `RUFU-435`, `RUFU-292`, `RUFU-502`).

**The fence is the source of truth; `paused`, `status` and `userPaused` are mirrors of it.** A parked card that later fails a step reads `in-review` + `failed`, which is why every consumer asks `isTaskParkedAgainstRediscovery(task)` (the fence is present) and not `isTaskExternallyBlocked(task)` (the conjunction `status === "blocked" && externalBlock !== undefined`). The measured `RUFU-292` shape is exactly that pair of values, and the fourteen conjunction guards in `self-healing.ts` were all blind to it. Read the origin; never re-derive a disposition from prose, a title, or a status string.

Audit records nothing new: `task:external-block-parked` and `task:external-block-cleared` carry the closure park with their existing keys (`taskId`, origin, code, source, column, resume node id). The park reason sentence, the operator's note, and the card's title stay on the task row and its History line, never in metadata.

Where the exclusion lives, at the shared predicates rather than per transport: triage's `couldBeCandidate`, `selectNextTaskForAgentImpl` — **both** of its branches, the hold-lane candidate filter and the WIP branch that re-selects the card an agent already holds, which checks no disposition other than this one and is the shape a park is usually authored in because the executor's own honest exit parks the card while it sits in the WIP lane — `isRunningAgentTask` (scheduler capacity), the heartbeat wake (`agent-heartbeat.ts`, which drops the resolved `taskId` rather than declining the lane; see `docs/agents.md`), the review lane's re-seed paths, and the named planning sweeps (stranded hold continuation, principal-held planning, planning fence parks, planning admission stalls). The wake is the arm `RUFU-292` was actually caught in — 918 `agent-log.jsonl` rows, 4 done-marker rows, one bound card re-trusted every heartbeat regardless of what its row said — so a fence that excluded planning and admission but not the wake would have left the reported loop running. Two behaviours distinguish this park from an FN-209 freeze, both deliberate:

- A closure park **releases** its running-agent planning-admission slot; an FN-209 freeze keeps its own, because that card is meant to resume the moment its cause clears and must not lose its place in the cap.
- An unpause-style lever **refuses** a closure park. `pauseTaskImpl` returns the live row, writes a History line naming the action that does clear the park, and leaves the fence and every mirror standing. The half-clear it replaces wrote `paused`/`pausedReason` and, in the WIP and review lanes, `status`, without ever consulting `externalBlock` — one unpause erased the badge and all thirty-six conjunction guards while the fence JSON survived, leaving a row that read as an ordinary dispatchable card wearing a disposition nobody could see. All eleven in-tree unpause call sites reach that one function, so the fence is guarded there and not at twelve transports.

Only two levers clear it, and both clear it wholly so no orphan is left behind: operator **Retry on the Blocked panel** (which publishes the resume continuation in the same breath) and a **human lane move**. `fn task unpause`, `fn task retry`, the agent tools, the approval auto-unpause, the bulk agent unpauses, and the restart-stage compensation path are all refused and say which door to use.

What the disposition never is: a completion claim. No lane fabricates a `done` verdict, no code path moves the column, and no engine path writes `userPaused` — that flag is the operator's own hold and Retry has to keep telling a hold apart from a park every surface must leave alone. The observability the operator gets without database access is the Blocked badge plus a card-face notice and a History line, both naming the operator action that clears the park; the copy is code-owned constants (`OPERATOR_CLOSURE_MESSAGE`, `OPERATOR_CLOSURE_CLEAR_ACTION`) rather than translation keys, because a translated string that renames the lever is how an operator ends up pressing the wrong one.

`task:step-session-abort-contained` records an interrupted step-session repair that retains the current lifecycle lane, checkout, node, and completed step progress. Its metadata is IDs, counts, and fixed outcomes only: task id, current column, abort trigger, recovery outcome, and completed-step count; it never includes failure text or step names. The executor emits it through the bounded best-effort seam, and it is intentionally outside the curated delivery-pipeline event catalogue.

`task:merge-unrun-pre-merge-gate-rerouted` records a merge-admission, self-healing, or graph-failure-sink attempt to seed the earliest enabled pre-merge gate that has no result or a verdict-less failure. It uses the FN-9175 bounded best-effort emitter and records only `taskId`, `nodeId`, `workflowStepId`, fixed `reason`, fixed `source` (`merge-gate`, `self-healing`, or `graph-failure`), and `missingGateCount`; it excludes reviewer prose, findings, fingerprints, blocker text, and errors. RUFU-217 extends the fixed `reason` enum additively with `verdictless-seeded` (the earliest seedable gate was a verdict-less failed gate, re-seeded within budget) and `rerun-budget-exhausted` (the gate's persisted per-task per-gate rerun budget is spent, so the card will surface to the operator instead of reseeding); `missingGateCount` keeps its existing meaning of the resolved required-gate count, and no metadata keys were added. RUFU-490 extends it additively once more with `continuation-hold-budget-exhausted` (the gate slot is held by a continuation no lane is serving, and that gate has already been refused for `MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS` distinct holders, so the lane stops writing its repeated-identical refusal and says the bound is spent instead). `active-continuation` keeps its exact meaning — a refusal this bound has not yet spent — and no metadata keys were added. The two exhausted reasons name different failures and no consumer maps one onto the other: `rerun-budget-exhausted` counts deaths of the gate itself, `continuation-hold-budget-exhausted` counts holders that never let the gate run. RUFU-958 widens `rerun-budget-exhausted`'s POPULATION without touching its words or its keys: the persisted per-task per-gate tally is now the GREATEST of the retained `[verdictless-gate-rerun]` strikes and a durable card-side register (`sourceMetadata.preMergeGateReseedRegister`), and the ceiling is consulted for the `missing` class as well, which it never was before. The paired `-no-action` row grows one fixed `reason: "read-failed"` with a fixed `stage` (`workflow-ir-read` | `unrun-gate-reroute`) and `errorClass`, recorded when the sink could not evaluate its own gate resolution at all — the shape the blanket `.catch(() => undefined)` used to erase, and the reason a read failure used to be indistinguishable from "nothing to seed". No metadata key was added to either row.

`task:merge-unrun-pre-merge-gate-rerouted` also records the pass that STOPS re-seeding (RUFU-958). A required pre-merge gate with zero result rows — the FN-9243 `missing` class — had no absolute stopping condition at any seam: RUFU-588's register bounds the burst RATE inside a rolling window and opens a fresh window as soon as it lapses, RUFU-490 bounds abandoned holders, RUFU-1258 bounds dispatches that authored no report, and RUFU-449/452's ceiling was computed behind a `targetClass === "verdictless"` test that a `missing` gate could never satisfy. Measured on RUFU-489: 122 `re-seeded at unrun pre-merge gate` lines in one day, one every 4-6 minutes, each costing a full reviewer session over an empty diff, and none of the four bounds ended it. The exhaustion park writes `status` plus `error` ONLY — no column move, no pause, no backward transition (FN-207/FN-217) — and its sentence names the gate, the exhausted count, and both remaining doors (Retry re-arms the budget; `fn_task_bypass_review` waives the named gate). It carries `reason: "rerun-budget-exhausted"`, a value this event already declared, so `UNRUN_GATE_PARK_REFUSAL_REASONS` (RUFU-318's closed census) stays byte-identical, and the row shape is unchanged: the attempt count lives on the card's History line and in the park sentence, because no board surface can read run-audit. The park is alertable under its OWN wedge reason key, `pre-merge-gate-reseed-budget-exhausted`, deliberately not `stall:pre-merge-gate-pending` (that key describes a gate merely waiting, and merging two waits is how one wedge's cooldown silently silences the other) and deliberately not `terminal-failed` (the generic key makes `classifyTerminalFailureAutoRecoveryForTask` answer `retry`, so the alert is withheld for a recovery that can only re-refuse the card). It is outside the curated delivery-pipeline catalogue, in the same family as RUFU-288, RUFU-485 and RUFU-300. The operator's Retry re-arms through ONE core primitive, `gateReseedReArmPatch`, which clears the register AND writes an episode boundary in one key-level patch — clearing either half alone is undone on the next pass — and it is opt-in (`reopenGateReseedEpisode`), never passed by self-healing, the scheduler, the merge-retry router, or any graph-failure lane. Pinned by `packages/core/src/__tests__/pre-merge-gate-reseed-budget.test.ts`, `packages/engine/src/__tests__/gate-reseed-budget-ratchet.test.ts`, and `packages/engine/src/notification/__tests__/task-wedge-reseed-budget.test.ts`.

`task:merge-unrun-gate-retry-deferred` records the bounded auto-merge retry seam deferring instead of terminalizing a merge refusal it can do nothing about (RUFU-276). The refusal is the FN-9191 deferral class, so the retry writes no `status`, `error`, or `mergeRetries` and burns no retry budget; this row is the only durable trace of the deferral. It uses the FN-9175 bounded best-effort emitter and records only `taskId`, `nodeId`, fixed `source` (`merge-retry`), and fixed `outcome`; the refusal sentence, blocker text, and errors are excluded. It is intentionally outside the curated delivery-pipeline event catalogue.

`outcome: "deferred"` is RUFU-276's class — a required pre-merge gate that never ran, which the never-ran-gate lanes can still re-seed. RUFU-408 adds `outcome: "post-merge-gate-unreachable"` for the class on the other side of the merge: a refusal whose post-merge evidence gate this seam can *never* re-seed (`workspace`, `no-post-merge-node`, `rerun-budget-exhausted`, `unsupported-store`), recognised by the single predicate `isUnreachablePostMergeGateReason` over `POST_MERGE_GATE_UNREACHABLE_MARKER` — the bracketed marker auto-merge finalization appends for exactly this consumer, and which no lane before RUFU-408 ever read. The consequence of never reading it was SANE-452: merge confirmed and landed, terminally parked `in-review` / `status: "failed"` with `AUTO_MERGE_RETRY_REJECTED:` every ~28 s, a state every recovery lane refuses to look at because it admits only `status != failed` — parking the card destroyed the only route to its own repair. The key set is unchanged, and the marker string itself stays owned by the module that writes it: the router asks the predicate rather than matching the prose, so a reworded sentence cannot silently un-defer the class. Asserted on both rejection surfaces (the thrown refusal and the queue's fulfilled-but-not-admitted `error`) by `packages/engine/src/__tests__/reliability-interactions/merge-retry-rejection-parks-task.test.ts`, which also pins that every other refusal keeps its park.

**The mailbox `notice` vocabulary is one shared enum, and it stopped claiming hand-offs that did not happen (RUFU-408).** `deliverMailboxMessageOnce` returns the exported `MailboxNoticeOutcome` — `inserted` (this pass created the mailbox row), `deduped` (the window's idempotency key suppressed it), `unavailable` (no store wired, or it threw or stalled past the bound). Its previous answer collapsed the first two into `"delivered"`, so the five rows that record a `notice` key — `task:auto-merge-finalize-post-merge-gate-unreachable`, `task:review-convergence-escalation-notice`, the `notice` key on `task:reconcile-review-stall-notification`, and `notice` on `task:stall-park-release-withheld` / `task:merge-unrun-gate-park-no-action` — reported a fresh hand-off on every pass in which the mailbox had in fact suppressed one. Five places had also re-declared that two-value answer as their own literal union and were therefore typechecking against a copy of a contract the helper no longer implemented — the `review-escalation-notice`, `stall-park-release-notice`, and `unrun-gate-park-notice` signatures, `auto-merge-finalization`'s `PostMergeEvidenceNoticeOutcome`, and a local annotation in `self-healing.ts` whose value is written verbatim into `task:reconcile-review-stall-notification` — and all five name the exported type now, which is the only way a future widening reaches them. Nothing else about those rows changed: same event names, same key sets, same bounds. The one surviving `not-sent` is `auto-merge-finalization.ts`'s private `PostMergeEvidenceNoticeOutcome` for the refusal-episode path, where an arm genuinely has no terminal notice to send; the unreachable-gate announcement can never carry it. `inserted`-vs-`deduped` is also what makes the announcement row above boundable at all: `recorded` is true only on a pass that created an operator-visible record, so `task:auto-merge-finalize-post-merge-gate-unreachable` is written once per (card, gate, refusal, 6 h cooldown bucket) instead of once per auto-merge pass (measured on SANE-452: one row every ~28 s, each claiming `notice: delivered`). When no mailbox can be wired — the arm that makes the audit row the ONLY operator record — the bound is the shipped refusal authority (`shouldRecordFinalizationRefusal` over the type's membership in `BOUNDED_REFUSAL_TYPES`), keyed on the notice key so a rolled bucket is news again; it is deliberately not a new suppression map. `packages/engine/src/__tests__/auto-merge-finalization-unreachable-post-merge-gate.test.ts` pins one row per window, the suppression of the repeat, and the re-announcement after the bucket rolls.

**`task:reconcile-review-stall-notification` names why it stayed silent (RUFU-488).** The review-lane stall sweep's outcome vocabulary gained `withheld-for-owned-recovery`: a card whose wedge alert is silenced because durable row state proves a recovery lane is committed to it (an unapplied terminal-failure claim inside the grace window, or an already-delivered escalation) reports that outcome instead of a bare `unavailable`. Every declining row carries an optional fixed-enum `unavailableCause` beside the `outcome` it declined with - `auto-recovery-claim-outstanding`, `auto-recovery-escalation-delivered`, `scheduled-recovery-owner`, `live-read-failed`, `stale-terminal-descriptor`, `no-wedge-descriptor`, `settle-window-armed`, or `completion-held-or-rearmed` - so "someone else is handling this" and "nothing can handle this" are two different queryable answers. The rule behind the split: a bare budget `retry` is a permission, not a commitment (no production writer mints a claim), so a card the classifier merely permits to retry is no longer silenced (measured 2026-10-02: 112 `unavailable` rows across 29 review cards in a four-hour window, zero `delivered`). The row stays ids/counts/outcomes/enums-only - stall sentences, blocker prose, and error text never enter it - and the event remains prose-documented and outside the curated delivery-pipeline catalogue.

`task:merge-wait-retry-deferred` records the bounded auto-merge retry seam deferring a **wait-class** refusal instead of terminalizing it. The wait class is the set of merge refusals that mean "someone else is writing right now": contention on the integration-landing claim (RUFU-1148), contention on a workspace sub-repo land or merge-dispatch lease (including a pass that lost that lease), and the merge pump declining an enqueue because the card is already merge-active or capacity-deferred. Every one of these is already treated as a budget-neutral wait on the auto-merge pump's own branch, but the pump early-returns to `rejectMergeResolvers` whenever the request carries a resolver — which the graph's `merge` seam always does — so the wait reached the retry router as a rejection and was parked `AUTO_MERGE_RETRY_REJECTED:` + `status:"failed"`, a park no repair lane admits (measured on RUFU-1038: the card narrated the wait at 01:45:45 and was terminalized for the same claim at 01:46:01, then held its branch, worktree and file-scope lease for ~10 hours behind a claim row that had already been released; RUFU-670 is the `Merge enqueue rejected for <id>` producer). The deferral writes no `status`, `error`, or `mergeRetries` and burns no budget, so this row is the only durable trace of it. It uses the FN-9175 bounded best-effort emitter and records only `taskId`, `nodeId`, fixed `source` (`merge-retry`), fixed `outcome` (`deferred`), fixed `waitClass` (`integration-land-claim-busy` | `workspace-land-busy` | `workspace-dispatch-busy` | `workspace-dispatch-superseded` | `merge-enqueue-deferred`), and `holderTaskId` (the card whose burst is being waited on, or `null` when the refusal names none). The refusal sentence and errors stay on the card's History line; the lease key is excluded because it embeds a branch name. The matching side consumes the SAME exported literals the producers write (`packages/engine/src/merge/merge-wait-refusal.ts`), never a re-typed copy. It is intentionally outside the curated delivery-pipeline event catalogue.

`task:merge-unrun-gate-park-repaired` records one self-healing repair pass that actually cleared a review-lane card an earlier build had already terminalized over a never-ran gate (`status: "failed"` with an `AUTO_MERGE_RETRY_REJECTED:` or raw not-run refusal, and at least one required pre-merge gate holding no result row at all). The repair seeds a fresh run of that gate through the same idle-seed call the FN-9243 lane uses — the seed itself keeps its own `task:merge-unrun-pre-merge-gate-rerouted` row — and this row records the park outcome. It uses the FN-9175 bounded best-effort emitter and records only `taskId`, `workflowStepId`, `missingGateCount` (required gates with zero result rows, not the resolved required-gate count), fixed `source` (`self-healing`), and fixed `outcome`, which since RUFU-318 is **`repaired` only** — a withheld repair moved to its own event rather than sharing this row. The parked sentence, review findings, and errors are excluded. It is intentionally outside the curated delivery-pipeline event catalogue.

**One fixed enum joins the park-repair pair, and it changes no identity (RUFU-908).** The same two events - `task:merge-unrun-gate-park-repaired` and its withheld counterpart `task:merge-unrun-gate-park-no-action` - now carry one additional fixed `evidenceState` key (`never-ran` | `evidence-wiped`) filled from `findGateEvidenceWipedRequiredStepIds`, which resolves through the merge door's own evaluator call. It separates a required gate that genuinely never ran from one whose completion record a reopen move destroyed (the move seam's durable `sourceMetadata["gate-evidence-wiped"]` witness). The class is ids/counts/fixed-enums only: no gate prose, no verdict text, no fingerprint enters the row, and no dedupe identity gained a key - a class inside a wait identity would make every poll a new episode. The mailbox notice metadata gains nothing, and `UNRUN_GATE_PARK_REFUSAL_REASONS` gained no value: the refusal vocabulary is unchanged, only which remedy a sentence names. Deliberately outside the curated delivery-pipeline catalogue, documented here as prose per the RUFU-279 / RUFU-462 precedent; `run-audit-catalogue.test.ts` locks the tables table-for-table and gained no row.

`task:merge-unrun-gate-park-no-action` is RUFU-318's withheld-repair companion for the same arm: the seed was refused, or the fenced park clear found the live row had drifted, so the repair was NOT made and the card stays parked. Before it, a refusal was recorded only as a `-repaired` row carrying a refusal outcome, deduped on an unbucketed in-process key — one row per engine lifetime, with no task-log line and no notice, while the seed-attempt row `task:merge-unrun-pre-merge-gate-rerouted` (which records the attempt regardless of outcome) made the lane look healthy. That silence is how a nine-day withheld repair stayed undiagnosed: with nothing on the card and one swallowed audit row, the only evidence left pointed at the guard list, so the refusal was read as a guard decision. RUFU-318's own forensics found the real cause was further upstream — the card's id resolved on no board read at all (only its on-disk mirror survived, which is RUFU-283's `task:vanished-work` class), so the arm never enumerated it and no refusal row of either kind could exist. The pair makes "refused" and "absent" distinguishable; the seed-attempt row alone could not. The row records only `taskId`, `workflowStepId` (the gate named by the seed result or the park's own missing-gate list), `missingGateCount`, fixed `parkShape` (`retry-rejected` | `raw-blocker`), fixed `outcome` (`seed-refused` | `signature-drift`), fixed `refusalReason` (the closed refusal vocabulary as enumerated by `UNRUN_GATE_PARK_REFUSAL_REASONS`: the seed's `rerun-budget-exhausted` / `active-continuation` / `continuation-hold-budget-exhausted` / `no-unrun-gate` / `no-review-route` / `not-singular` / `operator-held` / `already-landed` / `reviewer-attempt-live` / `reroute-budget-parked` / `unreported-dispatch-budget-exhausted` / `plan-review-terminal-no-op` (RUFU-1026: the card's Plan Review accepted a terminal close, so no content gate may be seeded for it) / `workflow-selection-changed`, plus `park-signature-drift`), fixed `notice` (`inserted` | `deduped` | `unavailable` — the shared `MailboxNoticeOutcome`; RUFU-408 replaced the retired `delivered` here, so a row can no longer claim a fresh hand-off on a pass the mailbox key suppressed), fixed `source` (`self-healing`), and `withheldAgeMs` — the park's age measured from its own `updatedAt`, present only when the clock parses. The refusal sentence, blocker text, review findings, and errors are excluded; the discriminated seed result makes a success reason unrepresentable in a refusal row. The key is bucketed by the shared `WEDGE_RENOTIFY_COOLDOWN_MS` (6 h) window, so a refusal persisting across passes is re-announced per window instead of once per process, and it never shares an identity with the `-repaired` row. It is emitted through the FN-9175 bounded seam and is intentionally outside the curated delivery-pipeline event catalogue. The same pass writes a `[unrun-gate-park-withheld]` History line through the store's windowed once-seam (`logEntryOnce`, fallback `logEntry` + bounded process-local key) so the refusal is readable on the card without the audit store, and one mailbox notice per window (`system:unrun-gate-park-withheld:<taskId>:<outcome>:<refusalReason>:<gate>:<window>`) — deliberately not a `NotificationService` wedge, because a card already holding a `terminal-failed` wedge has no new stall code to introduce.

**The merge door can now author the park itself, and it adds no event to do it (RUFU-499).** A card whose required pre-merge gate holds zero result rows used to be refused by the merge lane with one log line and nothing else: `status` stayed `null`, `mergeRetries` was untouched, and the stall classifier deliberately reports no stall code for this blocker class, so the deferral had no owner and no surface. Both doors that raise the refusal - the queue-admission return from `resolveMergeGateBlocker` (where the measured episode lived, because the drain never dispatches a card carrying that blocker) and the typed `PreMergeStepsNotRunError` arm in the dispatch - now reach ONE escalation that writes a `logEntryOnce`-bounded History line per episode and, once the seed lane's own continuation-hold ledger is provably spent AND its holder is provably unserved, parks the card `status: "failed"` on `CONTINUATION_HOLD_BUDGET_EXHAUSTED:` plus the canonical not-run blocker - the exact shape `isRecoverableUnrunGatePark` already admits, so the existing owner (`task:merge-unrun-gate-park-repaired` / `task:merge-unrun-gate-park-no-action`) reads this park on its next pass instead of a new recovery class being invented. Nothing is emitted for the park itself: the door already emits `task:merge-unrun-pre-merge-gate-rerouted` with `source: "merge-gate"` on the transition into a refusal (RUFU-655's bound), and RUFU-490's `continuation-hold-budget-exhausted` reason on that row names the same condition the park re-proves from live rows, so a second row per pass would only restate the refusal that bound exists to quiet. The card-side trail is the two bounded outcomes `MergeDeferredPendingPreMergeSteps` (keyed on the missing-gate set, so one pass tripping both doors is one line) and `MergeDeferredPendingPreMergeStepsExhausted` (keyed on the gate whose ledger was spent, naming the struck-holder count and the last holder key). Gate ids, holder keys, and the seed lane's refusal reason live on those History lines and never enter run-audit; the parked `error` deliberately ends at the canonical blocker sentence, because `isRecoverableUnrunGatePark` matches it by suffix and an appended gate id would orphan the card from its own recovery.

`task:graph-failure-after-handoff-honored` records the graph-failure sink honoring a completed handoff instead of terminalizing it: an execute-family node (execute / step-execute) failed for a row that was already in the workflow's resolved review lane with all plan steps done, `status`/`error` null, and not user-paused, so the card is left exactly as found (under `autoMerge: false`, `in-review` is terminal-until-human). Emitted through the bounded best-effort seam with IDs and a fixed reason only: `taskId`, `nodeId` (the failing execute-family node, `"unknown"` when the graph recorded none), `column` (the resolved review lane the card is honored in), and fixed `reason: "work-complete-handoff"`; the benign log sentence, failure text, and token totals never enter run-audit. It is intentionally outside the curated delivery-pipeline event catalogue.

### Execution re-arm of a stuck step (RUFU-308)

`task:execution-rearmed` records that a failed `step-execute` node was granted re-entry at the same node without a lifecycle move — the row is the only durable proof the re-entry happened, because an execution re-arm deliberately writes no lane change. It is emitted through the FN-9175 bounded best-effort seam (agent id from the engine run context, falling back to `executor`, with a synthetic `execution-rearm:<taskId>` run id) and records only `taskId`, `nodeId`, fixed `reason` from the closed set `step-failed` / `self-healing-stranded-recovery` / `self-healing-session-recovery` / `self-healing-worktree-reclaim` / `unclassified`, `attempt`, `attemptLimit`, fixed `evidence: "occupied"`, and fixed `outcome: "rearmed"`. `evidence` can only ever read `occupied` because that is the sole verdict that grants the action; the per-checkout verdict list (`repo=empty` etc.) stays on the task-log sentence and never enters run-audit, which holds no path, diff, or error text. It is intentionally outside the curated delivery-pipeline event catalogue. RUFU-1027 added the reachability contract, and the query that finds this class again: within one card's episode the `attempt` key must read 1, 2, 3, 4 and then be followed by exactly one `task:execution-rearm-exhausted`. A run of `attempt: 1` rows with no exhaustion row is not a healthy card recovering repeatedly - it is the bound being recomputed from fields the bounded loop itself rewrites (measured: 327 such rows on one card in 24 h while the ceiling of 4 was never once reached). The register therefore lives in `sourceMetadata.executionRearmEpisode`, where the stale-merge-state cleanup cannot delete it, and the signature names only node, step ledger, and evidence class.

`task:execution-rearm-exhausted` records the one terminal park that ends a bounded re-arm episode: the card is left in its current lane with `EXECUTION_REARM_EXHAUSTED:` and one operator notice. It records only `taskId`, `nodeId` (`"unknown"` when the graph recorded none), fixed `reason` (`no-progress` when re-arms produced no step progress, `no-evidence` when recovery passes kept finding no worktree evidence to preserve), `attempt`, `refusal`, `attemptLimit`, `refusalLimit`, `column` (the lane the card stays in), and fixed `outcome: "exhausted"`. The park is sticky, so a card that keeps being polled after exhaustion writes no further row and no further notice; the notice dedupe is `logEntryOnce`, not an in-process set. Exhaustion detail sentences, error text, and worktree paths are excluded. It is intentionally outside the curated delivery-pipeline event catalogue.

`task:execution-rearm-park-marker-cleared` records a DISTURBANCE, not a lifecycle decision (RUFU-1028): a writer
that does not own the park cleared the badge the park is announced with, while the episode that binds the card
stayed in place. The measurement that motivated it: an exhausted card parked at 15:36:29 with its History line
appended, a generic unclassified-failure retry ran at 15:53:25, the execute-preflight stale-merge cleanup nulled
`status` and `error`, and the next pass restarted the identical question at attempt 1 — 44
`task:execution-rearmed` rows in 109 minutes, ceiling exhaustions at 15:36 and 15:52, and a third unbounded
stretch after 16:04. Neither `cleanupMergeStateForReverification` nor the review-scoped `task-column-restart`
was designed to stop at that boundary and neither ever did; what was missing is that a single pass is invisible
while the reset is self-cancelling, so this row names the observation and nothing else. Metadata is
ids/counts/fixed enums only — `taskId`, `outcome` (`marker-cleared`), `observedFrom` (`rearm-claim` /
`merge-reset`), `resetSource` (`execute-preflight` / `lane-return` / `unknown`), `attempt`, `refusal`,
`attemptLimit`, `refusalLimit`, `parkHeld` — with no error sentence, no reset message, no path, and no step-
ledger text. The announcement is bounded by the task-History write it accompanies, so a reset that runs on every
dispatch cannot announce on every dispatch; the audit row appears only when that append was accepted, which is
the `logEntryOnce` window and nothing else. Telemetry never releases the park: the row records a question an
earlier pass asked and no later pass answered, which is what a disturbance is.

### Assignee transfer teardown and heartbeat wake dedup

`task:assignee-transfer-abort` records one bounded row per ownership-transfer teardown decision (RUFU-260). It fires whenever a card with a previous owner is re-assigned or un-assigned, so the row documents what the engine did about the previous owner's live execution session rather than merely that ownership moved. The row targets the task id and sets `agentId` to the **previous** owner with a synthetic run id, so operator support can answer "why did this agent's session die mid-card?" by querying either the card or the agent. Metadata is IDs and fixed outcomes only: `outcome` (the fixed enum `aborted` — the previous owner had a live surface and it was torn down with `abortSource = abort-in-flight:assignee-transfer`; `column-binding-deferred` — the live session is staffed by a column-agent principal equal to the previous owner, so the column binding governs and the existing watcher keeps the session; `no-live-surface` — the card had no in-flight session or child process to dispose), `previousOwnerId`, `newOwnerId` (`null` for an un-assignment), and `reviewLaneSessionPreserved` — true only when the card sat in a review lane and a live prompt-lane (workflow-step) session was deliberately left running instead of aborted, because an assignee change must not destroy the review gate's own session (an interrupted review emits no verdict and wedges that required pre-merge gate for operator bypass). A deferred or no-live-surface teardown records the same row: it is a completed outcome, not a failure. Assignee display names, task titles, prompts, session or worktree content, worktree paths, and error prose are never recorded; the greppable abort reason lives in the abort provenance, not in metadata. The write uses the FN-9175 bounded best-effort seam, so an absent, throwing, or hanging audit sink can never delay or fail the teardown nor hold the per-task disposal barrier that the new owner's heartbeat wake awaits. It is intentionally outside the curated delivery-pipeline event catalogue.

`task:heartbeat-wake-deduped` records a heartbeat wake that found a run already in flight for the same `(agent, goal)` pair and returned that run's identity instead of starting a second concurrent session on the same goal (RUFU-260). Metadata is IDs and a fixed outcome only: `outcome: "deduped"`, `taskId` (the goal the wake was asked to work), and `runId` — the pre-existing in-flight run whose identity the caller received. Target is the task id and `agentId` is the waking agent. The goal's text, prompt content, agent names, and run output are never recorded. The audit sink is the `TaskStore` (the `AgentStore` has no audit surface) and the bounded seam absorbs an absent sink as `absent`, which is never a failure of the wake; a dedup decision is recorded without ending, moving, or re-claiming the run that is already in flight. It is intentionally outside the curated delivery-pipeline event catalogue.

`agent:assignment-wake-suppressed` records a heartbeat wake the assignment lane withheld because the identical observable delta had already been delivered to that agent inside the suppression window (RUFU-411). This is the ONLY suppression on the assignment lane and it is shared by both delivery arms — the immediate `agent:assigned` arrival and the deferred arrival re-evaluated at the run-completion edge — so the two arms cannot disagree about what "nothing changed" means. It exists because the storm it reports was invisible in both directions: the card carried no trace of a wake (the run exited as a correct no-op), and the engine carried no trace of the wakes it had already delivered, so "why did this agent burn every slot on a card with nothing to do?" was unanswerable after the fact. Metadata is IDs, counts, and fixed enums only: `outcome: "unchanged-delta"`, `taskId` (the goal the wake was withheld for), `arm` (`immediate` | `drain`, which of the two arrival paths asked the question — they fail differently in the field: the immediate arm needs a fresh `agent:assigned` event, the drain arm needs only a completion edge), `priorFiredAt` (ISO instant of the delivery being repeated, which is what makes the wait measurable), and `suppressedCount` (how many arrivals this one row stands for). Target is the task id and `agentId` is the agent whose wake was withheld, with a synthetic run id, so the row is answerable from either the card or the agent. Comment ids, card titles, prompt text, rendered wake deltas, and error prose are never recorded. One row is written per suppression EPISODE, never zero and never one per poll: the first suppression of a given (agent, goal, delta) always announces itself, and an ongoing episode re-announces at most once per window, which is what keeps 50 polls of a parked card from flooding the store while `suppressedCount` still reports how many arrivals the collapsed row stood for. The `TaskStore` is the sink (the `AgentStore` has no audit surface) and the write uses the FN-9175 bounded best-effort seam, so an absent, throwing, or hanging sink can never alter, delay, or replace the dispatch decision it is reporting on — a telemetry failure must not become the wake storm it exists to measure. This event is deliberately NOT a new key or a new value on `task:heartbeat-wake-deduped`: that event's dedupe is keyed by the in-flight run and is orthogonal by contract, and mixing a delivered-nothing suppression into it would make neither countable. It is intentionally outside the curated delivery-pipeline event catalogue.

### Plan Review replan session budget
`task:plan-replan-session-failure-budget` records one accounting decision inside a live Plan Review `REVISE` episode — the window where the graph has already granted a spec-revision replan and the planner session is expected to rewrite `PROMPT.md`. RUFU-251 added it because a planner session that ended without producing a specification update consumed none of the Plan Review replan budget: it rebound through the filesystem-twin recovery counter only, and a card could loop plan → Plan Review → replan indefinitely while each turn consumed zero budget. Metadata is IDs, counts, and fixed outcomes only: `taskId`, `revisionKey` (the Plan Review revision key, `plan-review`), `attempt` (the turn this decision lands on, including the turn being decided), `cap` (the same ceiling the graph's remediation seam enforces, derived from the Plan Review workflow/node budget, `planReviewReplanCap`, and the shared absolute revision cap — never a second ledger), `remaining`, and fixed `outcome`:

- `consumed` — the session failure was charged to the shared revision-keyed ledger, so the card stays inside the bounded replan loop.
- `exhausted` — the turn was refused; the card is parked through the existing `plan-review-replan-cap` operator surface and no further planner session is dispatched.
- `spec-complete-recycled` — the planner session ended with the specification already complete and valid, so the card is released back to the Plan Review gate instead of consuming a turn. No marker is written for this shape, because the marker grammar is also the counter grammar.

The whole event is `REVISE`-episode scoped, and RUFU-527 is the change that had to keep it that way while widening what may be released: the release door no longer asks for a reviewer projection, so this ledger's own episode test is the only thing standing between a no-projection release and a charged turn. A card whose `workflowStepResults` is empty (Plan Review never ran, or recorded no row) that releases a complete unchanged spec therefore writes NO row of this event at all — the recycled emit sits inside the episode branch, not on the release path — and a query for this event answers only "what did the Plan Review ledger decide", never "did a plan release". Counts of one therefore mean one ledger decision, and the absence of a row is the honest signal for both an unplanned-card release and a first-pass plan; release notices live on the card's History line, not here.

The emitted row never contains prompt text, reviewer feedback, validation diagnostics, error text, or paths. A charged turn is additionally recorded as a `Workflow revision key: plan-review` task-log marker — the same ledger shape the graph's remediation seam appends — which is what makes the two accounting paths agree without a second persisted field. `SPEC_STALENESS_RECOVERY_EXHAUSTED:` is the operator-visible park sentence for the sibling bound RUFU-251 added (the scheduler's spec-staleness rebound now shares the planning recovery budget instead of writing unbounded `needs-replan` states); it is a task error prefix, not an event type. Both events are intentionally outside the curated delivery-pipeline event catalogue.

### Task branch base resolution

<!--
FNXC:TaskBaseResolution 2026-09-16-03:55:
RUFU-245 anchors every fresh task branch to the LOCAL integration ref (the local default branch)
and records the acquisition decision on the existing FN-9164 event. Divergence is proven from
already-available refs only — the resolver never fetches/pulls/merges, because reconciling a
diverged local default is an operator decision. The refusal sentence carries the branch names for
the operator, so the run-audit row must stay ids/outcomes-only and never echo them.
-->
`worktree:workspace-repo-base-branch` is the single base-resolution event (FN-9164). RUFU-245 added the acquisition-decision row: the worktree-acquisition gate emits exactly one row per fresh create with `stage: "acquire"` and `source: "local-integration"`, before any branch creation. `repoRelPath` is optional and present only for workspace per-repo resolutions; single-repo resolutions omit it. The `outcome` enum is `resolved-local-base` (branch anchored to the local integration SHA), `refused-diverged` (local and remote-tracking integration refs are proven to have diverged, acquisition refused), `skipped-remote-unresolvable` (the remote side could not be read, so acquisition proceeds fail-open), and `skipped-remote-rebase-disabled` (`worktreeRebaseBeforeMerge === false`, no remote participates). Metadata stays ids/counts/fixed enums only — `taskId`, optional `repoRelPath`, `stage`, `source`, `outcome`, optional `fallbackReason` — and branch/ref names and SHAs never enter metadata or `target`. The emit uses the existing bounded best-effort seam and is intentionally outside the curated delivery-pipeline event catalogue.

`TASK_BASE_DIVERGED:` is the operator-visible refusal sentence for proven divergence, not a new event type. It means the local integration ref (e.g. `main`) and its remote-tracking counterpart (e.g. `origin/main`) each carry commits the other lacks — proven with `git merge-base --is-ancestor` against already-fetched refs, never a fresh fetch. Remedy: the operator pulls (or pushes) the local default branch to reconcile it with the remote, then retries the card. All four acquisition entry points — the executor (`run-implementation`), the durable-agent heartbeat, the merger, and the workflow graph-node custom-node entry — surface the identical refusal and park the task `failed` with it; none of them consumes the branch-conflict `recoveryRetryCount` budget, emits the acquisition-exhaustion message, or calls `onTaskAcquisitionExhausted`, because divergence is a human reconciliation decision, not a retryable branch conflict. Ahead-only, behind-only, and aligned repos are never refused: a strictly-behind linear remote still receives the FN-8839 post-create linear rebase; only a rebase target proven to have diverged is skipped (the fresh branch keeps its local base).

<!--
FNXC:WorkspaceRootMember 2026-09-28-08:41 (RUFU-390): documents the reuse event emitted when a
configured workspace member resolves to the workspace root repository.

FNXC:WorkspaceRootMember 2026-12-11-09:37 (RUFU-568): the same reuse event gained a second fixed outcome value.
A workspace member that is a git submodule of the root (its own repository/toplevel) or that shares the
root's git common-dir because the submodule is not initialized in the task worktree falls through the
toplevel-only probe to `git worktree add`, which refuses when the task branch is already registered live
at the primary checkout's submodule path. The member-claim arm now repoints the persisted workspace
worktree entry at the live holder instead, and reports that reuse with `outcome: "reused-member-claim"`;
the root arm keeps `reused-registered-worktree`. Both arms share the same metadata contract.
-->
`worktree:workspace-root-member-reused` records one workspace acquisition in which the configured member directory resolved to the workspace root repository (git walked up from `<root>/<member>` to `<root>`), or resolved to a submodule member (own repository/toplevel, or sharing the root's git common-dir because the submodule is uninitialized in the task worktree) whose task branch was already registered live in the member's resolved registry, so the member entry was repointed at the registered worktree that already holds the task branch instead of creating a second worktree of the same repository and branch. Metadata is ids and a fixed outcome only (`taskId`, `repoRelPath`, `outcome`), where `outcome` is `reused-registered-worktree` (the RUFU-390 root arm: the member resolved to the workspace root repository) or `reused-member-claim` (RUFU-568's member-claim arm: a submodule-member or shared-common-dir shape repointed to a live holder at the member's resolved repository); a registered holder whose path no longer exists is never repointed here (dead-registration adoption is a separate recovery's scope). The reused path and branch name live on the task row and the task log, never in this row. The emit uses the FN-9175 bounded seam, so telemetry cannot alter or delay the acquisition.

<!--
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379): the pair that replaced the gitlink-member
acquisition loop. Documented as prose beside the RUFU-390 paragraph above rather than as catalogue table
rows, for the same reason that paragraph is: the curated delivery-pipeline catalogue is locked
table-for-table against this file by `run-audit-catalogue.test.ts`, and a workspace-member diagnostic is
not a delivery-pipeline stage.
-->
`worktree:workspace-member-blocked` records the one bounded terminal state a workspace member acquisition reaches when no automatic path can repair the member, replacing what used to be a silent per-dispatch loop. Before this event existed, the same card logged the same `is missing/unusable` sentence once per dispatch (measured: twelve times for one card between 2026-09-26T18:47Z and 2026-09-27T21:21Z) while leaving no new state anywhere, so the board looked merely slow rather than stuck. Metadata is ids and fixed enums only (`taskId`, `repoRelPath`, `code`, `ownership`, `presence`, `column`, `resumeNodeId`, `gitlinkSha`, `headSha`), where `code` is one of `workspace-member-uninitialized`, `workspace-member-identity-indeterminate`, `workspace-member-gitlink-sync-failed`, `workspace-member-release-refused`, `ownership` is one of `root-administration`/`member-administration`/`phantom`/`unknown`, and `presence` is one of `absent`/`materialized`/`uninitialized`/`unreadable`. `gitlinkSha` is the commit the superproject records for the member and `headSha` the commit its checkout actually holds, `null` when there is no readable HEAD: which of the two moved IS the operator's question at this card, and a dispatch that never reached the executor leaves this row as the only record of that disagreement. The member's absolute path, the enclosing superproject's path, and any git stderr are excluded from both metadata and target: the remedy sentence lives on the task's durable external block and its History line, where an operator reads it. The row is emitted beside the freeze (`buildTaskExternalBlockPatch`, origin `project-configuration`), which retains column, steps, worktree, and branch so Retry resumes at the same node instead of restarting. The emission is bounded per unchanged episode: the signature is `(repoRelPath, code, gitlinkSha, headSha)` held in the task's `sourceMetadata` under a single key, so a dispatch that finds the identical block standing writes no row, no History line, and no task update, and a re-announcement happens at most once per 15-minute refresh floor. The bound carries no counter, because a growing counter in an unchanged condition is the repetition being reported. A changed sha is a new episode and announces immediately — the sha pair, not the elapsed time, is what tells an operator that a repair attempt actually moved something. Emission is the FN-9175 bounded seam, so telemetry can never become what fails the acquisition.

`worktree:workspace-member-gitlink-synced` records the repair that replaced the false "unusable" verdict, so the fix's success is countable and not only its failure: a member whose HEAD disagrees with the gitlink its superproject records is synced to it and reused, instead of being declared missing and re-acquired forever. Metadata is `taskId`, `repoRelPath`, and the two shas (`from`, `to`); `from` is the HEAD the member held BEFORE the sync, which the post-sync identity can no longer report. The branch, the member path, and the command output never enter the row. A member that was already aligned emits nothing, so the row counts real movements. The sync is fast-forward-only by construction: the drift is classified ahead of any mutation (`behind` / `ahead` / `diverged` / `unknown`) and only a detached member that is purely BEHIND its recorded gitlink is ever moved, because a gitlink that disagrees with its member's HEAD is the NORMAL state for a card implementing inside a submodule — the engine refuses to stage gitlink updates — and rewinding such a checkout destroys the commits the card exists to produce. A member that is ahead, diverged, on a named branch, or whose direction cannot be proven is reused exactly where it stands with no movement and no row of its own, and the disagreement surfaces in the review diff instead.

### Cross-project handoff

<!--
FNXC:CrossProjectHandoff 2026-09-09-11:37:
RUFU-203 transfer audit pair. The success event distinguishes `created` from `deduplicated` so a
retried transfer that correctly reused its deterministic claim is visible as a no-op, not a second
handoff; the failure event's fixed reason enum is the only representation of the refusal — error
prose (which can embed project paths or store messages) never enters run-audit.
-->
`task:cross-project-handoff` records a completed cross-project transfer (copy-with-cross-reference) from the source project's store, and `task:cross-project-handoff-failed` records a refused or failed attempt. Metadata is ids/counts/fixed outcomes only: `sourceProjectId`, `sourceTaskId`, `targetProjectId`, `targetTaskId` (when a target card exists or was reused), `outcome` (`created` / `deduplicated` on success, `failed` on failure), `attachmentCount` and `skippedAttachmentCount` on success, and a fixed `reason` enum on failure (`target-unresolvable`, `attachment-copy-failed`, `store-write-failed`, plus the four platform-defect creation-lane codes `platform-handoff-same-project`, `platform-handoff-unsupported-lane`, `platform-handoff-park-failed`; an unconfigured platform handoff writes no row because there is no target to attribute). Neither event records titles, descriptions, attachment names, or error text. Both use the FN-9175 bounded best-effort seam so a hostile telemetry sink cannot alter or delay the transfer response, and they are intentionally outside the curated delivery-pipeline event catalogue.

<!--
FNXC:PlatformHandoff 2026-12-11-00:00:
RUFU-227 adds the creation-time platform-defect lane on top of the RUFU-203 GUI transfer.
Documented here as prose on the same pair, not as new events: one refusal vocabulary and
one audit pair serve both lanes.
-->
The `agentId` attribution on both events names the emitting lane: the GUI **Transfer to project…** route keeps the historical `dashboard-api` literal (its rows stayed byte-identical through the RUFU-227 relocation of the handoff core into `@fusion/core`), while the platform-defect creation lane passes its own lane attribution (engine tool factory, planner session, or pi extension). The source card parked after a platform handoff writes no additional event of its own: the park is an additive `pauseTask` write, and a park failure after a successful copy is reported on this pair as `platform-handoff-park-failed` alongside the successful `task:cross-project-handoff` row, so copy-succeeded-plus-named-failure never reads as plain success.

`task:reconcile-absent-branch-landed` records an ownership-trailer-proven review card finalized after its branch was cleaned up. `task:reconcile-absent-branch-unproven` records a skipped absent-branch candidate. Metadata is IDs and fixed outcomes only: task id, source (`self-healing` or `manual`), branch/base branch identifiers, merge SHA/strategy or fixed reason, and ownership-proof classification; it never contains commit subjects, diffs, or reviewer text. Both emissions use the FN-9175 bounded best-effort engine seam, so hostile sinks cannot alter reconciliation. The unproven event is deduplicated per manager only after its audit write records successfully, allowing a failed audit write to be retried.

<!--
FNXC:StallParkMergeRecovery 2026-12-09-15:00 (RUFU-403):
The singular engine-stall-park merge recovery joins the absent-branch family as prose, matching the
FN-9304 siblings' placement outside the curated delivery-pipeline tables.
-->
`task:reconcile-absent-branch-park-repaired` records one merge recovery attempt on a SINGULAR card the engine's own `in-review-stall-deadlock` park was holding while its recorded worktree was gone (RUFU-403). The sweep arm admits the class by authorship alone — `isEngineAuthoredInReviewStallPark`, never `userPaused`, never a foreign pause reason — and routes it through the same FN-9304 fence: the landed leg finalizes and clears all four park fields in the fence's own CAS write; the not-landed leg clears the park in one all-or-nothing write, re-creates the worktree through the acquisition seam, and re-enqueues the merge. Metadata is ids, the recorded branch identifier, and the fixed outcome enum `landed-finalized` | `cleared-requeued` | `signature-drift` | `gate-refused` | `auto-merge-off` | `worktree-recreate-failed` | `worktree-recreate-unwired` | `enqueue-refused` only; refusal sentences, verdicts, findings, and worktree paths never enter the row. Successes always emit; repeated non-successes dedupe per (card, outcome) with the key claimed only after the audit write records, so a sink-refused row is retried rather than swallowed. The event is intentionally outside the curated delivery-pipeline event catalogue, beside its `task:reconcile-absent-branch-*` siblings.

### The status-none idle review card that no actor owned

`task:reconcile-status-none-idle-review-rearm` records one recovery attempt on the UNPARKED sibling of the class above (RUFU-1466): a review-lane card whose steps are all done/skipped, whose approved gate rows carry a `reviewInputFingerprint`, whose recorded worktree is gone, and which carries no park, no error, no live owner, and no scheduled merge continuation. `status: null` with `mergeDetails` null means no actor exists to enqueue its merge, and every retry surface's reset ends at "card stayed in review" without scheduling anything — measured 2026-12-14: eight such cards (root RUFU-847, 13 commits on `fusion/rufu-847`, idle 25 h), each holding a file-scope lease that blocked the delivery chain behind it. The arm lives in the same absent-branch sweep, immediately after the RUFU-403 arm (which owns PARKED cards, so the two cannot both claim one card), and re-derives its whole class from any live row: singular, review lane, auto-merge on, no live owner (the canonical liveness triple plus merge-lane ownership), past a 30-minute staleness floor, and the worktree probe answering missing — a probe that refuses reads as USABLE and skips (the RUFU-425 honest-absence rule). The recovery restores the checkout through the engine's own `acquireTaskWorktree` seam (never a manual worktree), consults the merge door ON THE RESTORED ROW — the RUFU-403 lane consults BEFORE re-creating the worktree and therefore cannot admit this shape; that inversion is why the cards stayed refused — and re-enqueues the merge lane through the fenced merge seam only when the door's blocker is cleared. A named blocker is the honest terminal for the pass (`door-still-blocked`): one windowed History line names it and the merge lane is never dispatched to refuse the same card again; a consult that cannot answer (unresolvable gate, unavailable descriptor, throwing read) defers to the merge lane, which consults the same door at dispatch time. The EXISTING merge door then re-compares the standing `reviewInputFingerprint` against the now-computable descriptor — match merges, mismatch refuses `stale-content` by name, absent identity keeps refusing `unprovable-content`, by name. The door's semantics are unchanged; restoration only makes the descriptor computable again, and the recovery lane routes while the door decides. Metadata is ids, the recorded branch identifier, and the fixed outcome enum `rearmed` | `door-still-blocked` | `worktree-recreate-failed` | `enqueue-refused` | `attempt-budget-exhausted` only; refusal sentences, verdicts, findings, and worktree paths never enter the row (the door's blocker sentence lives on the card's windowed History line, where prose belongs). Successes always emit; repeated non-successes dedupe per (card, outcome) with the key claimed only after the audit write records (the RUFU-403 discipline). The per-card budget is a `statusNoneIdleReviewRearm` episode in `sourceMetadata` (3 attempts, spent BEFORE the action so a crash mid-acquire does not refund): after it the class goes quiet with one deduped row and one History line, and the operator's Retry stays the only door. The engine-backed retry surfaces fire the same recovery for ONE card immediately — `SelfHealingManager.recoverStatusNoneIdleReviewTaskById` is called by the dashboard's review-evidence in-place arm and by `resetInReviewMergeRetry` (the chat/agent tool path) after a successful reset, skipping only the staleness floor (an explicit operator reset IS the handoff signal) and honoring every other refusal and the budget; CLI/extension resets are drained by the sweep within one maintenance cycle. The event is intentionally outside the curated delivery-pipeline event catalogue, beside its `task:reconcile-absent-branch-*` siblings.

### Compaction honesty event

`task:compaction-no-progress` records a context compaction that pi ran to completion (it returned a summary and appended the CompactionEntry) but deterministically did not shrink the context (tokens-after >= tokens-before), so the executor must not treat it as reclaimed headroom. Both executor lanes that consume `compactSessionContext` emit it — the loop-detected compact-and-resume recovery and the token-cap callback — distinguished only by their `source` (`loop-recovery` / `token-cap`). Metadata is ids/counts/fixed enums only: `source`, `tokensBefore`, `tokensAfter`, and `basis` (`pi-reported` when pi supplied the after-count, `pure-estimate` when it was recomputed with pi's per-message estimator). No summary text, prompt content, or error prose is ever recorded. Both lanes emit through the FN-9175 bounded best-effort seam so a hostile telemetry sink can neither block the refusal nor change the recovery decision, and the event is intentionally outside the curated delivery-pipeline event catalogue.

### Chat session handoff

<!--
FNXC:ChatHandoff 2026-09-10-01:13:
RUFU-199 Direct-chat handoff audit pair, catalogued here because `docs/run-audit.md` is the audit
reference a query starts from. The success event covers BOTH the briefed and the degraded primer —
honest degradation still creates the handoff — so `degraded-created` is a success outcome, not a
failure. The failure event fires before any rows are written (a refusal) or after the archival
compensation (child discarded, source left active), which is why `outcome` and `refusalCode` are
separate keys rather than one merged code.
-->
`chat:handoff-session-created` records a Direct-chat handoff that completed (the source was archived and a continuation session was created), and `chat:handoff-session-failed` records a refused handoff (before any rows are written) or the archival-failure compensation (the half-built child is discarded and the source stays active). A created row is filed under the continuation the operator now types into (`chat:<childSessionId>`); a failed row is filed under the source they clicked (`chat:<sourceSessionId>`), because that is the session whose action failed. Metadata is ids/counts/fixed enums only: `fromSessionId`, `toSessionId` on success, `outcome` (`created` / `degraded-created` on success, `refused` / `archival-failed` on failure; `summarizer-failed` is declared in the contract but unreachable in v1, since a briefing failure degrades rather than refuses), a fixed `refusalCode` (`not-found`, `disabled`, `room-unsupported`, `cli-backed-unsupported`, `task-planner-unsupported`, `source-not-active`, `generation-in-progress`, `unknown-model`, `archival-failed`), plus `messageCount` and `summaryChars` where measured. Neither event records the conversation transcript, the generated briefing text, or a refusal sentence — those live on the primer message row and the HTTP error respectively. Both emit through the FN-9175 bounded best-effort seam (`emitBoundedRunAudit`, `agentId: "chat-handoff"`) so telemetry can never decide whether a handoff lands, and they are intentionally outside the curated delivery-pipeline event catalogue.

### Stale in-flight chat generation recovery

<!--
FNXC:ChatInterruptedRecovery 2026-09-22-00:55:
Catalogued here because `docs/run-audit.md` is the audit reference a query starts from, and this pair
was undocumented until RUFU-256: the sweep landed in RUFU-144 and gained materialize + auto-continue
later, but its audit rows were never written down. Two facts are easy to get wrong when querying. The
row is filed once per sweep PASS under the literal `chat-sessions` target, not per `chat:<sessionId>`,
so the affected ids ride in metadata and are capped at 20. And `materializedCount` counts rows actually
persisted, so it is legitimately below `count` when an interrupted row could not be written even though
its stale flag was cleared. The restart auto-continue is deliberately NOT an audit event — its input is
transcript content, which is never audit metadata — so a query must not go looking for one.
RUFU-510 added two engine-free emitters of the SAME two events (store-open and pause-time passes);
they record nothing the engine pass does not, but a query counting rows by `agentId` now has three
producers.
-->
`chat:stale-in-flight-generation-cleared` records a pass of the `reconcile-stale-in-flight-chat-generations` sweep (registered in both startup recovery and maintenance batch 1) that cleared at least one stale `project.chat_sessions.in_flight_generation` flag, and deduped `chat:stale-in-flight-generation-no-action` records a pass where candidates existed but none had aged past the floor. A generation is a candidate when its session is generating and its staleness reference — the snapshot's `startedAt`, falling back to the session's `updated_at` for legacy rows that predate `startedAt` — parses as a finite time and is older than the 30-minute floor; a row whose age cannot be proven is **never** cleared. Metadata is ids/counts/outcomes only: `count` (flags cleared), `sessionIds` capped at 20 (so a wide fan-out still reports the true `count` with a truncated id list), `outcome` (`cleared` / `no-action`), and `materializedCount` — the cleared checkpoints that carried evidence of work (streamed text, streamed thinking, or a completed tool call) and were therefore recovered as an `interrupted` assistant row rather than silently dropped. `materializedCount` is never greater than `count`: the flag is cleared before the row is written, so a session whose interrupted row failed to persist counts in `count` but not in `materializedCount`, and an evidence-free checkpoint is intentionally a plain clear with nothing to resume. The no-action row is emitted once per manager and re-armed by the next cleared pass, so a sustained queue of young generations produces one row instead of one per sweep. Payload text — streamed text, thinking, tool arguments, tool results — is never recorded; recovered prose lives only on the message row, where the interrupted notice, auto-expanded Thinking, and Retry render it. Each materialized session is additionally reported to a dashboard-injected handler so Chat can continue that turn exactly once, and that continuation writes no run-audit row of its own — its durable evidence is the visible `restart-recovery` user row it appends to the transcript, which is what makes an automatic turn auditable by an operator reading the thread rather than querying telemetry. Both events use the FN-9175 bounded best-effort seam (`emitBoundedRunAudit`, `agentId: "self-healing"`, `runId: "chat-in-flight-generation-reconcile"`, `domain: "database"`, `target: "chat-sessions"`), so a hostile telemetry sink can neither delay nor alter recovery, and they are intentionally outside the curated delivery-pipeline event catalogue.

RUFU-510 extended these two events from one emitter to three. The sweep body moved into one shared core module (`sweepStaleInFlightChatGenerations`, `packages/core/src/chat/reconcile-stale-in-flight-generations.ts`) that emits no audit of its own; every caller owns its attribution and keeps the identical metadata keys (`count`, `sessionIds` capped at 20, `outcome`, `materializedCount`) and the same `runId: "chat-in-flight-generation-reconcile"` / `target: "chat-sessions"` shape under its own `agentId`: `self-healing` (the existing engine sweep, unchanged — still the only auto-continue authority), `task-store` (a store-open pass in `TaskStore.init` for any host that opens the project store with a FULL boot — dashboard, CLI, engine; light-boot opens that set BOTH RUFU-275 flags are skipped because `listChatSessions` is an unbounded whole-project SELECT, and stores without a PG layer do nothing at all), and `project-engine-manager` (a best-effort pass in `pauseProject` before `engine.stop()`, the last moment the paused project's engine-owned `ChatStore` is reachable). The two engine-free passes deliberately never auto-continue — running an AI continuation on a paused/unloaded project contradicts pause semantics — but they DO materialize evidence-bearing checkpoints into the same `interrupted` + Retry assistant row, so a paused project's cleared flag still recovers its payload. All three invariants are unchanged everywhere: rows with an unparseable age are never cleared, rows younger than the 30-minute floor are never cleared, and payload text never enters run-audit. A second pair of hosts can race on the same row and double-materialize the interrupted row; clear-first ordering bounds this to a rare race and no store CAS primitive was added for it (documented, accepted).

### Verification resource bound events

<!--
FNXC:VerificationResourceBound 2026-09-10-13:09:
RUFU-212 audit pair, catalogued here because `docs/run-audit.md` is the audit reference a query
starts from. The engaged event fires once per verification spawn that actually ran inside the
resource envelope (a bare fallback emits nothing — the absent row is the signal that the host
could not be bounded); the sustained event marks a bounded verification that stayed running long
enough to be worth operator attention (>= 120s). Both file under agentId `verification` and domain
`sandbox`, are intentionally outside the curated delivery-pipeline event catalogue, and use the
FN-9175 bounded best-effort seam so telemetry can never alter, delay, or fail the verification.
-->
`verification:resource-bound-engaged` records that a verification-class spawn (tags `tool`, `deterministic`, or `fix-repair`) ran with the resource envelope applied, and `verification:resource-bound-sustained` records the same run reporting its duration from the lane's existing exit path once that duration reaches the sustained threshold. Metadata is ids/counts/fixed buckets only: `lane`, `rung` (`scope` / `priority`), `quotaBucket` (the applied CPU quota as a share of the whole machine: `none` / `lt-25` / `25-50` / `50-75` / `gte-75`), numeric `cpuIoWeight` and `memoryMaxMb` only when those dimensions are set, and on the sustained event `durationBucket` (`lt-2m` / `2-5m` / `5-15m` / `gte-15m`) plus the raw `durationMs`. The target is the task id when the lane carries one, else `lane:<tag>`. Neither event records the verification command line, file paths, working directories, or error text.
`task:external-block-parked` records a task entering a durable external freeze, and `task:external-block-cleared` records operator Retry publishing its exact resume continuation. Metadata is IDs and fixed classifications only: task id, origin, code, source, column, and resume node id. Raw error prose remains on `Task.externalBlock` and is never copied into run-audit metadata. Both writes use the bounded best-effort emitter and are intentionally outside the curated delivery-pipeline event catalogue.

`task:step-session-abort-contained` records an interrupted step-session repair that retains the current lifecycle lane, checkout, node, and completed step progress. Its metadata is IDs, counts, and fixed outcomes only: task id, current column, abort trigger, recovery outcome, and completed-step count; it never includes failure text or step names. The executor emits it through the bounded best-effort seam, and it is intentionally outside the curated delivery-pipeline event catalogue.

`task:merge-unrun-pre-merge-gate-rerouted` records a merge-admission or self-healing attempt to seed the earliest enabled pre-merge gate that has no result. It uses the FN-9175 bounded best-effort emitter and records only `taskId`, `nodeId`, `workflowStepId`, fixed `reason`, `source`, and `missingGateCount`; it excludes reviewer prose, findings, fingerprints, blocker text, and errors.

### Absent-branch landed reconciliation

`task:reconcile-absent-branch-landed` records an ownership-trailer-proven review card finalized after its branch was cleaned up or when a still-present branch has no remaining task-owned unlanded commits. `task:reconcile-absent-branch-unproven` records a skipped absent-branch candidate. Metadata is IDs and fixed outcomes only: task id, source (`self-healing` or `manual`), branch/base branch identifiers, merge SHA/strategy or fixed reason, and ownership-proof classification; it never contains commit subjects, diffs, or reviewer text. Both emissions use the FN-9175 bounded best-effort engine seam, so hostile sinks cannot alter reconciliation. The unproven event is deduplicated per manager only after its audit write records successfully, allowing a failed audit write to be retried. `fn task reconcile <id>` and the automatic self-healing absent-branch sweep both call the same `SelfHealingManager.reconcileLandedReviewTask` fence, so a manual reconcile and an automatic one can never disagree about what "landed" means.

At-tip contribution routing (RUFU-878): a review card whose task branch still exists but contributes nothing to deliver can be refused twice by the old predicates — the fence answered `branch-has-unlanded-content` when a squash-landed branch still sat over the integration tip with an identical tree (Shape A), and the misbound sweep answered `foreign-ownership` through `rejectForeignAlreadyMergedCandidate` for the same shape (Shape B), re-announcing it on every pass with no path to finalize. Both refusals now consult ONE read-only classifier, `classifyBranchContribution` (`packages/engine/src/merge/branch-contribution.ts`), which answers `none` only on two bases — `at-integration-tip` (zero commits over the target plus an identical tree, the cheapest positive proof) and `merge-identical` (`git merge-tree --write-tree` exits clean and its written tree equals the target's tree) — and answers `present` or `unknown` for everything else; it never runs `cherry` or `patch-id`, so it cannot invent a delivery proof. The fence suppresses its `branch-has-unlanded-content` refusal only for `none` + `at-integration-tip` and then re-derives the whole delivery proof through `findAlreadyMergedTaskCommit` as always; the sweep routes the same shape through the same fence and settles the result through the shared `settleAbsentBranchReconcileResult` helper the branchMissing arm uses, so the tally, the `already-complete` silence, and the deduped `-unproven` row cannot drift between the two arms. Every other rejection — including a genuine misbind at another card's unlanded tip — keeps `rejectForeignAlreadyMergedCandidate` and its phase vocabulary byte-identical, and the foreign-tip-before-landedness ordering inside the misbound predicate is untouched. The classifier adds no audit event of its own: the rows this family writes are unchanged, and a card the classifier answers `present` for keeps today's refusal exactly as it was (measured 2026-12-15 on the reported card `fusion/rufu-450`: 6 commits over main, a clean merge whose tree differs from main's — the shipped proof honestly refuses that shape).

Since RUFU-1097 the unproven row additionally answers *which gate*, for the one refusal class that already knew: when `reason` is `workflow-approval-blocked`, it carries `gateId`, `gateState` (`missing` / `not-approved` / `stale-content` / `unprovable-content` / `approved`), and the selected row's `gateStatus` and `gateVerdict`. All four are **spread, never defaulted** — a refusal that names no gate (`missing`, and the stale-content / unprovability sentences, which carry no gate id) grows none of these keys, because an absent key means "this refusal names no gate" while `gateStatus: null` would mean "the gate was consulted and has no result row". Those are different claims and must not share a spelling. The values are derived, not re-decided: the id comes from `parsePreMergeGateApprovalBlocker` on the door's own sentence and the carrier from `evaluatePreMergeAdmissionDecision`, which re-reads the LATEST row, so this row, the CLI sentence and the card's History line all quote one measurement. Reviewer `notes` (where a close's entire justification lives), verdict text, blocker sentences and error prose stay off the row.

Workspace discharge (RUFU-357): `task:reconcile-workspace-landed-review` records one commit-free finalization of a workspace (multi-repository) review card by the same fence — the shape the saneca board measured as 16 parked `in-review` cards whose summed unique commits across root and sub-repositories were zero while the fence answered only `workspace`. Exactly one row is written per successful discharge, after the compare-and-set write, and a refusal writes no row. Metadata is IDs, counts, and fixed outcomes only: `taskId`, `source`, `repoCount`, `dischargedCount`, `repoBasis` (repository key to `zero-ahead`, `absent`, or `landed`), `basisSource`, and the fixed `outcome` `"discharged"`; per-repository base names, branch tips, landing SHAs, refusal reasons, and all prose stay on the card's History line and the CLI/HTTP response, never in this row. Discharge eligibility stays with the fence (manual surfaces only today; the automatic sweep still skips workspace cards), and the event is deliberately outside the curated delivery-pipeline tables above — the same precedent as `task:planning-reseed-cycle` and `task:merge-publish-before-finalize` — documented here as prose and found by mutation type.

Recorded-delivery closeout (RUFU-599): the same mutation type has a second writer, and the row distinguishes the two by `basisSource` alone. `basisSource: "probed"` is the RUFU-357 discharge above — that pass measured every repository itself. `basisSource: "recorded"` is the closeout of a card the workspace land lane had already finalized commit-free: its `repoBasis` entries are that lane's recorded ancestry observations (`zero-ahead` for a repository whose branch tip git had found already an ancestor of its own integration branch, `absent` for a declared repository holding no artifact of the card), read off `mergeDetails.workspaceCommitFreeBasis` by `classifyCommitFreeWorkspaceDelivery`; the closeout runs no probe of its own to re-derive them. Never infer the provenance from which basis words appear or from a missing key — answering "measured now" versus "read off the row" is the key's whole purpose. A recorded basis is accepted as landing proof only when it is complete: a recorded `commit-free delivery:` kind, at least one `zero-ahead` repository, a recorded branch tip for every `zero-ahead` entry, and no `unproven` repository at all; `mergeConfirmed` and `noOpMerge` are never read as proof by that predicate. The closeout writes no `mergeDetails`, authors no commit SHA, waives no gate, and emits its row only after the durable close. A card that still owes required post-merge evidence keeps answering `post-merge-evidence-pending` with no row at all, and `fn task reconcile` plus the dashboard's reconcile action render the closeout as its own success sentence rather than collapsing it into the probe-verified discharge.


### Operator comment delivery (RUFU-259)

Every operator-facing comment write path (task comment, steering, review-address, PR address-feedback, Planner Chat
steering, `fn task comment`, `fn task steer`) hands the body to one resolved agent through the core delivery seam,
and each attempt records exactly one row: `task:comment-delivery` for the routed and transport outcomes, or
`task:comment-delivery-unowned` when the outcome is `unrouted` (no agent on the card, its column, its workflow, or
the lane pool could be named). The split exists so "nobody was told" is a queryable class of its own rather than a
value buried inside the general stream.

Metadata is ids/counts/fixed enums only: `source` (which surface accepted the comment), `kind`
(`comment` | `steering`), `commentId`, `via` (`assignee` | `column-binding` | `workflow-binding` | `triage-pool` |
`executor-pool` | `none`), `outcome` (`delivered` | `already-delivered` | `unrouted` | `no-message-store` |
`send-failed`), `unroutedReason` (`pool-empty` | `pool-ambiguous`, or `none`), the `skippedRungs` walk record,
`poolSize`, and `messageStoreAvailable`; a successful write adds `messageId` and a failed hand-off adds
`noticeDelivered`. Since RUFU-816 the row additionally carries `intent` — the fixed enum (`note` |
`spec-change`) the write surface declared, the machine-readable proof that an explicit spec-change
declaration crossed the surface boundary alongside the `via`/`skippedRungs` the resolver computed under
it. The comment text, the rendered inbox body, and any error message are never recorded. `agentId`
and `runId` are the fixed synthetic `task-comment-delivery` identity, with `runId` =
`task-comment-delivery:<taskId>:<commentId>` so all rows for one comment group by that comment.

Emission goes through the core bounded seam (`emitBoundedRunAudit`), so an absent, throwing, or hanging audit sink
cannot fail a comment, delay the operator's response, or change the delivery outcome; the durable
`sendMessageOnce` inbox write is the only guarantee the seam makes. The undelivered cases additionally notify the
operator on the mailbox (deduped per comment) and log a non-delivery entry on the card, because a stored comment
that nobody was given is an outcome the operator has to be able to see without querying the audit store.

### Spec-change comment routing and durable re-entry (RUFU-816)

An operator comment that asks for the SPEC to change is an explicit, machine-readable intent — never
keyword-sniffed from the body. The declaring surfaces are `fn task comment --replan`,
`fn task steer --replan`, the dashboard comment and steer routes' `replan: true` field, and the Comments-tab
composer's labelled checkbox. Under `intent: "spec-change"` the recipient resolver walks the work-side rungs
(assignee, column binding) past any non-planning-role agent — recording the fixed skip tokens
`assignee-not-planning-owner` / `column-binding-not-planning-owner` — and prefers the planning role in the
pool ladder; the executor pool stays the second rung, so the never-lose-a-comment fallback survives even when
no planner exists. The host's planning-lane column set widens with every column the card's own workflow
actually plans in, so a card sitting in a ready lane its workflow draws planning nodes in resolves as
planning-side for a spec-change and stays work-side for a note.

When such a delivery resolves, the host applies the durable re-entry half in the same funnel: ONE
`updateTask` writes `status: "needs-replan"` (triage's todo rediscovery already consumes it, so NO column
move is performed) together with the request episode under `sourceMetadata.specChangeReplanRequest`
(`requestedAt`, `commentId`, `source`, `attempts` — ids and a timestamp, never the comment body), reusing
the same preserved-plan supersession patch the `/spec/revise` route uses. The two sanctioned revision
channels (`POST /tasks/:id/spec/revise` and the human plan-reject arm) converge on the same episode key and
the same deduped History sentence through the shared helper; their move/dispatch behavior is unchanged.
Guards (user pause, live session, terminal-role column, never-approved plan, already-queued) write nothing
and report a fixed refusal token; the whole application is fail-soft, because the comment body is already
durable in the recipient's inbox when it runs.

`task:spec-change-reentry` records one durable re-entry write — the inline delivery write or the bounded
sweep repair, discriminated by the fixed `source` enum (`inline` | `sweep`) — with `outcome: "requeued"`,
`taskId`, `column`, `commentId`, and `attempts`. `task:spec-change-reentry-no-action` records a pass that
examined the request and wrote NOTHING, with the fixed `reason` enum (`user-paused`, `live-session`,
`terminal-lane`, `lane-unknown`, `already-queued`, `plan-never-approved`, `store-capability-missing`,
`write-failed`, `attempt-budget-exhausted`, `signature-drift`). A FULFILLED request emits no row: the
episode is present and the card carries the planning-claimable status, a fresh `approvedPlanFingerprint`,
a re-armed `awaitingApprovalReason`, or a non-superseded plan-review row — the re-entry patch retired both
approval carriers and superseded every plan-review row in the SAME atomic write as the episode (RUFU-816
code review P0), so any of them on a later read postdates the request and re-applying would destroy a
fresh approval. `lane-unknown` is the conservative refusal for a re-entry whose terminal-lane premise
could not be measured (an unreadable workflow IR): an unmeasured lane is never read as "not terminal".
The recovery owner is the self-healing sweep
`reconcile-spec-change-replan-requests` (startup + maintenance batch 1): it re-applies the idempotent patch
under the shared planning lifecycle lock at most three times per episode, dedupes no-action findings per
(card, reason), and emits through the FN-9175 bounded seam. Both events are deliberately OUTSIDE the
curated delivery-pipeline catalogue (a card-state repair is not a delivery-pipeline step), documented here
as prose in the RUFU-300 shape. Comment bodies, episode prose, and error strings never enter these rows.

### Merge-boundary evidence recovery (FN-9345)

Missing implementation proof is normally repaired through the workflow's durable task log and graph remediation path before merge admission. On startup and periodic maintenance, `task:merge-boundary-evidence-recovered` records a historic proofless park only after durable unfinished work, lifecycle ownership, liveness, and auto-merge policy are re-verified. These repairs intentionally do not put boundary reason prose, foreach identities, paths, review output, or external capability diagnostics in run-audit metadata. If recovery cannot prove an executable owner, the existing terminal `task:merge-boundary-unproven-parked` event remains the fail-closed audit surface and retains its ids/counts/fixed-outcomes-only contract.

### The stall park that owned the verdict it was waiting for (`36a88363e2` + `65b0dec011`)

<!--
FNXC:CommitOwnership 2026-11-19-16:39 (RUFU-394):
This section was headed `(RUFU-391)`. The two commits that introduced `task:review-no-verdict-park-repaired`
carry that trailer, but RUFU-394 measured that both were committed 2h46m and 2h47m BEFORE this board
issued the id — the task-id reservation ledger's last committed row at 09:17:14Z was `RUFU-390`, and
`RUFU-391`'s row was created at 12:03:28Z — and that the live card of that id specifies an unrelated
surface (project-default workflow editing). The section is therefore headed by the commits that own the
behavior, because in this project no card does.
-->

`task:review-no-verdict-park-repaired` is written once per pass that re-seeds a required pre-merge gate whose latest row has no authored verdict and then lifts the in-review stall-deadlock park around that same card. Metadata is `taskId`, `workflowStepId`, fixed `source` (`self-healing`) and `outcome` (`cleared`/`signature-drift`) only — no findings, verdicts, blocker sentences, or error text.

`outcome:"cleared"` means the park's pause marker, park error, `status` and `error` were all dropped in one `updateTaskAtomic` write whose guard re-derived the SAME signature that admitted the seed: the deadlock pause reason, the park's own error prefix still on the row, no `userPaused`, and a required gate still verdict-less. Anything else is `signature-drift` and writes no field, so a card that changed shape underneath the recovery keeps its terminal evidence for an operator. If the re-run fails to converge again, the stall detector parks it again with fresh evidence — this event records one attempt, not a disarm.

### The stall park that froze a card applying review corrections (RUFU-280)

A Code Review `REVISE` refuses the merge door for exactly as long as the corrections take, and the refusal sentence does not change while the executor works through them — the shape the in-review stall deadlock ladder reads as a frozen card. Past the threshold it parked healthy cards `failed` with "stuck in the review lane with no executor or merger owning it", the one sentence an operator acts on to intervene in work that was running normally. The ladder now defers that terminal action while the state holds: `task:review-stall-surfaced` and `task:review-stall-observed` are unchanged, so the wait stays visible and countable, it simply is not treated as a deadlock. This event records the repair pass that un-parks the cards the earlier build already froze.

`task:merge-review-revision-park-cleared` is written once per card whose mis-parked stall deadlock is cleared in place (`status`, `error`, and the pause marker dropped, and the merge retry budget reset to what a lane that never judged this content had asked for; no column move, no progress loss). The sweep `reconcile-review-revision-stall-parks` runs at startup and in maintenance batch 1, immediately after `reconcile-orphaned-non-convergence-holds`. Admission requires the engine's own deadlock signature — the `in-review-stall-deadlock` pause marker plus that build's exact park sentence — and a live re-read under the shared task advisory lock that still finds the card awaiting revision. RUFU-447 widened that admission with the predicate it shares: any pending step counts, not only one carrying `step.remediation` provenance, and the whole deferral expires `REVIEW_REVISION_PARK_DEFER_HORIZON_MS` (6 h) after the authored row was written — so a card whose remediation append never landed is still un-parked, while a card that simply stopped working is eventually terminalized rather than deferred without end. A card whose pending work has since finished keeps its park: that is a different fault with its own recovery owner, and an operator pause is never lifted here. Cards parked by a pre-widening build stay parked — the sweep reads the predicate, not a migration list, so an old park whose revision work is already complete is the operator's to Retry, which is what its History line says. Admission is the sibling repairs' full consent-and-liveness gate rather than a pause-and-signature subset: the pass resolves settings and returns without reading the board under a global or engine pause, refuses any card `allowsAutoMergeProcessing` rejects (project auto-merge Off with no per-task `autoMerge: true` opt-in, or a manual open PR), and stands down while an executor lock, a live session path, a durable agent's active run, or the merge queue owns the card — the facts a synchronous callback can see are re-checked inside the guarded write, so a consent flip during the pass cannot be stepped on. A withheld card emits no row of its own: the clear never happened, so there is nothing to record, and the pass reports the withheld count in its log line instead.

Metadata is `taskId`, `workflowStepId` (the gate whose authored `REVISE` the card is answering), fixed `source` (`self-healing`) and `outcome` only — no findings, verdicts, blocker sentences, or error text.

The row is telemetry and stays that way. The emit is the FN-9175 bounded seam, and its conformance is proven behaviorally rather than assumed: an absent, throwing, rejecting, or never-settling sink leaves the cleared `status`/`error`/pause marker, the reset retry budget, the task-history entry, and the pass count identical, with the refusal visible only as the seam's own bounded warning. One emit per cleared card, no retry, no queue.

What the row cannot do is explain the repair on the card, so the durable explanation is written **before** the state changes, and the order inside one card is intention-then-action-then-observation: the history entry, the guarded clear, the audit row. The lifetime of that line is the reason. A cleared card no longer carries the admission signature, so the sweep never reads it again and a history entry that was never written is never rewritten — the loss is permanent, unlike a missing audit row. A refused history write therefore aborts that one card before its state changes: the park stays, the signature stays, and the next pass retries both the line and the clear, which is strictly better than a repair that succeeded but cannot be explained. Each card holds its own failure boundary for the same reason — read, admit, log, clear, and record sit under one guard, so one card's refusing write cannot end the pass, because an aborted pass is indistinguishable from a board with nothing on it.

### Naming the park cycle a stall release did not break (RUFU-398)

`task:in-review-stall-deadlock-disposed` is the only durable record that the engine froze a Review card on a repeated stall. It is written by the stall sweep through `createRunAuditor` under `agentId: "self-healing"` and the synthetic run id `self-healing-stall-deadlock:<taskId>`, with metadata `code`, `reason`, `repetitionCount`, `threshold`, `branch` and `worktree`. The stall-disposition family is not part of the curated delivery-pipeline catalogue and this card does not add it; this section is prose only.

RUFU-398 adds three ids/counts/booleans-only keys to the deadlock arm: `priorParkCount` (how many earlier auto-disposed lines on the card's own History already carry this same code and reason), `mergeRetriesAtPark` (the card's merge retry counter at the instant of the park, defaulting to 0), and `episodeHasMergeAttempt` (whether that counter was above zero). Both halves are sampled inside the fenced compute callback rather than read back afterwards, and that ordering is the contract: the store appends the park's own History line only after the callback returns, so the first park of an episode reads `priorParkCount: 0` instead of counting itself; and every arm that lifts this pause resets `mergeRetries` together with the pause marker and the park's `status`/`error`, so a later reader cannot tell a real merge attempt from a cosmetic un-park unless the counter was captured while the park was being written. The criterion the three answer, in one sentence: **clearing the pause is not a release — a release counts only once a merge attempt has actually run.** A re-park that reads `priorParkCount` of one or more beside `episodeHasMergeAttempt: false` is therefore the queryable class "this stall-park release survived zero merge cycles", which previously required reading task mirrors by hand.

The keys are observability-only. They do not appear on the observation arm (which writes no row at all) or on `task:in-review-stall-terminal-provider-error`, they change no threshold, no log sentence and no pause payload, and they do not alter whether or when the engine parks. The transient merge-retry counter is deliberately not consulted — it is a second counter with its own reset semantics, and folding it in would be a `mergeRetries`-provenance redesign, not a measurement.

RUFU-877 turned these keys into a bound, and the two families are meant to be read together: `task:in-review-stall-deadlock-disposed` says a park happened and what the merge counter looked like when it happened, while `task:stall-park-release-withheld` (the next section) says an automatic release was refused because of what those parks added up to. One query answers "which cards were released on nothing, and which of them has now stopped being released?" — group the deadlock arm's rows on `metadata->>'episodeHasMergeAttempt'` being `false` beside `priorParkCount >= 1`, then look for a `task:stall-park-release-withheld` row on the same `taskId` whose `metadata->>'noAttemptParkCount'` is at the limit. A card with the first signature and no second row is still being released automatically; a card with both is now waiting on its operator, and its card face says so.

### The automatic release that was withheld because the last one achieved nothing (RUFU-877)

`task:stall-park-release-withheld` is written when a guarded automatic arm declines to lift the engine's own `in-review-stall-deadlock` pause, because the card has already re-parked that many times with no merge attempt between the parks. It is written by `SelfHealingManager.stallParkReleaseIsWithheld` under `agentId: "self-healing"` and a synthetic `self-healing` run id, through the FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot change the refusal, the pause, or the arm's return value.

Metadata is ids/counts/fixed enums only:

- `taskId` and `arm` — `arm` is the closed five-member vocabulary `verdictless-gate-reroute`, `unrun-gate-reroute`, `recoverable-unrun-gate-clear`, `no-verdict-seed`, `stale-content-reseed`, so a query can answer which arm is holding the card without reading engine logs. The vocabulary is census-tested in `stall-park-release-arm-census.test.ts`; a sixth arm cannot enter the row unlisted.
- `code` — the stall code from the register, never the stall *reason* sentence, because that sentence embeds the blocker's prose.
- `noAttemptParkCount` and `limit` — the measurement the refusal rested on, quoted identically by the History line and the mailbox notice, so all three surfaces state one reading.
- `notice` (`inserted` / `deduped` / `unavailable` — the shared `MailboxNoticeOutcome`; RUFU-408), `source` (`self-healing`), and `withheldAgeMs` when the row can derive it from durable timestamps (`columnMovedAt`, falling back to `updatedAt`) rather than from this pass.

The key set is closed and asserted as such by `stall-park-release-guard.test.ts`, which compares the row's keys exactly — that is the fence that keeps the refusal's sentence out of the table. It names **no** workflow-step id, deliberately: the refusal is about the pause rather than about one gate, and the gate identity has a different shape per arm (one id for the verdictless arm, a list of never-ran ids for the recoverable arm), so a single field would either lie or degrade into a serialized list. The card's own workflow-step rows stay the authority on which gate is stuck, and the History line points there.

The bound itself, the unit (parks, not releases), the arithmetic, the five guarded sites, and the exempt arms are stated once, in [`architecture.md`](architecture.md) — *A stall-park release is bounded by what the previous release achieved*. This section covers only what the row carries.

**Deduplication, bounded three different ways on purpose.** The audit row is claimed through an in-process set keyed by `(taskId, arm, noAttemptParkCount, cooldown-bucket)`, where the bucket comes from the shared `WEDGE_RENOTIFY_COOLDOWN_MS` — the bucket inside the key is what keeps a sustained refusal at roughly four rows per card per day instead of one per pass (the flood) or one per engine lifetime (RUFU-318's measured silence). The History line goes through `logEntryOnce` with an **unbucketed** key plus its own `windowMs`, because a bucketed key would make that window inert and append a byte-identical line per window. The mailbox notice is an idempotent `sendMessageOnce` keyed per `(card, window)`. A refusal moves no card, clears no pause, and resets no counter.

**This event is deliberately outside the curated delivery-pipeline catalogue**, alongside RUFU-398's own disposition family, RUFU-279's `memory:*` trio, RUFU-300's resume-placement rows and RUFU-346/RUFU-338's publish rows: the catalogue is locked table-for-table against `docs/run-audit.md` by `run-audit-catalogue.test.ts`, and this row records a *withheld* lifecycle action on a card that is standing still, not a card moving through delivery. It is declared in `DatabaseMutationType` so the name is real and queryable, and documented here as prose. Do not add a table row for it.

### The gate that refused to report, recorded with no new row (RUFU-657)

**owed-verdict** is this card's name for a required pre-merge gate whose latest workflow-step row is
`status: "skipped"` with no `verdict`, no honest `notRunReason`, no `bypassedBy` and no
`remediationArchivedAt`: a run that ended while owing an authored verdict. The registered discriminator for
it is `required-gate-refused-owed-verdict`, and the one predicate that decides the shape is
`isVerdictLessSkippedOwedVerdictRow` in `packages/core/src/merge/pre-merge-approval.ts`. The stall codes are
`rerun-armed` and `rerun-exhausted`. The shape is documented as an invariant in
[`architecture.md`](architecture.md) — «A required gate that refuses to report is witnessed, bounded, and
bypassable».

This card adds **no mutation type, no event name, and no metadata key**. The reason is a decision, not an
oversight: the stall ladder already emits the two rows that could carry this state, and both read `code`
from the classifier rather than from a per-class emitter. `task:in-review-stall-deadlock-disposed` gains
`code: "rerun-armed"` or `code: "rerun-exhausted"` exactly where it would previously have recorded the
undifferentiated «merge-blocker» for the same card, beside the `reason`, `repetitionCount`, `threshold` and
RUFU-398's episode keys. The observation arm writes no row at all, as it already did, so a card that merely
waits stays free of rows while its History line and stall chip stay readable. The classifier arm is consent-gated
by the ladder's existing rule, so a card whose automatic merge processing the operator switched off still
produces no stall rows of any code.

So the query for «which cards are sitting on a review that never reported?» stays one query and gains a
filter, not a new family: filter the deadlock arm's `metadata->>'code'` on `rerun-armed` / `rerun-exhausted`. What the row
cannot answer is deliberately left to the card face and its History line, because the only facts that make
the class actionable — which gate, how many attempts its own row carries, and that the remaining remedy is
the operator's audited bypass — live on the workflow-step result the row points at, and copying them into
audit would be a second copy of a counter that only the reviewer's next verdict can move.

### Publishing a landing the completion gate would not acknowledge (RUFU-346)

Required post-merge evidence can block completion after the merge is already durable. Before this change the post-merge publish was a step that ran strictly *after* finalization, so every blocked or deferred arm returned or threw before it: the local integration ref had advanced, `origin` was never offered the landing, and the hosted gate that the card is waiting on cannot report against a ref the remote does not have. The wait was self-blocking — the missing evidence could never arrive because the publish that would let it arrive was gated behind the evidence.

The publish now runs inside finalization, before the refusal. Both events are written by the merger lane (`agentId: "merger"`, `runId: merge-<taskId>`, `target: <taskId>`, `domain: "git"`):

- `task:merge-publish-before-finalize` — the push step was reached. Metadata is `taskId`, `outcome` (`pushed`, or `not-pushed` when the push step ran and did not advance the remote ref) and `landingProof` (`lane` when the lane proved the landing in-process, `recorded` when only the durable `mergeDetails` record proved it). The transport detail stays on the `push:origin` row the push itself still writes; this row only explains why a push exists on a card that never completed.
- `task:merge-publish-before-finalize-unavailable` — a candidate existed and something stopped the push before it ran, which is the half that answers "why is landed work not on the remote?". Metadata is `taskId`, `hold` (fixed vocabulary: `policy-disabled`, `global-pause`, `task-paused`, `auto-merge-off`, `destination-changed`, `landing-proof-unproven`, `task-unavailable`, `authorization-unavailable`, `merge-aborted`, `push-failed`), `landingProof`, `landingProven`, and `reachedPush` (was the push step entered before the hold took effect). `push-failed` is the defensive member: a publish that *raised* inside the push step. A push that reports its own failure without raising records `outcome: not-pushed` on the published row instead, because the push did run.
- RUFU-396: `task:already-merged-never-delivered` records the self-healing reclaim sweep proving that a card whose branch tip was already merged never delivered **its own** work, so the stale worktree/branch/base metadata is reclaimed instead of the card being refused as a foreign-tip misbinding. The event exists because the refusal it replaces was terminal: the base can mention a card's id from commits that card never authored (a squash merge re-stamping another lineage's landed commit), and each such refusal burned one unit of the bounded branch-conflict budget until the card parked `branch-conflict-recovery-exhausted` with its work still to do. Metadata is ids/counts/fixed outcomes only (`taskId`, `branchTip`, `baseBranch`, `stampedBaseCommitCount`, `ownLandedCommitCount`, `declaredScopePathCount`, `outcome` from `reclaimed`/`metadata-clear-refused`); declared scope paths, commit subjects, touched paths, findings, and refusal sentences never enter the row. It is deliberately outside the curated delivery-pipeline catalogue, documents as prose here, and is emitted through the FN-9175 bounded seam, so telemetry cannot change the reclaim outcome. The rescue fires only on a **proven** absence: an undeclared scope, an unreadable commit, or an approved content review for that card leaves the previous verdict in place and emits nothing.

Neither row carries a remote URL, ref tip, error message, finding, or spec sentence; a failed push keeps its detail in the engine log and its own `push:origin` row. Emission is the bounded seam (FN-9175), so telemetry can never replace the blocked-finalization refusal the caller has to see. A pass that COMPLETED publishes too but records neither row here — the card is done and `push:origin` is its record — and a pass that was never blocked on required evidence emits nothing at all.

These two events are deliberately **not** in the curated delivery-pipeline event catalogue. That catalogue is the lifecycle record of a card moving through delivery and `run-audit-catalogue.test.ts` locks it table-for-table against the `## Delivery-pipeline finalization` section above; this pair records a git-transport decision taken on a card that never reached the completion leg, alongside the other prose-documented exceptions (`task:external-block-parked`, the chat-lane compaction pair, the worktree-base decision rows). Do not add rows for them to that table.

### A publish the project's own policy withheld (RUFU-338)

"Push to remote after merge" is off by default, so the ordinary merge in a default-configured project simply does not publish. Before this change that decision wrote nothing anywhere: the pair above fires only on the arms that refuse or defer completion on required post-merge evidence, and `push:origin` is written only by a push that actually ran. A card whose landed work stayed local because of a setting was therefore indistinguishable from a merge lane that died before it dispatched anything — the operator's only tool was reading the policy source (RUFU-337 F-4).

`task:merge-publish-policy-skipped` is that missing record, written by whichever lane decided not to publish, under the same identity the pair above uses (`agentId: "merger"`, `runId: merge-<taskId>`, `target: <taskId>`, `domain: "git"`). Metadata is `taskId`, `lane` (`single-repo` or `workspace`) and `reasonCode` — `setting-disabled` (the operator's switch is off) or `merge-strategy-suppressed` (publishing is on, but the pull-request strategy owns the transport). The two codes sit behind one hold code upstream precisely because their remedies are opposite. No remote URL, ref tip, branch name, or error text enters the row, and the single-repo lane also writes one task-log line naming the setting and the reason, so the card itself answers the question without a query.

The bound is **one publish-policy record per withheld publish — never zero, never two**. The evidence-blocked arm already carries `task:merge-publish-before-finalize-unavailable` naming `hold: "policy-disabled"` plus its visible refusal, so it is deliberately not given a second row; the arm that would otherwise leave no trace at all is the one that records here. Both arms are under test, because that sentence is only honest if each owning arm is asserted. Like RUFU-346's pair, this event is deliberately outside the curated delivery-pipeline catalogue and documents as prose here — do not add a row for it to that table.

### Which remote a publish actually touched (RUFU-366)

`push:origin` is the automatic post-merge publish row (the event NAME describes the lane, not the target, and is deliberately retained: every existing operator query, dashboard surface, and doc keys on it, and renaming it would break historical continuity for a naming-purity gain). Its `remote` key used to be filled from `settings.pushRemote ?? "origin"`, so the row said `origin` whether an operator had chosen that remote or had never configured anything — the record could not distinguish intent from a missing setting, and a missing setting also meant a real push to a server nobody picked.

Two keys answer those two questions separately now:

- `remote` is the target **actually offered** (`null` when nothing was offered). It is never a fabricated default.
- `remoteConfigured` is what configuration named — the configured publish remote, or the literal `"unset"`.

`outcome` gains `"refused"`, and it is the shape an unconfigured publish produces: `outcome: "refused"` with `reason: "publish-remote-unset"`, `remote: null`, and `remoteConfigured: "unset"`. A refusal is a **configuration refusal, not a transport failure** — it runs zero git commands, the merge still finalizes, and the card's History carries the canonical sentence `'merge.pushRemote is not configured — publishing the merge result requires an explicit publish remote (e.g. "lan" or "lan main"); nothing was pushed.'`. The remedy is an operator writing the setting, which is why it is not modelled as a `MergePublishHold` code: a hold reads as transient, this does not.

The confirmed-landing recovery lane — the pump-driven retry for a merge whose push was believed missed — deliberately writes **nothing at all** when the remote is unset: no `push:origin` row, no `pushRecovery` retry record, and no `branchAttempts` cooldown slot, because a per-pump-pass History line would spam and an unset remote is not a transport failure whose retry budget should be burned. That silence is an accepted observability tradeoff, and its discoverable surfaces are the settings themselves and the `refused` rows the two merge lanes write.

Metadata stays ids/outcomes-only in the family's own sense: the configured remote name is the one string the row exists to carry. Remote URLs, ref tips, credentials in a remote URL, review findings, and error prose never enter the row; a failed push keeps its detail in the engine log and in `stderrPreview`.

### The merge episode that a moving trunk kept discarding (RUFU-1100)

`merge:ai-tip-advance-rebuild` records one **accepted** rebuild of an AI-merge clean room whose only
changed input was the integration branch's tip. One row exists per rebuild, and no row exists for a
rebuild caused by anything else.

The event exists because the livelock it now bounds was invisible. On RUFU-702 (2026-11-18) a card sat
`in-review` through three tip-driven rebuilds over 2h20m: each advance of `main` discarded an approved
squash, the finding dispositions, the spent corrective budget, **and** the auto-merge retry race, so the
mechanism that was supposed to notice the loop was the thing each loop reset. The whole episode left one
engine log line per cycle and no audit row, so 40 passes were indistinguishable from a slow merge. A
second symptom of the same blindness was on the board face: the card showed `merging` and had advanced
`updatedAt`, and the review-stall classifier exempts `in-review` cards whose `updatedAt` moved — active
bookkeeping, not a stall — so the wedge alert could not fire either.

Metadata is `{ taskId, priorTipSha, liveTipSha, rebuildCount, reason, outcome }`:

- `priorTipSha` / `liveTipSha` are the two integration heads the rebuild moved between. They are
  content-addressed identifiers, which is what puts them in a row at all: this family's contract forbids
  prose and paths, and a SHA is neither. They are also the pair an operator needs in order to tell "the
  trunk moved" apart from "this card's branch moved", which is the distinction the whole event is for.
- `rebuildCount` is the durable count of consecutive tip-driven rebuilds inside the rolling window, read
  from the same increment the carry writes. It is not derived from `mergeRetries` and not from
  `MAX_CONCURRENT_ADVANCE_RETRIES`, which bounds a different cause (losing the landing compare-and-set to
  a concurrent advance) and is per-invocation.
- `reason` is `"tip-advanced"` for a tolerated rebuild and `"ceiling-reached"` for the pass that spent the
  code-owned ceiling. `outcome` is `"episode-carried"` or `"parked"` beside it, never independently.

**Consumer rule: one accepted rebuild writes exactly one row, and a row is never written for a rebuild
that was not accepted.** The emit happens after the compare-and-set that carries the episode, and the
`rebuildCount` increment inside that same write is the dedupe witness — a re-dispatch that observes no
drift never reaches the emit, so an engine restart can neither double-count a drift nor forget the bound,
and no process-local set is involved. `parked` is terminal for the episode: the card goes `failed` with the
retry race spent once in that same statement, no bounce, no re-review, and no automatic claimant. Reading
`episode-carried` rows without a following `parked` row therefore means the card is still waiting on a
trunk, which is the state the ceiling is a stop for. Cause-(a) invalidations — a changed source head, a
dismissed finding, an orphan writer — deliberately write **no** row of this type; they keep their own
wipe, and a row here would credit a wipe to the trunk.

This member is intentionally **outside** the curated `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS` catalogue, which
`run-audit-catalogue.test.ts` locks table-for-table against that document's delivery-pipeline tables: the
row is a merge-window diagnostic about how often a base moved, not a delivery-pipeline stage. Precedent for
prose-only membership is `self-healing/sweep-failure-audit.ts` and the RUFU-462 boot heap-ceiling row. It is
also outside the AGENTS.md Run Audit list, since that list enumerates catalogue members. Emission goes
through the FN-9175 bounded seam (`emitBoundedRunAudit`), so an absent, throwing, rejecting, or hanging sink
cannot alter, delay, or fail the merge it is reporting on.

### The rebuild that stopped being expensive (RUFU-1403)

`merge:ai-cheap-rebuild` records one cheap tip-advance rebuild **decision**: what the rebuild the sibling
row counted actually cost. The carry (RUFU-1100) made a moving trunk stop discarding the episode; it did
not make the rebuild cheap — measured on RUFU-516 (2026-12-08), one episode spent four rebuilds of ~30-50
min each, every one a full clean-room pipeline (dependency install, merge-agent pass, whole gate suite,
whole post-squash audit) even though the upstream delta touched none of the candidate's files in most of
them. The fix keeps the durable prior-pair (`tipAdvancePriorTipSha` + `tipAdvancePriorCandidateSha`) beside
the dropped candidate, and when the overlap between the upstream delta (`priorTip..liveTip`) and the
candidate's own changed files (`priorTip..priorCandidate`) is empty, re-applies the candidate with git
(cherry-pick of the candidate's range) instead of paying the merge agent. Approval credit stays
patch-id authoritative: the replay is accepted beside earned credit only when its aggregated patch-id is
the content the reviewer approved; every refusal — unreadable probe, non-empty overlap, replay conflict,
empty replay, unfaithful patch — is the full rebuild, named.

Metadata is `{ taskId, priorTipSha?, liveTipSha, rebuildCount, reason, outcome, overlapFileCount? }`:

- `reason` is the closed set `overlap-empty` / `overlap-nonempty` / `upstream-unreadable` /
  `candidate-unreadable` / `missing-prior-pair` / `replay-conflict` / `replay-empty` /
  `patch-id-mismatch` / `fidelity-unmeasurable`; `outcome` is `reapplied` (the git re-application ran and
  the merge-agent pass was skipped) or `full-rebuild` (the price was paid, with the named refusal).
  The two are never independent: `reapplied` only ever rides `overlap-empty`.
- The discriminator is CONTENT — a file-overlap intersection — never ancestry and never tree equality
  (the rejected classes of RUFU-598/RUFU-656). Every unreadable read answers `full-rebuild`; a probe
  that could not answer is the same shape as an overlap.
- `reapplied` additionally writes one deduped History sentence on the card (once-seam key
  `ai-tip-advance-cheap-rebuild:<liveTipSha>:<rebuildCount>`), because a skip the operator cannot read on
  the card is the silent skip this family forbids.

The dependency-install skip rides the EXISTING `merge:ai-deps-sync` row (`skipped: true`,
`skipReason: "reused-cleanroom-lockfile-untouched"`): the handoff lets the next iteration reset the same
clean room onto the new tip (node_modules survives `git clean -fd`), and the install is skipped only when
neither the upstream delta nor the re-applied candidate touched a manifest or lockfile. The ceiling is NOT
relaxed for the cheap path — `tipAdvanceRebuilds` increments unchanged, so cheap rebuilds count toward
`MAX_TIP_ADVANCE_REBUILDS` like any other: the ceiling bounds a card waiting in a moving trunk's merge
window, and a discount there would let one burst churn the window forever.

This member is also outside the curated catalogue, for the same reason as its sibling: it is a
merge-window cost diagnostic, not a delivery-pipeline stage. Emission is the FN-9175 bounded seam.

### The ceiling the episode's own clock retires (RUFU-1374)

`task:reconcile-tip-advance-exhaustion-park` and its `-no-action` companion record the owner sweep the
`AiMergeIntegrationTipAdvanceExhaustedError` park had none of. The RUFU-1100 rebuild ceiling parks a
card `failed` with its retry race spent and, as the RUFU-1100 section above states, `parked` is
"terminal for the episode: no bounce, no re-review, and no automatic claimant" — until RUFU-1374 named
one. The park's premise is self-negating: the same episode carry that counts rebuilds
(`carryEpisodeAcrossTipAdvance`) resets the counter by construction once `TIP_ADVANCE_REBUILD_WINDOW_MS`
(6 h, the shared `WEDGE_RENOTIFY_COOLDOWN_MS`) has passed since `tipAdvanceFirstAt`, so a card parked by
the ceiling is re-admissible under the rule that parked it. Measured 2026-12-06 on RUFU-353 (five
rebuilds in ~45 minutes, parked terminal with zero live work items and zero audit rows afterwards) and
living again on RUFU-516: the card sat undispatchable while nothing would ever re-examine it.

The sweep's only write is the clear `{ status: null, error: null, mergeRetries: 0 }` in place — no
`moveTask`, no `branch`/`worktree` wipe, no touch of `aiMergeReviewReconciliation` (the merge lane owns
that row, and the window expiry re-derives the counter reset itself on the next carry). The counting
window is the only premise, read from the card's own durable episode row; an absent or unparseable
`tipAdvanceFirstAt` answers `premise-unreadable` and keeps the park, because an inspection that could
not run is never proof that a window expired (RUFU-425's lesson). The fenced write re-derives every
gate on the live row, so a carry that refreshed the window between the page read and the write
re-parks the card. Operator parks (`paused`/`userPaused`), `autoMerge: false` cards, and workspace cards
are never re-armed; a live session is a race the next pass re-examines silently.

The re-arm row's metadata is `{ taskId, column, priorStatus, rebuildCount?, outcome }` with `outcome`
`"rea-armed"` — ids/counts/fixed enums only: no tip SHAs, no error sentence, no branch name. The
companion `-no-action` row records a card examined and withheld: `{ taskId, column, priorStatus, code,
outcome: "no-action" }`, where `code` is what a gate said (`window-live`, `premise-unreadable`,
`operator-held`, `auto-merge-off`, `workspace-task`, `row-drifted`) so one query answers "why is this
park still standing". Refusals dedupe per `(card, code)` in the sweep's process memory, so a
persistently withheld park stays countable without re-announcing itself at the maintenance cadence
forever; a pass that reaches a released card writes nothing at all, and the window itself is the rate
bound — a card whose trunk is still hot exhausts again inside roughly one merge window.

This pair is intentionally **outside** the curated `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS` catalogue, for
the same reason as the RUFU-1100 rebuild row: it is a merge-window diagnostic about recovery
ownership, not a delivery-pipeline stage. Emission goes through the FN-9175 bounded seam
(`emitBoundedRunAudit`), so an absent, throwing, rejecting, or hanging sink cannot stop a clear the
card's own counting rule already authorises. The recognizer (`isTipAdvanceExhaustedError`) consumes
the exported `TIP_ADVANCE_EXHAUSTED_TOKEN` the producer's message is composed from — a repeated
sentence on the matching side is the drift this class exists to remove — and the round-trip is pinned
byte-for-byte in `tip-advance-exhaustion-park-owner.test.ts`.

### Long-term memory budget maintenance (RUFU-279, RUFU-665)

`memory:long-term-over-budget` records a long-term `MEMORY.md` (project scope, or one durable agent's
own memory) that exceeds the code-owned byte budget; `memory:long-term-consolidated` records a rewrite
that actually landed; `memory:long-term-consolidation-failed` records a maintenance pass that refused
to write. Over-budget findings are rate-limited per file by a size/entry-count signature plus a 6-hour
cooldown, so a card that stays in the same condition reports once per window instead of once per
15-minute maintenance batch. A sweep with no breach and no failure writes no row at all.

Metadata is ids/counts/fixed enums only: `scope` (`project`/`agent`) with `agentId` when scoped to an
agent, measured `bytes`, `budgetBytes`, `overByBytes`, `entryCount`, booleans `duplicatesFound`,
`conflictsFound`, `tooLarge`, `overBudget`, `stillOverBudget`, counts `duplicateSectionsCollapsed` and
`conflictsRetained`, and the fixed `stage` enum
`read`/`too-large`/`backup`/`disk-space`/`backup-scope`/`concurrent-write`/`write`/`verify`. `disk-space`
(RUFU-1162) is the snapshot preflight's own refusal stage: a pass that cannot measure free space on the
volume hosting the backup root, or that measures it below the code-owned reserve, refuses BEFORE any copy
and says so under this name - never as a plain `write` failure and never as a silent pass. Because the
rewrite is backup-first and loss-free, a `consolidated` row is also proof that a memory snapshot covering
THAT FILE was verified in the same pass - the coverage proof is per file with content identity (RUFU-1162:
the snapshot must hold the exact bytes about to be overwritten, or the pass takes a targeted snapshot of
just the affected files first), not proof that a whole-tree sweep exists; `bytesBefore`/`bytesAfter` and
`entryCountBefore`/`entryCountAfter` name both sides of the change. Entry headings, entry text, diff text,
file paths, and error messages are never recorded - the durable memory content is precisely what an
operator would have to redact.

**The cold tier adds no new event, only keys** (RUFU-665). An over-budget file whose sections are all
distinct used to be unfixable by any legal rewrite, so `stillOverBudget: true` was a permanent state and
a `-failed` row named the only remedy the pass had (collapse duplicates) — an instruction that could not
be followed. `memory:long-term-over-budget` now also answers *which* of the two remedies can still work:
`collapseCanConverge` and `retirementCanConverge`. Both false is the honest exhaustion case; either true
means a later pass can land.

<!-- FNXC:MemoryBudget 2026-12-14-01:29 (RUFU-1163): the ceiling prose was re-pointed from an eligibility skip to a per-pass work bound; the rows below name what each path now proves. -->
**The cost bound selects the WORK, not eligibility** (RUFU-1163). The maintenance cost bound
(`MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES`, 8 MiB) used to be consulted as an eligibility gate: a file
above it was never parsed, never retired, and grew forever - measured at 19,011,892 bytes (580x the
32 KiB budget) on a production agent memory while the rows claimed the breach and `archives=0`. The same
number now bounds the *work*: a file above it is scanned by a bounded streaming pass (memory independent
of file size, positioned reads only - the module holds no whole-file buffer), at most the bound's worth
of whole sections is retired per pass into the dated cold tier with a read-back proof per chunk, and the
continuation runs across passes until the file descends under the bound, at which point the ordinary
whole-file path finishes the job. The rows follow the same re-pointing:

- `memory:long-term-over-budget` gains `retirementMode` (`whole-file`/`streamed`) and `collapseEvaluated`
  (a streamed pass never evaluates a collapse, so `false` there means "not measured", never "no
  duplicates"). `tooLarge: true` is now a MEASURED claim, emitted only when the scan proved no whole
  section can be retired inside the bound, and it carries the real `entryCount` - the file WAS parsed.
  The old shape (`tooLarge: true` beside `entryCount: 0`, meaning "never opened") is gone, and with it
  the both-false ambiguity: `tooLarge: true` beside `collapseCanConverge: false` and
  `retirementCanConverge: false` now means "parsed, and no whole section fits the bound".
- `memory:long-term-consolidated` gains the same `retirementMode` key. A `streamed` row carries NO
  `duplicateSectionsCollapsed`/`conflictsRetained` (never evaluated on that path), and its
  `rolledUpSections`/`rolledUpBytes` name the streamed retirement instead.
- `memory:long-term-consolidation-failed`'s narrowed `stage: "too-large"` row carries the measurement
  that proves the refusal - `entryCount` and `oldestSectionBytes` - so a reader can re-derive the claim
  arithmetically from the row instead of trusting the stage name. A heading-less file above the bound
  reports `entryCount: 0` and `oldestSectionBytes: 0` as measurements, not as an unopened file.

The family still gains **no** new event, no new `stage` member, and no new setting: the streamed path is
a work shape inside the existing three events, and `packages/engine/src/__tests__/memory-long-term-audit-contract.test.ts`
pins that the streaming module names no event literal and emits nothing of its own. What the bound never
became is a memory budget: the per-chunk retire buffer is at most the bound's worth, and the scan keeps
O(1) state, so a 13 MB file costs the same scan memory as a 13 KB one.

**The row reports what the agent actually receives, not only what is on disk** (RUFU-822). The over-budget
row used to describe disk facts (bytes, budget, entry count) while the agent-visible prompt clamp carried
its own omission notice - two records of one file that could disagree, because only one of them mentioned
the loss. `memory:long-term-over-budget` now gains a closed render-truth key set, computed through the SAME
pure functions the shipped renders consume, so row and notice agree by construction:

- `renderSurface` names the surface whose counts are primary on the row: `agent-inline` (agent rows) or
  `project-section-index` (project rows).
- `agent-inline` keys, all in **characters** (never mixed with the byte counts below): `clampBudgetChars`
  (the `MAX_MEMORY_LENGTH` injection budget), `injectedChars` (kept), `totalChars`, `omittedChars`,
  `totalSections`, `omittedSections` - the relocated order-aware clamp applied to that file.
- Agent rows additionally carry the **combined-index** block, all in **bytes**: `combinedIndexBudgetBytes`
  (the shipped 800-byte index budget), `combinedIndexTotalHeadings`, `combinedIndexKeptHeadings`,
  `combinedIndexOmittedHeadings`, `combinedIndexDroppedSectionCount`. Measured per consuming AGENT, never
  per project file: the shipped renderer clamps the joined agent+project block against ONE budget, so the
  counts describe what that agent's index-mode prompt actually renders (project headings included,
  whole-section-drop included). A row carrying no `combinedIndex*` keys for an agent means the agentId did
  not sanitize to the target's own path - the fit did not reproduce this file, and a row never reports
  counts for a render it did not reproduce.
- `project-section-index` keys, in **bytes**: `sectionIndexBudgetBytes` (the named floor of the chat
  project-memory branch, `PROJECT_MEMORY_INDEX_BUDGET_BYTES` = 512), `totalHeadings`, `omittedHeadings`,
  plus the fixed enum `combinedIndexOwnership: "agent-rows"` and **no** combined keys: the joined index for
  a shared project file is a per-consuming-agent render, so its counts live on each consuming agent's row.
  Absent combined keys on a project row mean "measured on the agent rows", never "nothing dropped".
- The streamed and too-large arms carry **no** render keys: those files were never parsed into render
  truth. As everywhere in this family, an absent count means "not measured", never "nothing dropped"
  (the same honesty rule RUFU-372 records for capacity counts).
- The measurement runs only when the finding will actually be emitted (past the signature/cooldown gate),
  so the existing six-hour bound also bounds its cost; a failed measurement degrades to the pre-RUFU-822
  key set and never fails the finding. Units never mix inside one row: `agent-inline` counts are
  characters, every index count is bytes (a diacritic-heavy file measured 1,361,351 chars vs 1,370,586
  bytes), so numeric agreements are never checked across incommensurate units.

`memory:long-term-consolidated` and `memory:long-term-consolidation-failed` are unchanged by this.

**Both false is also a Mailbox notice now, not only a row** (RUFU-965). No board surface can read
run-audit, so the one verdict in this family that says *an operator has to act* was the one fact the rows
could not deliver: a file the automation cannot fix reported its own un-fixability to a table nobody
opens. The same pair the row already carries, collected on the maintenance result, now also sends one
Mailbox notice per affected file per window — keyed per scope and owner over a bucket of the same width as
the audit cooldown above, so the notice keeps its own cadence instead of inheriting the row's dedupe, and
staying silent for a file either remedy can still converge. Nothing about the rows changed for it: this
family gains **no** new metadata key, no new event, and no path, because the notice is a second delivery of
an existing measurement rather than a new one. Where the path may appear is the dividing line this family
already drew — the Mailbox **body** names the file an operator has to open, while the row and the message
**metadata** carry ids, bucketed counts and fixed flags only, and a memory heading, an entry body or an
error string belongs to neither.

`memory:long-term-consolidated` gained `hotTargetBytes` (the sub-budget
convergence target the hot file is shrunk to, deliberately below `budgetBytes` so a converged file does
not re-breach on the next append), `rolledUpSections` and `rolledUpBytes`. `rolledUpBytes` is the
retirement delta **only** — `bytesBefore - bytesAfter` would also count the collapse, which the row
already reports separately as `duplicateSectionsCollapsed`, and "how much did retirement free?" is the
one number an operator needs in order to decide whether to trust the cold tier. A converged roll-up flips
`stillOverBudget` to false, which is the durable proof that the sweep converged rather than merely
reported.

What the cold tier's own identity is *not*: its **filename** appears only in the file itself and in the
`long-term memory consolidated` debug line, never in a queryable row. `ARCHIVE-YYYY-MM-DD.md` is a dated
path, and a dated path is exactly the value the memory audit contract keeps out of run-audit — so the row
counts how many sections moved and how many bytes they carried, and says nothing about where they went.
The cold tier is also never a maintenance target, and therefore emits no rows of its own: retiring into a
file that the same sweep later measures would move the byte ceiling onto the archive, which is the loop
this card exists to close.

The three events are deliberately absent from the curated `run-audit-catalogue.ts` delivery-pipeline
list: that catalogue is locked table-for-table against the delivery surface, and these rows are
background maintenance telemetry with no delivery pipeline to describe.
`packages/engine/src/__tests__/memory-long-term-audit-contract.test.ts` pins the declaration, the
documentation, and that exclusion together.

### A stale acquisition-conflict park re-validated against live git (RUFU-356)

`task:reconcile-stale-acquisition-conflict` records the sweep clearing a card that `status: "failed"`
was holding terminal because its stored error said the branch was already checked out somewhere, while
`task:reconcile-stale-acquisition-conflict-no-action` records a candidate it examined and left parked.
The premise of such an error is a fact about git, and git moves: RUFU-278 stayed undispatchable for
hours after its worktree path, its registration, and its `.git/worktrees/` administration directory had
all three disappeared, because the only remaining record of the conflict was the sentence itself. The
sweep therefore re-derives the conflict from live git (the same collision inspection the acquisition
path runs on every attempt) and acts only on a premise it can prove is gone.

Metadata is ids and fixed enums only, on both events: `taskId`, `column`, `priorStatus`, `code`, and
`outcome`. `code` is the closed re-derivation vocabulary — what a probe said (`premise-cleared`,
`live-registration`, `foreign-unmerged`, `probe-unknown`) or what a candidate gate said (`paused`,
`workspace-task`, `wrong-lane`, `probe-threw`) — so one query over
`task:reconcile-stale-acquisition-conflict-no-action` answers "why is this card still parked" without
reading the row. A surviving worktree path and a live branch registration share `live-registration`
because both are the same physical refusal; a tip already merged, a tip attributed to the card, and a
branch that no longer exists all report `premise-cleared`, which is also the only code that can clear.
A refusal is deduped per `(card, code)`, so a card that keeps refusing for the same reason reports once
per process rather than once per hourly pass, while a new reason for the same card is announced.

**`recovery-park-hold` (RUFU-395)** is the gate code for a card sitting on its own branch-conflict
exhaustion park. Every re-encounter of that park is now silent by contract — no task-row write, no
History line, no park row, no refusal row — so without this code the suppression would be literally
unobservable and "why is this card not moving" would have no answer. It is emitted once per card rather
than once per pass, which is what keeps the silence from becoming a void. The same change made
`priorStatus` honest on this family: it previously hardcoded `"failed"`, while a card parked on the
exhaustion hold is `paused`, and a diagnostic that misreports the state it is describing is worse than
none.

### The branch-conflict exhaustion register (RUFU-395)

`task:branch-conflict-recovery-parked` is emitted once per exhaustion park from any of its six sources,
with `boundedPasses` carrying **this recovery family's own** refusal count from
`sourceMetadata.branchConflictRecoveryEpisode`. It never carries `task.recoveryRetryCount`, which is
also written by planning's stale-branch recovery, the executor's worktree-failure path, triage's
planning budget, and `recordRetry`: a park row that reported that field could state a pass count the
branch-conflict family never produced (`after 26 bounded passes (budget 3)` was measured against a
single unmerged commit). A park persists no counter at all, so the reported number cannot exceed the
declared budget from any source.

`branch-worktree:irreducible-pause` gains `recoverySuppressed: true` plus `boundedPasses` on a pass
that found the hold already standing, which is the only trace such a pass leaves. Its metadata stays
ids/counts/fixed outcomes; the refusal sentence, the branch name, the worktree path, and any reviewer
prose stay out of both events, and both travel the FN-9175 bounded seam, so telemetry can neither
change nor delay a park.

The branch name, the worktree path, the refusal sentence, and any commit SHA are never recorded. That
is not tidiness: the probe returns an enum precisely so no caller can decide from prose, and the
sentence it replaced is exactly the artefact this sweep exists to stop trusting. Both events are
deliberately outside the curated delivery-pipeline catalogue and document as prose here.

### Scheduler pass stall

`scheduler:pass-stalled` records one scheduling pass whose re-entrance guard had to be forced open, emitted once per stall episode (not per interval tick) from `Scheduler.reportStuckPass`. Metadata is `leg` (the pass leg reached, from the closed set `idle` / `board-read` / `mission-symbol-locks` / `hold-release-sweep` / `post-sweep-reread` / `advisory-reporters`), `inFlightMs` rounded to whole seconds, `thresholdMs`, and the fixed `outcome` `guard-forced-open`. `target` and `runId` carry the project id; the board's root path never enters the row.

The row exists because the log line is not durable: the process log was measured truncating in place on 2026-10-30, which destroyed every force-open reading that day. Emission goes through the FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot delay or change the dispatch decision that follows the force-open. This event is deliberately outside the curated delivery-pipeline catalogue and is documented here as prose.

### Hold-release pass accounting row (RUFU-1207)

`scheduler:hold-release-pass` records one hold/release sweep pass that is worth reading — a pass that truncated against its budget, or a pass that overran it — emitted with `agentId: "scheduler"` and a per-project, per-window `runId` (`hold-release-pass:<projectKey>:<bucket>`), so a sustained standstill keeps producing rows at the `WEDGE_RENOTIFY_COOLDOWN_MS` cadence instead of one per pass. `domain` is `database` and `target` is the project id. Metadata is counts, durations and fixed booleans only: `phaseMs` (the disjoint named evaluate buckets), `prefetchMs`, `prefetchChildrenMs` (the named `prefetch:*` reading legs in ms — `prefetch:settings`, `prefetch:board-read`, `prefetch:selection-batch`, `prefetch:selection-fallback`, `prefetch:pool-map` — and the defensive `prefetch:residual`; `sum(children) + residual === prefetchMs` always holds, RUFU-1406), `irResolveMs`, `evaluateMs`, `unattributedMs`, `sweepMs`, `budgetMs`, `budgetOverrunMs` (wall time beyond the TOTAL declared window — prefetch allowance + release budget + post-loop allowance; on a preamble-truncated pass the release budget was never charged, so quoting it as overrun would be a second lie, RUFU-1406), `budgetTruncated`, `truncatedInPreamble`, `prefetchTruncated` (the reading phase spent its allowance; present only on a preamble-truncation row, mirroring `truncatedInPreamble`'s absence convention), `unevaluatedCount`, `scannedCount`, `heldCandidateCount`, `evaluatedCount`, `armedFirstCount`, `rotatedDeferredCount`, `fairnessQueueCount`, `fairnessAdvancedCount`, `fairnessDroppedCount`, `starvedArmedCount`, `neverEvaluatedAnnouncedCount`, `neverEvaluatedResolvedCount`, `releasedCount`, `heldCount`, `boardReadCount`, `postLoopAllowanceMs`, `postLoopWriteCount`, `postLoopWithheldCount`, and `postLoopWithheldByPhase` — present only when the pass withheld something, but then **total** over the five declared phase names, zeros included, so a reader never answers "which phase ran out?" from a missing key (RUFU-372's rule: an absent count means nothing was asked, never an empty pool). No card id, task title, refusal sentence, phase prose or path enters the row; the per-card story already lives on that card's History line, and the two surfaces are kept honest by quoting one measurement each. The preamble-truncation shape writes the zero-work subset of the same key set, so a pass that never reached the candidate loop is still readable.

The row exists because none of these numbers survived to be read. The measured standstill was `project=22695b079b414c5f91215f303756f0a4` on 2026-11-30: five pass summaries in 20 minutes, running 100 s to 2 117 s against the 10 000 ms budget, releasing 0 cards, with `unevaluated=984`, `held=3`, `unevaluatedCount 984`, `heldCandidateCount 3`, `moves/30m=0` and `live_exec=0`. Every one of those readings existed only in a `scheduler.log` line, so answering "what did the release sweep do, and to which cards" meant `journalctl`. `boardReadCount` is the field that makes the duplicated board read visible: a scheduler tick now hands the sweep its own rows, so the pass reports `tasks=0` for a read the tick paid — the read moved, it did not vanish. `postLoopWriteCount` and `postLoopWithheld*` are the fields that bound the write tail: a pass that reached only 1 of 984 cards was spending 25 minutes AFTER its evaluation loop, on writes no bound covered. Emission is the FN-9175 bounded seam and deliberately fire-and-forget — telemetry becoming a lifecycle dependency of the sweep it is reporting on is the FN-9175 inversion. This event is deliberately outside the curated delivery-pipeline catalogue and is documented here as prose, for the same reason as `scheduler:pass-stalled`: it describes a scheduler pass, not a delivery.

**`evaluatedCount` is the pass's reach, and it is not `scannedCount` (RUFU-1296).** `scannedCount` and the line's `over N tasks` are both the size of the one board read, and `heldCandidateCount` counts holds reached, so before this key nothing on the row or on the line said how many cards a pass actually looked at. That absence is what made a 19-second pass readable only as `16 541 ms / 371 tasks ≈ 45 ms per held card` — a residual (`evaluateMs` is `sweepMs − prefetchMs − irResolveMs`, so it also carries `order-build` and every post-loop phase) divided by the board rather than by the reach. `evaluatedCount` is `evaluatedTaskIds.size`, taken at the end of the candidate loop — the same `Set` RUFU-807's badge clear and `ReleaseQueue.consume` already treat as the sole authority for "was this card examined?", so the count adds no second opinion about one fact. It prints as its own field on the journal line (`examined=N`, outside the reconciling parenthesis) and on this row, including the zero on a preamble-truncated pass, because "it examined nothing" is the fact that makes a long pass legible. Every pre-existing field on the line keeps its position and spelling so `grep -o 'fairness-advanced=[0-9]*'` still works unmodified.

**The row is a deduped alert and may not be counted as a pass count (RUFU-1296).** The row is written only for a pass that was not fine, and only once per `<projectKey>:<truncated|overran>` per `WEDGE_RENOTIFY_COOLDOWN_MS` window. On the live board that produced 8 rows in 2 hours beside 253 journal lines, and the ratio is the dedupe, not a disagreement between two working instruments — a census that reads the row count as a beat count under-states the board by that factor. The journal line is the per-pass instrument but its LEVEL is shape-dependent (truncated, or at or above `SLOW_SWEEP_WARN_MS = 2 000`, goes to `warn`; a pass that released something goes to `log`; everything else goes to `debug`), so a `warn`-only census counts pass shapes rather than passes. Pinned by `hold-release-pass-row-not-a-pass-count.test.ts` (row) and by AC5 of `hold-release-sweep-fairness-advance-per-pass.test.ts` (level).

**`post-loop-publish` is priced before it starts (RUFU-1296).** Two RunFusion passes put the whole pass overrun inside that one bucket — `post-loop-publish=6718ms` beside `budgetOverrunMs=6731ms` with `held=8`, and `7 632 ms` on the next pass — i.e. 3.4× the `postLoopAllowanceMs = 2 000` the row itself reports. The fan-out is the only post-loop phase that does not run through `runPostLoopSlices`, so it consulted neither of the two bounds RUFU-1311 built for the others: it never asked whether the remaining allowance could pay for a publish, and it never folded a completed publish's cost into the carried per-write estimate, which left that estimate at `0` and therefore `Infinity`-affordable for every phase that reads it. A publish now begins only while the remaining allowance can be believed to pay for one, and each completed publish observes its own cost; the refused tail is reported through the unchanged `postLoopWithheldCount` / `postLoopWithheldByPhase["post-loop-publish"]` pair. No key was added or widened, `postLoopAllowanceMs` stays `2 000`, and the pass-wide awaited-write ceiling stays `400`.

### Boot heap ceiling observation (RUFU-462)

`runtime:heap-ceiling` records one boot of a dashboard process whose V8 heap ceiling nobody chose: no
`--max-old-space-size` in `execArgv` and none in `NODE_OPTIONS`, so V8 used its platform default. On the
host that motivated this row the board was killed 28 times under the supervisor at 3.90–4.03 GB heap
(`Ineffective mark-compacts near heap limit`) while `/api/health` answered `ok` on every one of those
probes, because the health payload reported uptime, RSS, and event-loop delay while omitting the one
number that explained the deaths. The condition was therefore knowable only from a body count, and the
cardinality of "how many boots came up unconfigured?" existed nowhere.

The row is written by `reportHeapCeilingAtBoot()` (`packages/dashboard/src/heap-ceiling-notice.ts`), whose
sole call site is `createServer()` — the same function the CLI boot, the embedded desktop host, and tests
all go through, so one wiring covers every boot shape instead of maintaining a second copy of the
decision. It is emitted once per boot, fire-and-forget, through the FN-9177 bounded core seam
(`emitBoundedRunAudit`), so an absent, throwing, rejecting, or hanging audit sink cannot alter, delay, or
fail the boot that is reporting it. Only the default case writes a row: a ceiling a launch site declared
gets a log line and no audit row, because a declared value is not a condition worth counting and a quiet
row set is what makes this one countable.

Metadata is a byte count, one fixed three-value enum, and one boolean — `heapLimitBytes`, `source`
(`execArgv` / `NODE_OPTIONS` / `v8-default`), and `isV8Default`. The row describes the *site* and never its
*contents*: `source` says which launch site carried the flag, while the raw `NODE_OPTIONS` string is never
recorded. That variable legitimately carries connection strings and credential arguments on some hosts,
and the audit store is readable by anything with query access to it, so quoting it would turn an
observability row into a secret-leak surface. `runId` is `runtime:heap-ceiling:boot:<pid>`, which names the
process without putting a filesystem path or launch-environment text into metadata.

Like RUFU-279's `memory:*` trio, this event is deliberately absent from the curated delivery-pipeline
catalogue: `run-audit-catalogue.test.ts` locks that list table-for-table against the category tables above,
and a process's memory ceiling is not a delivery-pipeline step, so this section is written in prose rather
than as a table row. It is declared in `@fusion/core`'s `RunAuditMutationType` — the same placement as
RUFU-259's dashboard-emitted `task:comment-delivery` pair — because the emitter reaches its sink through
the core seam, not the engine's `DatabaseMutationType`.

### A vitest kill performed while attribution was off (RUFU-1136)

`process:vitest-attribution-unavailable` records one vitest kill in which at least one `SIGKILL` went
out while the cross-checkout isolation guarantee was NOT in force. RUFU-760 made the vitest probe attribute every candidate by its
working directory and kept the fail-open direction deliberately: an unreadable cwd is not evidence of
foreign ownership, so the candidate stays killable, because the alternative disables the kill path on
every host without a proc table. Where the proc table cannot be read at all (macOS, a restricted
container, Windows' early return), that same fail-open direction means the set a `SIGKILL` covered is
the whole machine - the pre-attribution shape. The seam knew this (`scoped:false`, and
`procTableAvailable:false` from `readProcessCwds()`) and no surface said it, so an operator pressed the
button unable to tell a scoped kill from a machine-wide one, and afterward nothing anywhere recorded
which of the two had happened. "How often did we kill machine-wide?" was not a queryable question.

The row is written by `recordVitestKillAttribution()` (`packages/core/src/process/vitest-attribution-audit.ts`)
from three call sites named by the closed `source` enum: `dashboard-kill` (`POST /api/kill-vitest`),
`tui-kill` (the terminal dashboard's `[k]` shortcut), and `tui-auto-kill` (the memory-pressure guard,
which is its own value rather than a flag because it fires with no operator at the keyboard and so
answers a different question). Each caller passes the inventory the kill itself used, so the row and the
signal can never disagree about which scan they describe. An `attributed` kill writes NOTHING: the row
exists only to mark an absent guarantee, and a row per healthy kill would bury the signal it exists to
carry.

Metadata is exactly five keys - `source`, `state`, `killedCount`, `candidateCount`, `unattributedCount`
- under a synthetic `agentId: "vitest-attribution"`, `domain: "database"`, `target: "vitest-kill"`, and
`runId` `process:vitest-attribution-unavailable:<source>:<bucket>`. `state` is the same four-value
enum every surface renders through `classifyVitestAttribution()` (`attributed` | `partial` |
`unavailable` | `unscoped`), so the row, the Command Center notice, and the TUI kill line can never
state different verdicts about one kill. No pids, no cwds, no paths, and no error text: the working
directory of a spared process is another project's directory, and the audit store is readable by
anything with query access to it.

The bound is one row per `(source, state)` per 15-minute refresh floor
(`VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS`), first emit unconditional and a changed signature
immediate, reusing the cadence the other operator-facing stall and ceiling records already use rather
than inventing a fifth number. Two consequences follow and are intended: the counts describe the FIRST
kill of the window, not its total, exactly as RUFU-372's capacity row already documents; and the bound
is **per process**, so the TUI and the dashboard each hold their own window over the same host
capability, which is how RUFU-462's per-pid writer behaves too. It is a cadence bound, never a gate:
nothing here suppresses the operator-visible notice, which renders from the payload on every refresh
regardless of this window.

A **third** thing writes no row, and it is the guard that keeps the count above trustworthy: a degraded
pass in which nothing was signalled (`killedCount: 0`) writes nothing and - the part that matters -
**claims no window**. Both surfaces run the probe on every keypress and on every memory-pressure
sample, and the memory-pressure guard fires on memory pressure rather than on vitest count, so an empty
`unavailable` scan is the ordinary state of an idle host that happens to have no proc table. Recording
it, or merely letting it spend the bucket, made the row that follows it come back
`window-deduplicated`: the first machine-wide `SIGKILL` of a 15-minute stretch persisted nothing, so
the count this event exists to provide was low by construction on exactly the population whose blast
radius is the whole machine. A pass whose every signal lost the race to an exiting process is the same
case with a different cause - nothing died, nothing is recorded. The writer returns `no-impact` for
both, so a caller can tell "nothing to record" from "a window already covered it". A degraded kill
whose signals landed IS recorded even when a few of them failed - `killedCount` counts the SIGKILLs
that were delivered, and one delivered machine-wide signal is the event.

Like RUFU-462's `runtime:heap-ceiling` and RUFU-279's `memory:*` trio, this event is deliberately absent
from the curated delivery-pipeline catalogue - `run-audit-catalogue.test.ts` scrapes the table rows
above and locks them table-for-table against `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`, so a table row for an
uncatalogued event fails that test, and a host's inability to attribute a process is not a
delivery-pipeline step. It is declared in `@fusion/core`'s `RunAuditMutationType`, the same placement as
the heap-ceiling row, because it has dashboard and CLI callers and `@fusion/core` cannot import
`@fusion/engine`; emission goes through the FN-9177 bounded core seam, so an absent, throwing, rejecting,
hanging, or late-settling sink cannot alter or delay the kill it is reporting.

### An embedded cluster stop that the evidence refused (RUFU-929)

`postgres:cluster-stop-declined` records one embedded-PostgreSQL teardown that the stop decision walked away
from: a process that was allowed by process ownership to signal a postmaster, and left it running because the
live-client evidence said somebody else was still using it. The event exists because of what the outage was
measured to contain — 4 h 28 m of blackout, 47 209 `FATAL: the database system is shutting down` refusals, and
**no row anywhere** saying a process had decided to stop a cluster a surviving process was still connected to.
Both the failure and its fix were uncountable. A refusal is also the *correct* outcome often enough (the
operator pinned `never`, another process holds the claim, the census could not be read) that it needs a durable
surface rather than a console line a repaint erases.

Metadata is ids/counts/fixed enums/booleans and exactly these keys: `outcome` (fixed `declined` — an allowed
stop writes no row of its own, its record is the on-disk per-directory last-stop file), `intent`
(`shutdown` | `own-start-rollback`), `action` (`no-signal` | `detach-leave-running`), `reason` (the closed
`ClusterStopReason` vocabulary named in [storage.md](./storage.md)), `mode` (the resolved operator stop mode),
`claimState` (the closed claim-read vocabulary), `censusAvailable`, `localClientsQuiesced`, `claimRetained`, and
when a census was actually read `reach`, `liveClientBackends`, `fusionClientBackends`, and
`ownershipProbeBackends`.

Two exclusions are the point of the shape. `target` is `embedded-cluster:<port>`, never the data-directory
path — a path is a path, and this family's contract keeps paths out of rows. And the claim token is absent: it
is an instance identity that could be correlated against another process's row, which would turn a lifecycle
row into a way to fingerprint co-resident deployments. No refusal sentence, no census text, and nothing
credential-bearing is representable here, because the census runs against a URL that carries the cluster
password and the emitted shape has no free-text field to put it in.

The row is taskless by nature — a cluster lifecycle belongs to a process, not to a card — so `task_id` stays
NULL and `agentId` is the synthetic `embedded-postgres` (never `system`, which authenticates real mutations),
with `runId` `embedded-postgres:<pid>`. Emission goes through the FN-9177 bounded core seam and is fire-and-forget
from the shutdown path: a refusal arm that could stall on telemetry would be the same class of defect this
card removes, so an absent, throwing, rejecting, or hanging sink cannot delay or alter the teardown it is
reporting on.

Like RUFU-279's `memory:*` trio and RUFU-462's `runtime:heap-ceiling`, this event is deliberately absent from
the curated delivery-pipeline catalogue: `run-audit-catalogue.test.ts` locks that list table-for-table against
the category tables above, and whether an exiting process may signal a postmaster is not a delivery-pipeline
step. That is why this section is prose and not a table row, and why the parity test stays green. It is
declared in `@fusion/core`'s `RunAuditMutationType` — the same placement as the heap-ceiling row — because the
emitter reaches its sink through the core seam, not the engine's `DatabaseMutationType`.

To count the class and see which refusal is dominating:

```sql
SELECT metadata->>'reason', metadata->>'action', metadata->>'mode', count(*)
FROM run_audit_events
WHERE mutation_type = 'postgres:cluster-stop-declined'
GROUP BY 1, 2, 3
ORDER BY 4 DESC;
```

### Graceful-shutdown ceiling (RUFU-928)

`runtime:shutdown-ceiling-engaged` records one engaged graceful-shutdown ceiling: the global budget
expired, so the process recorded what was still outstanding and exited rather than waiting for a step that
would not finish. Three production shutdowns on 2026-11-10 (22 min, \>150 s, \>90 s) each needed `SIGKILL`
and none could name the step still running, because the one diagnostic that could answer that — the
pending-step census — was reachable only through `FUSION_DEBUG_SHUTDOWN`, a flag that must be set **before**
the hang it would diagnose. On a hang that is never, so the evidence did not exist. The ceiling is now
unconditional and this row is its countable mirror. Operator-facing detail: [Bounded shutdown and the
shutdown journal](diagnostics.md#bounded-shutdown-and-the-shutdown-journal).

**The journal is the record; this row is the telemetry.** The authoritative artifact is
`<rootDir>/.fusion/logs/shutdown-journal.jsonl`, written synchronously immediately before the process
leaves, so `SIGKILL` can destroy the process but not the record. This row is best-effort for two
load-bearing reasons. RUFU-453 buffers an accepted emit below the seam in a 25 ms coalescing window, so a
row accepted by a process that is already exiting may never reach disk — which is exactly why it cannot be
the record. And the ceiling path is synchronous by contract, so an emit able to delay it would be a ceiling
the hung step can outrun. Anything that must survive the kill reads the journal, never this row.

Metadata is `launchShape` (`dashboard` / `dashboard-ui-only` / `serve` / `daemon`), `backendMode`
(`embedded` / `external`), `budgetMs`, `stepBudgetMs`, `elapsedMs`, `reason` (`sigterm` / `sigint` /
`restart` / `second-signal` / `supervisor-escalation` / `programmatic` — the last when a caller asked for
shutdown with no signal at all, which `serve` and `daemon` both do on some paths), `ceilingSource`
(`default` / `env`), `escalated`
(boolean), and the counts and measurements `pendingStepCount`, `abandonedStepCount`, `completedStepCount`,
`handleCount`, `sessions`, `auditSinkQueueDepth`, `heapUsedBytes`, `heapLimitBytes`.

It carries fixed enums, booleans, counts and numeric measurements and deliberately not the step **labels**
or the step-name **lists** the journal does carry. Run-audit metadata has no byte cap, so a metadata field
holding a list of names is the one unbounded field in a record whose entire purpose is that it is written
when the process can no longer afford unbounded work; the names live in the byte-capped file that is also
the durable one. The two heap figures are the opposite case: fixed-width numbers that let one query across
every host answer "was this ceiling engaged by a process already near its heap ceiling?" without reading a
per-host file, and `backendMode` is what separates the embedded-cluster outage class from an external-
database stall.
`ceilingSource` distinguishes a default that was simply never widened from a default an operator tried to
override with a value the parser refused — a `0` or `1.5` falls back rather than clamping, and a fallback
with a typo in it must not read as a deliberate 10 s choice. `elapsedMs` is measured against the ceiling so
a row can be checked against the bound it claims to have honoured.

`pendingStepCount` and `abandonedStepCount` are counted separately because they are different questions:
pending means started-and-never-finished, so something is still *running*; abandoned means never started,
so nothing is. Merged, they answer neither.

Like `runtime:heap-ceiling`, this event is deliberately absent from the curated delivery-pipeline
catalogue — a process reaching the end of its own life is a process-lifecycle fact, not a delivery-pipeline
step — and is declared in `@fusion/core`'s `RunAuditMutationType`, reached through the FN-9177 bounded seam
so an absent, throwing, rejecting, or hanging sink cannot alter the exit it is reporting.

### The task list read that was not bound to a project (RUFU-871 slice 2, staged)

`task:unbound-list-read` records a task LIST read executed on a shared-PostgreSQL data layer that
carries no bound project. `project.tasks` is one table partitioned by `project_id` and task identity is
project-local, so that read returns every project's cards into a process that serves one — the measured
mechanism behind a dashboard that grew with uptime at zero live execution (72 341 retained copies of one
foreign project's sentence; strings were 84.6% of the heap). Slice 1 put the partition into the query of
every list read it enumerated; this row is how the reads nobody enumerated yet get counted.

It is a **record**, not a refusal, and that staging is the contract. `TASK_LIST_READ_SCOPE_ENFORCEMENT`
in `packages/core/src/postgres/task-list-read-scope.ts` is the single flip point, and the promotion
condition is written beside it: promote to `"throw"` only once production traffic shows the violating
call-site set is empty or every site is bound. The violating set has been enumerated by hand for three
reads (slice 1) and not for the rest; the PostgreSQL suite's own harness runs an unbound layer over a
per-test cloned database — a legitimate own-database reader, and one this environment cannot run — so a
throw today would be an unmeasured new outage class on a process that already gets watchdog-killed
(RUFU-462), which is a worse outcome than one more diagnostic row.

Metadata is `{ reader, backendMode, enforcement }`: the `module:export` that performed the read (the
bindable site the row exists to name), a fixed backend-mode enum, and the enforcement level in force so a
later flip stays distinguishable in the data. It carries no task id, no row content, and no payload text —
the defect is precisely that this read pulls other projects' content, so a diagnostic that copied any of it
into the audit store would double the leak it reports. One row per violating read **site** per 15-minute
window (`UNBOUND_TASK_LIST_READ_NOTICE_FLOOR_MS`), never per call and never per row: RUFU-393's lesson is
that a bound whose key grows each cycle is a row flood, so the window is the bound and the counter never
enters the dedupe key. The same fact is written once as a warning line naming the remedy
(`createTaskStoreForBackend({ rootDir, projectId })`), because the remedy has to reach someone who never
queries the audit store.

Emission goes through the FN-9177 bounded core seam (`emitBoundedRunAudit` over
`recordRunAuditEvent(layer, …)`), so an absent, throwing, rejecting, or hanging sink cannot alter, delay,
or fail the read that is being reported — the guard must never itself become a lifecycle dependency. The
discriminator is the layer's existing `backend` descriptor (published only by `createAsyncDataLayer` from
`PostgresConnections`), not a new configuration flag: a legacy SQLite store has no async layer at all and
keeps `taskProjectScope`'s documented no-op cross-project read, emitting nothing.

Like RUFU-462's `runtime:heap-ceiling`, this event is deliberately absent from the curated delivery-pipeline
catalogue — a read-path diagnostic is not a delivery-pipeline step — so this section is prose rather than a
table row, and it is declared in `@fusion/core`'s `RunAuditMutationType` because the emitter reaches its
sink through the core seam, not the engine's `DatabaseMutationType`.

### The planning claim a dead turn left behind (RUFU-470)

`task:reconcile-abandoned-planning` records one reclaim of a planning-lane card that was still wearing
`status:"planning"` after the planner turn that wrote that status had died, and
`task:reconcile-abandoned-planning-session-no-action` records one card the same pass examined and left
alone. The sweep is `reconcileAbandonedPlanningSessions` (`packages/engine/src/self-healing.ts`), the only
owner of that shape.

The shape existed because three owners each waited on another. Triage's poll sweep clears every aged
`planning` card, but is suppressed while the processor's `processing` claim is held; triage's re-discovery
admits a `needs-replan` card only while no planner claim is held; and the in-memory eviction that could
release the claim refuses whenever any planner bookkeeping is retained — which is exactly what a dead turn
leaves behind. RUFU-467 sat in that deadlock for 73 minutes on a live engine, and was freed only when its
own hung promise chain resumed. Nothing on the board could answer "why is this card still planning?",
which is the question both rows exist to answer.

Metadata is ids, counts, and fixed enums only — `taskId`, `column`, `claimAgeMs`, `sessionSilenceMs`,
`ceilingMs`, `terminatedSessionCount`, `outcome` (`reclaimed` or `refused`), and `reason`. `claimAgeMs` is
measured from the claim's own start stamp and `sessionSilenceMs` from the last planner-lane agent-log row;
both are the measurement the decision rested on, and neither is `task.updatedAt`, which any writer bumps.
`terminatedSessionCount` counts planner turns the reclaim proved cancelled and disposed, and it is present
on a withheld signal too, because the termination really did happen even when the sweep stood down before
writing the status. Spec text, prompt content, error prose, session identifiers, and paths never enter
either row.

`reason` is a closed vocabulary, and it is the whole diagnostic: `live-session` (one FN-8492 triple leg is
positive, so the card is running), `abort-unproven` (the turn could not be proven cancelled, so nothing was
cleared), `finalize-in-flight` (a Plan Review or finalize handoff owns the card — FN-1312; since RUFU-1253
this refusal fires only while the handoff's OWNING TURN is present — a retained subagent handle whose turn
is gone is the leak the reclaim disposes, not a handoff to preserve),
`triage-owned-unpinned` (since RUFU-1253 this is a decision made from a MEASUREMENT, never from the absence
of one: the claim-age reader enumerates every arm that can name a card — `processingSince`, `finalizingSince`,
`subagentClaimSince` — so an absent answer says no planner claim exists on this card, and the owner of that
shape really is triage's poll sweep, which clears aged `planning` statuses for claim-less cards and is not
suppressed for them. Before RUFU-1253 the reader answered `processingSince` alone, the subagent arm stamped
nothing, and this refusal swept the exact population the sweep existed for — 28 refusals in 12 h on the
measured project, all `triage-owned-unpinned`, while the capacity read counted the same cards as live
planners and held `claimed == maxConcurrent`),
`continuation-active` (the graph owns the next move), `paused`, `human-review-deferred`, `premise-held`
(the lane or one of the two bounds could not be measured), and `race-lost` (another writer moved the card
under the lock). Refusals dedupe per `(taskId, reason)` for the life of the process and re-arm on a
successful reclaim, so a sustained refusal stays countable without re-announcing every pass.

The capacity consequence (RUFU-1253) is the other half of the same story, and it lives in prose here because
no row of this pair records it: the planning-claim producer (`TriageProcessor.getPlanningTaskIds()`) is now
the single authority's mouth — every arm that can name a card stamps its acquisition, and every arm answers
the same bounded proof (`planningClaimIsLive` over `planningClaimEvidence`) before it names. A retained Plan
Review subagent handle whose owning turn is gone is named by nothing, so the capacity enrichment stops
charging it a `planning-live-probe` slot in `task:plan-admission-throttled`'s `claimed`/`holderReasons`, and
the same stamp gives the reclaim pass an age to measure — the two lanes can no longer disagree about the
same row. A live planner (a registered, non-stuck-aborted handle, or a finalize handoff inside its bound)
keeps its slot exactly as before; the six-arm vocabulary, `holderReasons`, and the narrow `waitReason` enum
are unchanged.

Both arms go through the FN-9175 bounded seam (`emitBoundedRunAudit`, never `createRunAuditor`), so
 telemetry can never become the reclaim's lifecycle dependency: an absent, throwing, rejecting, or hanging
 sink leaves the release, the status write, and the History line identical. Like `task:planning-reseed-cycle`
 and `task:planning-admission-stalled`, these two are deliberately outside the curated delivery-pipeline
 catalogue — a stalled planning wait is not a step of the delivery pipeline — and are found by mutation
 type.

### Project runtime unload (RUFU-871)

`project:runtime-toggled` records one operator switch of a project's runtime unload switch, in either
direction. `runtimeEnabled: false` unloads the project's engine runtime: no scheduler pass, no triage
poll, no self-healing maintenance, no heartbeat dispatch, no planner-overseer poll, no
workflow-continuation pump, no cron or maintenance sweep. It is not `globalPause` or `enginePaused` —
those are consulted at the END of a scheduler pass, so the pass and every read it performs keep
running; measured, passes ran 51–183 s per project (max 584 s) across ~25 projects in one process at
~435 DB transactions/second with zero UI requests, which is what held `/api/tasks/page` at 11–26 s
against `/api/health` at 0.09 s. The row exists because the switch has no observable live effect: a
project that silently does nothing is indistinguishable from a dead engine, and the UI badge only
proves what the browser that set it believes.

Metadata is the closed set `projectId`, `priorRuntimeEnabled`, `runtimeEnabled`, `source` — ids, two
booleans, and one fixed enum (`operator-api` | `operator-ui` | `settings-write`), where `source` is
declared by the transport that wrote the switch and never inferred from prose. No project name, no
reason text, no disarmed-lane list. `target` is the project id and `runId` is
`project-runtime-toggle:<projectId>:<timestamp>`, so one switch is one row and a row is attributable
without carrying who typed it. Emission uses the FN-9177 bounded core seam from the dashboard route
(`POST /api/projects/:id/runtime`), so an absent, throwing, rejecting, or hanging sink cannot fail the
switch it reports — the setting write is the durable act, and it lands first.

Disarming never aborts anything: a scheduler pass already in flight finishes normally, which is the
no-data-corruption condition behind the switch. Read paths are never gated, so the project's board,
cards, and history keep answering through the same `TaskStore` while its lanes stand down.

Like `runtime:heap-ceiling`, this event is deliberately absent from the curated delivery-pipeline
catalogue: an operator unloading a project is not a step of the delivery pipeline, so this section is
prose and not a table row. It is declared in `@fusion/core`'s `RunAuditMutationType` because the emitter
reaches its sink through the core seam, not the engine's `DatabaseMutationType`.

### Complete-lane boundary refusals and findings (RUFU-349)

Two rows belong to the invariant "a card enters a complete-trait column only through
merge-confirmed finalization or the no-merge mover". Both are declared in
`@fusion/core`'s `RunAuditMutationType` and both are deliberately absent from the curated
delivery-pipeline catalogue, which is locked table-for-table against the curated rows above.

`task:column-entry-refused-complete-column` records the graph refusing, at node entry, to move a
card forward into a complete-trait column. Node entry is a column-boundary write under
`bypassGuards: true`, so before this refusal existed a node drawn inside the Done column completed
the card BEFORE its gate had produced a verdict, and once the card stood in the terminal lane the
finalizer's evidence fences short-circuited and a later REVISE could never retract the move. The
node is not skipped: it runs in place, so its verdict still goes durable and the repair path stays
reachable. Metadata is `taskId`, `workflowId`, `nodeId`, `fromColumn`, `toColumn`, and a fixed
`code` (`complete-column-node-entry-refused`) - ids, lanes, and one enum. It carries no gate-finding
count on purpose: this refusal is structural and consults no evidence, so a count would claim a
measurement the code never takes. Emission is the FN-9175 bounded seam; a hostile or absent sink
cannot alter the refusal it reports. The authoring counterpart refuses the same shape at save time
(`store.assertWorkflowIrTraitsValid`), naming the offending node, while LOAD stays tolerant so an
already-persisted workflow can still be opened and repaired.

`task:complete-lane-gate-evidence-finding` records one report-only pass over a card ALREADY standing
in a complete-trait column whose required gate evidence refuses or is absent. It is the operator's
only durable answer to "which cards are wrongly in Done?": `fn task reconcile` refuses those cards
(now under the named reason `complete-lane-gate-evidence`, previously the meaningless `not-in-review`)
and lifecycle containment forbids hauling them backward, so visibility is the only repair available.
Metadata is `taskId`, `column`,
`workflowId`, `lane`, `state`, `gateCount`, `recordCount`, and a fixed `outcome` (`reported`) - ids,
counts, and two closed enums drawn from the shipped classifier's own vocabulary. Gate findings, verdict
text, reviewer prose, and the refusal sentence never enter this row; the sentence lives on the card's
History line and the mailbox notice.

The two lanes reach that row by different authorities, which is the distinction that made the sweep
worth having. The **refusing-row** half (`failed`/`REVISE`, a `skipped` with no waiver, an in-flight row
that never settled) comes from the move-side classifier, the same one that refuses a crossing. The
**still-owed** half - gate enabled and ZERO result rows - cannot come from that classifier at all, because
its post-merge `missing` is deliberately never a refusal (at move time the gate has not had its chance to
run, and `getTaskMergeBlocker` already refuses delivery for that shape). So the sweep asks
`getRequiredPostMergeEvidenceDecision` instead - the same requirement authority the merge door consults -
and maps its outcome onto the row's `state` (`resumable` -> `missing`, blocked `pending` -> `in-flight`,
blocked `skipped` -> `unwaived-skip`, blocked `failed`/`not-approved`/`duplicate` -> `not-approved`). Two
consequences follow from reusing that authority rather than re-deriving it, and both are load-bearing: a
card is a candidate only with `mergeDetails.mergeConfirmed === true` (an unlanded card in `done` is the
move guard's population, and two authorities announcing one card is how a report becomes noise), and the
board-level exemptions stay silent - no CI evidence reporter, a delivery shape with no post-merge phase, a
verdict that precedes the contract, or a producer that can never run again (RUFU-430 / RUFU-450). Without
those exemptions the sweep would name every landed card on a reporter-less board, which is precisely the
~700-notices-a-day defect RUFU-283 recorded.

Both rows are bounded, and in two different places, which is the distinction worth keeping: the
refusal row is naturally rare because a compliant graph never attempts the crossing, while the finding
row would otherwise fire once per maintenance tick forever on a card whose state is not self-clearing.
The finding's bound lives on the card, in the key-level `sourceMetadata.completeLaneEvidenceEpisode`,
and is honoured before every emission - an episode write that was refused is not followed by a row. Its
signature carries the lane, gate ids, and state and deliberately excludes every counter, because a bound
whose identity changes each cycle is not a bound. The cadence floor is 15 minutes, so a sustained finding
is at most four records per hour per card, and `recordCount` is how an operator sees a standing condition
age rather than disappear. The mailbox notice is bounded by a DIFFERENT window on purpose - one message per
`(card, lane + state, UTC day)` through the idempotent `sendMessageOnce` seam, on the day bucket of the
sweep's own clock - so the durable record can keep ageing while the alarming surface stays at one message a
day; a `sendMessageOnce` outage leaves the row and the card's History line intact and writes no row of its
own, because "nobody was paged" and "nothing was recorded" must stay distinguishable.

### Review-role entry refusals and the delivery proof (RUFU-516)

`task:column-entry-refused-review-role` records a card's crossing into a review-role column being
declined because the delivery proof MEASURED a refusal: zero own commits on the task branch and no
accepted written justification for a no-commit completion. It is the review-lane counterpart of
`task:column-entry-refused-complete-column` above - same boundary machinery, same in-place posture -
and like that sibling it is declared in `@fusion/core`'s `RunAuditMutationType` and deliberately
absent from the curated delivery-pipeline catalogue, which is locked table-for-table against the
curated rows above; this section is prose, not a table row.

The class it closes is RUFU-290's: a card with no delivered work crossed into review on graph node
entry alone, the execute seam was never consulted, and the review lane admitted it - a REVISE that
then had neither remediation nor owner. Three doors now carry the proof, and all three emit this one
mutation type so a single query counts the whole refusal class; the `gate` discriminator separates
them:

- `gate: "handoff-to-review"` (metadata `taskId`, `gate`, `code`) - the executor's own crossing at
  completion. `handoffToReview` is the stable choke point every clean-completion path funnels
  through; on refusal the handoff is declined in place - the card stays where it stands, no
  `handoffToReview` store write happens, and no status is written by the door.
- `gate: "graph-failure"` (same three keys) - the graph-failure sink's arm for a card standing
  OUTSIDE the review lane whose latest pre-merge row carries an AUTHORED verdict. On refusal the
  remediation producer is scheduled through the same call the review-lane leg uses, so the card gets
  a fix round instead of a fall-through sentence; a producer decline falls to the existing park
  discipline with an honest decline cause.
- no `gate` key (metadata `taskId`, `workflowId`, `nodeId`, `fromColumn`, `toColumn`, `code`) - the
  graph node-entry boundary refusing a crossing into any review-role column. The node still runs in
  place (`entered`, never `suspended`), so its verdict goes durable and the repair path stays
  reachable; the boundary's column belief never advances.

`code` is a closed set with exactly one value today (`no-commits-no-claim`); its presence is the
point - it distinguishes a delivery-proof refusal from the complete-lane structural refusal, which
consults no evidence and therefore carries no measurement. Emission is the FN-9175 bounded seam at
every door, so an absent, throwing, or hanging sink cannot alter a refusal. The measurement itself
degrades open by contract: a provider that cannot answer (`proof-unavailable`) is never a refusal,
because this class's failure mode is a refusal nobody can repair - only a MEASURED zero-commit, no-
claim shape refuses. The refusal sentence, its owner and remedy text, git output, paths, and gate
findings never enter the row; the sentence lives on the card's History line (one windowed
`logEntryOnce` line per card + code, on the shared renotify cooldown) and the engine log.

### Retracting an artifact the registry already accepted (RUFU-433)

`artifact:retracted` records one artifact retraction and one operator restore. It is declared in
`@fusion/core`'s `RunAuditMutationType` and is deliberately absent from the curated delivery-pipeline
catalogue: an artifact-registry correction is not a delivery-pipeline step, so this section is prose rather
than a table row, following the RUFU-462 and RUFU-279 precedent.

The event exists because a retraction is deliberately invisible everywhere else. A review artifact is
merge-grade input that executors, reviewers, and the operator read before deciding to merge; withdrawing
one moves no card, changes no gate verdict, clears no pause, and deletes nothing — not the row, not its
file on disk, not the History line it leaves on the parent card. Without this row the artifact simply
stops appearing in every default read, which is indistinguishable from it never having been registered.
The row is what makes "a claim was made here and then withdrawn" answerable after the fact.

One seam writes it: `retractArtifactImpl` (`packages/core/src/task-store/task-artifacts-ops.ts`), reached
through `store.retractArtifact` and `store.restoreArtifact`. Both the `fn_artifact_*` tool lane and the
dashboard HTTP route call that seam rather than writing the tombstone columns themselves, so neither can
emit the row twice nor skip it. Emission is the FN-9177 bounded core seam (`emitBoundedRunAudit`), so an
absent, throwing, rejecting, or hanging audit sink cannot alter, delay, or fail the retraction it reports.

Metadata is the closed set `artifactId`, `outcome` (fixed enum `retracted` | `restored`), `actorType`
(fixed enum `agent` | `user` | `system`), `reasonChars` (a count), and `taskId` when the artifact has a
parent card. Ids, one count, and fixed enums only. The reason **sentence** never enters metadata: it is
operator-facing prose, and it lives on the tombstone columns and on the parent card's History line, which
is the surface a reader of that card actually consults. `reasonChars` is what lets a query ask "were
retractions explained substantively or with filler?" without any text reaching the audit store at all.

An idempotent repeat emits nothing. When the same actor re-retracts an already-retracted artifact, nothing
changed, so the seam writes no tombstone, no History line, no audit row, and publishes no event — a retry
of a half-delivered tool call therefore cannot drift the tombstone clock or double-narrate the withdrawal.
`runId` is `artifact-retraction:<artifactId>:<action>`, which resolves both halves of one artifact's trail
without putting the artifact's title or content into a lookup key.

### The planning-lifecycle holder that outlived its code (RUFU-600)

`task:planning-lifecycle-orphan-reclaimed` and `task:planning-lifecycle-orphan-withheld` record one pass
each of the `reconcile-planning-lifecycle-orphan-holders` sweep (startup + maintenance batch 2, beside
`reconcile-abandoned-planning-sessions`) over sessions that still hold a card's planning-lifecycle advisory
key after the code that asked for it has gone. The acquisition path now proves its own teardown, so what is
left for a sweep to find is a holder another process, or an older build, abandoned. PostgreSQL offers no
lever over a foreign advisory holder except ending its session — `pg_advisory_unlock` releases only the
calling session's keys and `pg_cancel_backend` cannot unhold an idle-in-transaction one — so the sweep's
only action is `pg_terminate_backend`, which is why eligibility is a conjunction rather than an age guess:
the holder must carry the `fusion-planning:` prefix this product stamps on the `application_name` it opened
with (a client outside this product is never a candidate at any age, in the sweep or in the release route),
named the card it opened for, sit past the 15-minute floor PostgreSQL measures from the session's own state
change, not be running a statement, not be a session this process registered as live, belong to a card with
no planning or execution liveness signal, and still be the same pid the key reports when it is re-read
immediately before the act. The age floor and the card-liveness veto are enforced by the shared release
surface itself (`releasePlanningLifecycleAdvisoryKey`, whose floor constant
`PLANNING_LIFECYCLE_RELEASE_AGE_FLOOR_MS` the sweep imports rather than restates), so a caller cannot reach
a terminate by forgetting to check, and a route cannot lower the floor from a request body.

Metadata is a closed set of ids/counts/fixed outcomes — `taskId`, `holderLabel`, `pid`, `holderState`,
`ageMs`, `outcome` — emitted through the FN-9175 bounded seam under the synthetic `self-healing` run id.
Holder identity comes from `application_name` and never from a lock row: an advisory key is a `hashtext()`
digest and cannot name a card. A holder that names nothing reports `taskId: null` and is skipped rather than
guessed, so the withheld row's `outcome` vocabulary (`already-free`, `holder-moved`, `session-live`,
`card-live`, `terminate-refused`, `release-unproven`, `skipped`) is also the answer to "why is this session
still holding my card". Each refusal the shared release surface answers with folds onto that closed
vocabulary rather than widening it — a holder too young to be dead or a session that turned out to be
running reports `session-live`, a card that shows planning or execution liveness or a caller who cannot prove
it idle reports `card-live`, and a holder this product did not open or one the key no longer names reports
`holder-moved` — so one query still answers the operator's question without a new mutation type per reason.
`ageMs` is PostgreSQL's own measurement of the session state change, not a value
this process computed, and it is the number an operator needs when deciding to reclaim by hand through the
card's `planning-lock` route.

The sweep writes no `column`, no `status`, no `paused` and no `pauseReason`: a reclaimed key only stops
refusing the next acquirer, and the normal scheduler releases the card. Refusals dedupe per
`(card, outcome)` for the lifetime of the process, so a sustained refusal stays countable without
re-announcing every pass, and an accepted reclaim always also writes one task-history line, because the
operator's question is always about one specific card. Like RUFU-462's `runtime:heap-ceiling`, both events
are deliberately absent from the curated delivery-pipeline catalogue, which `run-audit-catalogue.test.ts`
locks table-for-table against this file.

### The leg a lane never materialised (RUFU-425)

`worktree:lane-leg-refusal` records the one event where a workspace lane was asked for a verdict it is
not able to give: a declared member leg under `task.workspaceWorktrees` whose directory is empty, absent,
or is not its own repository. Git resolves upward from such a path, so `rev-parse HEAD` answers with the
enclosing superproject's commit and `git status --porcelain` reports the folder containing the leg. That
affordance produced two recorded wrong verdicts on a six-lane project — a verification gate that wrote
`pass` with a green suite run in an empty directory, and an emptiness proof that answered `empty` and so
released a file-scope lease and authorised a worktree removal — while the only evidence of either was an
out-of-band operator probe of the folder itself, because nothing on the card distinguished "zero commits
ahead and clean" from "nothing here at all".

The row is written by `recordLaneLegRefusal`
(`packages/engine/src/worktree/lane-leg-refusal.ts`), the single place a refusal reaches the board, and
both of its durable effects are emitted there: one task-history line and this audit row. A refusal that
recorded only its audit row would reproduce the exact defect the card was raised for — a false green
whose only trace is a filesystem fact — so the History line carries what the row deliberately omits: the
classification's plain-language description, the refusal code, the seam that recorded it, the recorded
path, the directory's entry count (`unreadable` when the directory could not be read), and how many legs
the card declared. Metadata is ids, fixed enums and counts only — `taskId`, the refusing `repository`,
`code` from the closed refusal-code set, `source` from `deterministic-verification` / `checkout-emptiness`,
`legCount`, and `entryCount` (nullable) — because the refusal code is what a query groups on. A path is
not a dimension anybody groups by, and putting the recorded path there would name a filesystem location in
a store readable by anything with query access. `target` is the repository KEY from the task record, and
an emit without a run context lands under the synthetic `lane-leg-gate` agent and run id.

Emission is the FN-9175 bounded seam (`emitBoundedRunAudit` from `packages/engine/src/util/run-audit.ts`,
the wrapper that adds `phase`/`source`/`taskLineageId`), so an absent, throwing, rejecting, or hanging
audit sink cannot alter, delay, or replace the verdict being reported — pinned in
`packages/engine/src/worktree/__tests__/lane-leg-refusal.test.ts` by asserting a rejecting sink leaves the
refusal and the returned verdict identical. Bounded emission is not a courtesy here: the checkout-emptiness
prover answers `unknown` on the scheduler's admission path for every pass of a refused leg, so a prover
that awaited its own telemetry would have made an unreachable audit store a scheduling dependency. The
announcement is therefore bounded per path while the protective verdict is not.

The event is deliberately absent from the curated delivery-pipeline catalogue, which
`run-audit-catalogue.test.ts` locks table-for-table against this file: a lane that cannot be measured is
not a delivery step, and adding a row there would make an unmaterialised checkout look like a stage every
card is expected to pass through. Like RUFU-462's `runtime:heap-ceiling` and RUFU-279's `memory:*` trio,
it is documented in prose and declared in the typed catalogue module only. The paired surfaces — the
verification gate's `verificationFailure.reason: "lane-legs-not-materialized"`, the executor's
`LANE_LEGS_NOT_MATERIALIZED:` error prefix, and the invariant itself — are in *Architecture → Lane-leg
measurement invariant*.

### A Stash read that was refused rather than empty (RUFU-994)

`memory:stash-read-refused` records one refusal per (Stash server, code) per 15-minute window, at the
moment a project-memory read gave up. The event exists because a refused read and an empty memory store
were the same answer. On the host that motivated it, the Stash container log showed
`/api/v1/me/sessions/events/semantic-search` answered `401 Unauthorized` 2 334 times and the keyword
search likewise, while `POST /api/v1/me/sessions/events/batch` from the same process answered `201
Created` 8 320 times. Fusion reported none of that: every read surface — per-turn recall, the proactive
cue block, `fn_memory_search`, the Review Read path, `exists()` — fails closed to `[]` / `""` / `false`
by design, so "we were not allowed to look" was indistinguishable from "this project has stored
nothing". The operator's own requirement names the pair: *a recall that failed for auth must be
distinguishable from an entry where there really is nothing to find.*

The cause was an asymmetry in one argument, not in the transport: every write caller runs
`resolveStashMemorySettings(store, settings)` and so reaches the transport with the resolved global
`stash-api-key` secret, while every read path passed raw settings, whose `stashApiKey` is the schema
default empty string. The transport's `if (apiKey)` header rule then sent no `Authorization` header at
all. The refusal was real, correct on the server's side, and invisible on ours.

Metadata is four keys: `endpoint` (fixed enum `keyword-search` | `semantic-search` | `recent-events` | `read` |
`exists` — RUFU-1152 added `recent-events` for the lane that answers a query with no terms, so a refusal on a
broad recall no longer appears as a keyword-search refusal; `read()` and `exists()` keep their own surface ids
and record once each),
`code` (the closed read-outcome vocabulary in
[`docs/memory-backend-integration.md`](memory-backend-integration.md) § 3 — `key-unresolved`,
`refused-auth`, `refused-capability`, `refused-scope`, `rejected-request`, `timeout`, `no-connection`, `unreachable`,
`malformed`), `keyResolved`
(boolean), and `resultCount` (number). Nothing else may enter the row. Two codes are absent by
decision: `ok` writes no row, and neither does `no-match`, because `no-match` is the honest empty answer
and auditing it would bury the refusals under exactly the traffic the operator is trying to count —
`memory:stash-read-refused` therefore means "refusals", never "reads". `key-unresolved` is kept distinct
from `refused-auth` because they name different knobs: the first means Fusion sent no credential
(configuration), the second means Stash refused one it received (a wrong, revoked, or ungranted key).
Collapsing them would send the operator to the wrong one.

Neither the Stash URL nor the server's refusal sentence appears anywhere in the row, and `target` is the
fixed literal `stash-memory`. A Stash URL may legitimately carry credentials in its userinfo segment and
the audit store is readable by anything with query access to it — the same rule FN-9059 states for remote
URLs — so the URL stays the diagnostics map's internal dedupe key, and the sentence lives in the log line
where an operator is already looking. The `runId` names the (endpoint, code) pair instead of a server.

Emission is `reportStashReadOutcome()` in `packages/core/src/memory/memory-backend-stash.ts`, called from
the four core read entries (`readProjectMemoryWithBackend`, `searchProjectMemory`,
`buildProactiveMemoryCueBlock`, `buildPerTurnMemoryRecallCue`) — the places that already hold a
`TaskStore`, which satisfies both the resolver's duck type and the audit sink host, so no second store is
opened for telemetry. It is fire-and-forget through the FN-9177 bounded core seam: an absent, throwing,
rejecting, or never-settling sink leaves the recall result, the log line, and the recorded code identical
(pinned in `packages/core/src/memory/__tests__/stash-read-auth-transport.test.ts`), and the dedupe marker
advances even when the sink fails, so a broken audit store cannot become a row flood.

The bound is deliberate: a busy chat lane recalls every turn, so an unbounded emit on a standing
misconfiguration would write one row per turn. Fifteen minutes matches RUFU-393's stall-record floor, which
keeps a sustained refusal countable at four rows a day per (server, code) instead of one per message. The
same window carries one `log.warn` naming the code and endpoint class, and `GET /api/memory/backend` plus
`POST /api/memory/test` return the last outcome code as `stashReadOutcome` so the answer is available in
the memory settings surface the operator already opens.

FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160): `unreachable` used to be the single code
for every rejection with no status digits, so "the server answered later than the 10 s request bound"
and "nothing answered the connection at all" — opposite failures with opposite repairs — shared one row
value, and 78 such rows across three projects over seven days could not say which knob to turn. The
vocabulary now carries `timeout` (written only on this transport's own bound marker or a code in
`STASH_TRANSPORT_TIMEOUT_ERROR_CODES`) and `no-connection` (written only on a code actually present in
`STASH_TRANSPORT_CONNECTION_ERROR_CODES`, which makes a dead-server claim unreachable by absence of
evidence). `unreachable` stays declared and stays row-worthy, narrowed to "failed below the status
layer, cause not attributable"; **rows written before the split carry the wider meaning, including
timeouts**, so a query spanning the change must not read old `unreachable` rows as dead servers. A
consequence of the (server, code) key rather than a defect: one server that both refuses connections and
exceeds the bound now produces two rows per window where it produced one, which is precisely the
distinction the event was missing.

Like RUFU-462's `runtime:heap-ceiling`, RUFU-279's `memory:*` trio and RUFU-871's
`task:unbound-list-read`, this event sits deliberately OUTSIDE the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table against the category tables above: whether a memory
read was refused is not a delivery-pipeline step, and a row there would imply every card is expected to
pass through it. It is declared in `@fusion/core`'s `RunAuditMutationType` (the placement RUFU-259
established for core- and dashboard-emitted rows), because its emitter reaches the sink through the core
seam rather than the engine's `DatabaseMutationType`.

### A Stash read that dropped another project's rows (RUFU-1008)

`memory:stash-read-scope` records one filtered read per (Stash server, project, outcome) per 15-minute
window. It is the sibling of `memory:stash-read-refused` above and answers a different question: the
refusal row says *we were not allowed to look*; this row says *we looked, and the answer was not all
ours.*

Stash partitions memory by **owner**, and one operator has exactly one owner id, so every Fusion project
of that operator shares one read domain. Measured on the host that motivated this card: one Stash daemon
answered a `RUFU-1008` project's query with rows whose `metadata.discriminator` was `VLLM`'s and `GEDA`'s.
The read path now verifies each row's identity and drops what is not ours (see
[`docs/memory-backend-integration.md`](memory-backend-integration.md) § 4), which creates a new failure
mode the refusal row cannot describe: a query answered with **zero** usable rows because every row was
crossed out. "Nothing stored" and "everything was filtered away" were about to become the same empty
answer again, one step further along from the RUFU-994 pair.

Metadata is a closed six keys: `outcome` (fixed enum `all-own` | `dropped-foreign` | `dropped-unidentified`),
`matchedCount`, `ownCount`, `droppedForeignCount`, `droppedUnidentifiedCount` (numbers), and `limit`
(the row cap the caller asked for). Since RUFU-1146 the read asks for a window wider than that cap (see
[`docs/memory-backend-integration.md`](memory-backend-integration.md) § 4), so `limit` is still the page
the caller asked for while `matchedCount` counts what the server answered from that window — the ratio
between them is what makes the over-fetch measurable, and no other key changed. `dropped-foreign` wins over `dropped-unidentified` when a read dropped
both classes, and the two counts are reported separately so an operator can tell "the account is shared"
from "the server stopped returning `metadata`" — the first is expected on a multi-project host, the second
means recall is going blind and is the one that needs attention. `all-own` writes **no** row, matching
RUFU-994's `ok` / `no-match` silence: the common healthy read must not generate telemetry, or the drops
would drown in traffic the operator is trying to count.

There is deliberately **no `endpoint` key**, unlike the refusal row. Counts are taken after both the
keyword and the semantic branch have been scoped, so naming an endpoint would attribute a number to a
request the classification does not distinguish. No dropped row's id, text, or uri appears; no other
project's discriminator or name appears; the Stash URL appears nowhere in the row or in `target`, for the
same reason the refusal row omits it — a Stash URL may carry credentials in its userinfo segment and the
audit store is readable by anything with query access to it. `target` is the fixed literal `stash-memory`.

Emission is `reportStashReadScope()`, reached through `reportStashReadScopeForRoot()` from the same four
core read entries RUFU-994 instrumented (`readProjectMemoryWithBackend`, `searchProjectMemory`,
`buildProactiveMemoryCueBlock`, `buildPerTurnMemoryRecallCue`). It is one `log.warn` plus one row per
(server, project, outcome) per window — the same 15-minute floor, because a chat lane recalls every turn
and an unbounded emit would write one row per turn on a host where the sharing is permanent rather than a
misconfiguration. Emission goes through the FN-9177 bounded core seam: an absent, throwing, rejecting, or
never-settling sink leaves the recall result, the log line, and the recorded counts identical, and the
dedupe marker advances even when the sink fails (`packages/core/src/memory/__tests__/stash-read-scope.test.ts`).

### A project index bound to a directory the workspace left behind (RUFU-927)

This one is recorded here so nobody adds the row. The qmd project-memory binding verdict is **not** a
run-audit event: it is a read of `getQmdProjectMemoryIndexStatus`, which the memory status route calls
through the same cached probe the search lane uses. Two reasons it must stay that way, both learned from the
RUFU-994/1008 pair directly above.

- **The question is "what is the binding right now", and an audit row answers "what happened at some
  point."** The verdict changes when an operator re-points an index or moves the workspace, and both answers
  must agree at the moment of reading. A row would also be readable while stale, which is the exact confusion
  this card exists to remove: the failure it repairs was an empty answer being read as a fact about the
  project's memory rather than about Fusion's own pointer.
- **A qmd lane that refuses is already bounded, by its own cadence.** Emitting per refusal would write one
  row per query on the misconfiguration this is most likely to sit on — a permanently drifted binding after a
  move, where every recall in every session refuses identically. RUFU-1008 needed a 15-minute floor for that
  reason on a lane that at least answered; there is no useful rate here to bound.

What the lane *does* persist is the verdict itself, carried to the surfaces that render it: the tool result
of `fn_memory_search` (`details.projectLane`), the tool result of `fn_memory_get` on a failed read
(`details.readFailed`, `details.code`, `details.backend`), and `qmdIndex` on the memory status response.
Those are per-answer and answerable, which is the property an audit row would not have. The credential
redaction `sanitizeMemoryTruthDetail` applies to any detail quoted from a qmd child (`Authorization:` and
`Bearer`) is the same discipline every section above enforces: the child's stderr can carry a remote URL
that holds credentials, and the audit store and the browser both read what we write.

The same counts reach the operator through `stashReadScope` on `GET /api/memory/backend` and
`POST /api/memory/test`, keyed by (configured server, **this** project's discriminator) so one project's
drops never appear on another project's page, and rendered by one shared component
(`MemoryStashScopeNotice`) that both memory surfaces mount — Settings → Memory and the Memory view cannot
word it differently. It says nothing when nothing was dropped.

Like RUFU-462's `runtime:heap-ceiling` and RUFU-279's `memory:*` trio, this event sits deliberately OUTSIDE
the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts` locks table-for-table: whether a
memory read had to discard another project's rows is not a delivery-pipeline step. It is declared in
`@fusion/core`'s `RunAuditMutationType`, because its emitter reaches the sink through the core seam.

### The graph row no consumer would take (RUFU-1050)

`task:reconcile-unclaimed-graph-work` records one repair performed by the owning pass
`reconcile-unclaimed-graph-work` (registered in startup recovery and maintenance batch 1) over a workflow
continuation that every existing consumer had already declined.

The population was measured at 136 todo cards on one board. A card in that shape holds a live planning item
— `state: "runnable"`, `waitReason: "planning"` — while its `task.status` is NULL. Three owners each
declined it for a reason that is individually correct and collectively a hole: the hold/release sweep
releases a planning wait only when `status` carries a value that is not `"planning"`, so a NULL status
fails its status test; the continuation drain reads only the FIFO due page, and a row deferred off that
page is invisible to it; the stranded-reclaim sweep reads only `retryAfter`, which a planning wait does not
set. Nothing dispatched it, and the release surface's sentence for it read "…and will run", so the card
promised a run that no code path existed to deliver.

The pass is a hand-off pass, not a second admission lane, and the row is what proves the difference. Its
three verbs are the authorities that already own each repair: a cleared deferral/lease through the CAS
`transitionWorkflowWorkItem` followed by a kick of the existing continuation handle; an execution re-arm
delegated whole to `attemptExecutionRearm` with the honest `self-healing-stranded-recovery` reason; and a
`needs-replan` write under the planning lifecycle lock, which is triage's own re-admission request. It
never moves a column, never seeds a continuation, and withholds absolutely whenever the FIFO page cannot be
read at all — a pass that cannot tell "queued behind 20 rows" from "never going to be taken" has no
business clearing a queue.

Metadata is ids, two fixed enums, and one counter: `taskId`, `column`, `code` (the decision from the closed
seam vocabulary), `action` (`redrive` / `rearm` / `replan` / `name-terminal`), `itemId`, `nodeSeam`,
`owner`, `outcome`, and `redriveCount`. Decision prose, prompt text, spec bodies, worktree paths, and error
text never enter the row.

`outcome` is the delegated authority's answer, written AFTER the hand-off rather than before it, and it is one
of four values: `repaired` (the authority took the hand-off and reported success), `announced`
(`name-terminal`, which reports a verdict and changes nothing by design), `already-owned` (a legitimate
refusal — another claimant holds the row), and `authority-refused` (the hand-off did not land). The first cut
wrote `repaired` eagerly for every action, so a card whose re-arm the execution authority refused carried a
durable row claiming a repair that had not happened, and `name-terminal` — which repairs nothing by
definition — claimed one too. A record that over-claims is worse than no record: it is durable evidence
pointing at a repair nobody can find. The refusal token the authority returned (`no-work-evidence`,
`not-eligible`, `cas-lost`, …) goes on the card's History line, never in the row.

### The withheld half of that row (RUFU-1050 code review)

`task:reconcile-unclaimed-graph-work-no-action` records one verdict the same pass examined and refused to act
on. The name was already used in the code's own comments, which is exactly the problem: the idiom in this
repository is that a refusal gets a paired `-no-action` event (RUFU-273's `task:planning-admission-stalled`,
RUFU-288's fence park, RUFU-356's acquisition conflict), and this class documented the idiom while emitting
only the acted half. The measured board produced what the review found: a query for the fleet of unclaimed
cards returned zero rows, and the pass's own result tally was dropped by both registrations
(`reconcileUnclaimedGraphWork().then(() => undefined)`), so "nothing happened" and "nothing was claimable"
were the same silent thing and got diagnosed with hand-written SQL.

The pair restores the two facts a refusal has to carry: what was refused, and who owns the card instead. The
`owner` token is where the second fact lives, and it must name an actor that can actually reach the row —
RUFU-1177 added `queue-release-sweep` for a card whose `queued` state a blocker column explains, because the
previous answer named the hold/release sweep from any lane, and that sweep `continue`s past every card whose
column lacks the `hold` trait. RUFU-1075 closed the same claim's second half: even a card standing on a
hold lane was answered `hold-release-sweep` from the status word alone when its deciding row carried a
non-terminal `waitReason: "planning"`, and the sweep's only row read (`readyAtCapacityBoundary`) releases
exclusively on a `capacity` wait, so the named owner provably could not act (170 rows, oldest 16 days,
RUFU-1044 at 22 h). The row's own verifiable evidence now decides — a matching file-scope mirror names
`wake-seams`, a mismatched mirror or a `dependency:` mirror names `stranded-continuation-reclaim`, a live
card blocker column names `queue-release-sweep`, and no evidence falls through to the row ladder, whose
repair verbs (`redrive` + drain kick, or the spent-ceiling `name-terminal` that names the operator on the
card) are the durable outcome. No metadata key, event name, or code value changed; the acted rows simply no
longer carry `owner: "hold-release-sweep"` for a row the release sweep cannot read, and the invariant is
recorded in [`docs/architecture.md`](architecture.md) § Unclaimed graph work invariant as "a status word
never overrides the row's own ownership". A refusal that names an unreachable owner is worse than no owner:
it is a durable record that closes the question. Its
event name is deliberately absent from the curated delivery-pipeline catalogue, exactly like its acted half,
and is documented here as prose so `run-audit-catalogue.test.ts` stays in lock-step.

Metadata is the acted row's closed set plus two durations — `taskId`, `column`, `code`, `action` (always
`none`), `itemId`, `nodeSeam`, `owner`, `outcome` (always `withheld`), `stalenessMs`, `retryAfterMs`,
`redriveCount` — and again no prose.

Three bounds keep a recorded refusal from becoming the row flood it was designed to avoid:

- **Healthy work emits nothing at all.** `not-aged`, `not-planning-lane`, `live-session`, `operator-held`, and
  `auto-merge-off` are counted in the pass result and write no row, no History line, and no episode. RUFU-273
  and RUFU-372 each measured what happens when a sweep announces healthy cards or a card a human is
  deliberately holding: the store fills with cards that are fine and the stall stops being findable.
- **The bound is the card's own episode, not process memory.** `lastAction` and `lastReportedAt` ride the
  `unclaimedGraphWork` episode the pass already owns, so a sustained stall re-announces at most once per the
  six-hour floor *across restarts*. RUFU-318's bound was a process-local key, which limits a sustained stall
  to one row per boot rather than one per window — on a board that crash-loops, that is a flood with a
  healthy-looking cadence. An episode with no `lastReportedAt` (written before this pair of keys existed)
  counts as never announced, so an upgraded board reports the stalls it already has instead of inheriting
  silence.
- **The key never grows.** The repeat identity is `(code, action)` — never a counter or a measurement —
  because RUFU-442 measured what a bound keyed on a changing field does: every poll becomes a first
  occurrence. A code or action change always re-announces, since `due-unclaimed` and `terminal-node-orphan`
  are different questions about the same card.

The same bound gates `action: "name-terminal"`, the one acted verb that writes no repair and is therefore
pure announcement: without it, a card whose remedy is a human produces one row per pass forever. The repair
verbs (`redrive`, `rearm`, `replan`) are never gated there — each is bounded by the authority it hands off
to.

A pass that examined anything also logs its totals (`examined / redriven / rearmed / replanned / named /
withheld`), at `warn` when it acted and `debug` otherwise; zero-candidate passes stay silent. The totals are a
partition, not a running total (RUFU-1177): every card the pass looked at lands in exactly one bucket, and a
hand-off the delegated authority refused (`no-work-evidence`, `not-eligible`, a CAS loss,
`node-unresolvable`) counts as `withheld` — examined, nothing moved. Leaving that card in no bucket made
`examined` exceed every bucket summed, which hid the cost of the widened candidate filter in precisely the
bucket nobody read. The candidate filter itself asks one question and no more: does this card carry a row no
dispatcher can read. Reading `attempt` or `waitReason` there would decide deferral above the seam, and
measured, it kept 42 terminal-row cards from ever being examined. The level split
follows the diagnostics rule for this subsystem, and the vocabulary is `log/debug/warn/error` — this logger
has no `info`, and calling the missing method threw inside the pass's own `try/catch`, which is how a
totals line turned into a swallowed warning on every pass until the falsification run caught it.

The card's own History line is written through `logEntryOnce` (falling back to `logEntry` on a store
without it) under `[unclaimed-graph-work]`, deduped per (card, code, action) on a six-hour floor, so the
operator reading the card sees the same measurement the row carries. Its episode carrier is
`sourceMetadata.unclaimedGraphWork`, written KEY-level, whose `signature` is stamped by the decision seam
itself and never rebuilt by a reader: the redrive budget compares against that exact string, and RUFU-1027's
bound-that-was-not-a-bound came from exactly two writers spelling one key differently.

Two consumers depend on this event's shape staying boring. The operator's Retry clears the episode through
core's shared `buildManualRetryResetPatch` — the key is declared in core's `task-core` for that reason and
that reason only, since core cannot import the engine — and `classifyPlanningStrandedRetry` reads the same
episode as the *evidence* that admits the card to a non-destructive re-arm on all four surfaces. A register
the Retry cannot clear would make the pass refuse a card the operator had just released, and a classifier
that admitted on `status === null` instead would re-plan every healthy newly-triaged card on the board.

This event sits deliberately OUTSIDE the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table against the category tables above: a repair pass over a
row nobody claimed is not a step every card is expected to pass through, and a catalogue row would imply
one. It is declared in the engine's `DatabaseMutationType` because its emitter reaches the sink through the
engine's `emitBoundedRunAudit` seam, and — like every row in this file — it cannot alter, delay, or fail
the repair it reports: an absent, throwing, rejecting, or hanging sink leaves the transition, the re-arm,
and the History line identical.

### The planning-lane worktree pointer whose owner had to prove it (RUFU-893)

`task:reconcile-planning-lane-worktree-identity-no-action` records one pass in which
`SelfHealingManager.reconcileTaskWorktreeMetadata` examined a planning-lane card, could not prove from
live git that its `worktree`/`branch` pointers were dead, and therefore left them standing. Before this
the sweep's planning-lane half cleared those two fields on one observation — whether a directory existed
at the persisted path — while three different code paths (the acquisition error park, the completion
fan-out, the archive disposer) already answered the same question with a tri-state ref probe. The
measured cost was five cards sitting in `todo` with a branch whose `refs/heads/` entry had been pruned:
no owner existed for a planning-lane card with a neutral status, since `reconcile-missing-worktree-merge-active`
is restricted to `in-review` merge-active cards, `reconcile-stale-acquisition-conflict` candidates only
from a card's own rebound lane, `reconcileTerminalBranchConflictParks` reads only complete-role lanes, and
`reconcile-orphaned-workspace-worktree` is workspace-only. A pointer whose premise is a fact about git must
be released by a git measurement, which is now the only thing that releases it.

Metadata is ids and fixed enums only: `taskId`, `column`, `code`, `outcome`, and `outcome` is always the
fixed `"withheld"`. **No branch name, no worktree path, no sha, and not one word of the refusal sentence
enter the row** — those four are the measurement an operator needs, and they live on the card's History
line, which is where the reader already is. A refusal is deduped per `(card, code)`, so a card that keeps
refusing for the same reason reports once rather than once per pass, while a new reason for the same card
is announced; the pass additionally logs its own totals (`examined / kept / cleared / refused`), so "the
sweep found nothing" and "the sweep refused everything it found" are different sentences in the log.

`code` is the closed refusal vocabulary: `ref-divergent` (the branch still carries commits the integration
branch never saw, so the pointers are the only record of unlanded work — the History line names the
commit count), `probe-unknown` (git refused to answer, and an unreadable repository is not proof of
absence), `lane-vocabulary-unreadable` (the role-resolved lane set could not be read, or reads fine but
places this card's lane nowhere this sweep owns), `held-or-live` (operator pause, checkout claim, or
external block stands behind the identity), `workspace-card` (`workspaceWorktrees` is non-empty),
`operator-branch` (`classifyTaskBranchOrigin` resolved the pointer as operator-supplied), and
`unmanaged-path-present` (the persisted directory exists but is not the managed per-id path, so only this
card knows it). `ref-divergent` and `probe-unknown` are the two codes the pre-change tree had no word
for at all, and they are the two that cost real work: a `git branch -D` of a branch whose commits were
never merged is unrecoverable by any later sweep.

The clear arm keeps its existing name and patch shape — `task:auto-recover-worktree-metadata-cleared` with
`{ worktree: null, branch: null, branchWriteOrigin: "engine" }` — as do the rebind and `scopeOverride` arms
and the FN-5256 `task:auto-recover-worktree-metadata-skipped-active` skip; the sweep still has exactly one
owner and this event is the only literal `run-audit.ts` gained. No refusal path deletes anything: no ref,
no directory, no `.git/worktrees/` administration entry, no column move, no `status`/`error` write, no
pause, no stall reason. The four emissions also moved onto `emitBoundedRunAudit`, so an absent, throwing,
rejecting, or hanging sink cannot stop a transition it is only reporting.

This event sits deliberately OUTSIDE the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table: a planning-lane card is not expected to be refused, so
a catalogue row would imply a step every card passes through. It is documented as prose here, declared in
the engine's `DatabaseMutationType`, and emitted under the synthetic `self-healing` agent and run id.

### A workspace teardown refusal and its door (RUFU-537)

`task:reconcile-orphaned-workspace-worktree` grew no event name, no metadata key beyond one added `outcome`,
and no reason value outside one closed set — but three of its dispositions are new, and each exists because the
row and the card had disagreeing stories about the same pointer.

The shape that produced them: `central.projects.path` was edited, and terminal workspace cards kept absolute
member paths into the superseded root. The sweep treated a persisted path as an address, so it either failed a
git command at a directory that was never there or silently skipped an escape-the-root path, while the
per-task-directory tail announced its own view of the same card as `retained-legacy-layout` — a success-shaped
row for a refusal nobody had stated. Historical volume on one board was ~62 `git-teardown-failed` and ~114
`task-directory` rows per 90 minutes, on cards holding nothing left to reclaim.

The new reasons, all inside the event's existing `reason` field: `path-reanchored` and `stale-path-retired`
(a pointer re-based onto the checkout the current root derives, and one released because its directory is gone —
both write no deletion and report `success: true`, because reaching either deleted nothing), plus
`ambiguous-claim` and `shared-repository-address` for the two vetoes that used to be a silent `continue` (a path
git's own `worktree list` attributes to another repository, and a pointer naming the workspace root or a member's
source checkout — the RUFU-390 shape, which the sweep must never remove).

Retirement is metadata plus one prune, not metadata alone, and the distinction is worth the row's `pruned` key:
a clone that outlived its task directory still carries a `.git/worktrees/<name>` administration entry naming it,
and a blanked pointer also removes the card from this sweep's candidacy, so nothing else would ever revisit that
address. One `git worktree prune` at the real repository root clears it; `git worktree remove` never runs at an
address that is not there.

`out-of-root-existing` and `repo-root-missing` are the two parkable causes. They carry the sweep's existing
`success: false` and gain ONE metadata key, `outcome: "parked"`, written once at the crossing of
`WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS` identical passes, alongside `stallCount` and `stallFirstAt`. Attempts
before the bound emit no row at all: an unchanged refusal re-measured on the next maintenance pass is not a
state change, and the number of passes is readable from the single parked row. Park rows also carry no
delivery claim — parking says this sweep stopped looking, never that the work landed.

Two rules bind the pair together, and both were the pre-fix defect. **The bound must be durable:** the attempt
register is `sourceMetadata.workspaceWorktreeTeardownStall` on the card, not a `Map` on the manager, because
this sweep is registered at startup recovery as well as on the maintenance interval, so a process-local counter
restarted every card at attempt 1 on every boot — an attempt register that is not durable is not a bound. Its
twin is that the key is declared in `@fusion/core`, so `buildManualRetryResetPatch` can null it: a park whose
number manual Retry cannot reset has no door. **The register is keyed per repository**
(`…Stall.repos[repoRel]`), not per card: the sweep charges it once per repository ENTRY of the same card inside
one pass, where each charge writes the whole key at key level, so one episode per card let a sibling's charge
replace the register computed from the row read at the pass head — no member of a multi-clone card could reach
the bound, and the one that did had its park destroyed by the next sibling's charge and re-crossed the bound to
re-announce its row and History sentence on every later pass. Every charge therefore carries all siblings and
threads an in-pass overlay of the episodes that pass already accepted, and one parked row plus one sentence is
asserted PER MEMBER. **The sentence must live where a human reads it:** the refusal wording is written to the
card's History line and never into metadata, which stays ids, counts, and fixed enums — and it names no repair
command, because an agent-facing message pointing at an action nobody in the loop can perform is how RUFU-540's
card looped forever.

The same change-of-state rule replaced the tail row's in-memory dedupe. Whether a disposition was already
announced is remembered on the card as `sourceMetadata.workspaceTeardownNotice`, keyed per repository so the
per-task-directory row and an entry row on one card cannot erase each other's memory; a card that leaves the
sweep's candidacy stops being announced about at all, and the record is dropped with its pointer. Like
`wipAdmissionStall`, the notice is a state record that refuses nothing and gates no behavior — it exists so
that "we already told you" survives an engine restart, which the `Set` it replaced did not.

### A dead worktree pointer is rebased, not deleted (RUFU-538)

`task:reconcile-stale-worktree-path` records the one write the rebase sweep makes: a DEAD Fusion-managed
worktree pointer — the singular `task.worktree` column or one `workspaceWorktrees[repo].worktreePath` entry —
rewritten to the same location under the CURRENT project root, once per rebase. It exists because a persisted
path is a claim about the past, never an address: after `central.projects.path` moved, the reclaim sweep's
classification (RUFU-537) fixed the teardown side, but rows it never visits and the acquire decision itself kept
reading the dead string as an address, and on the acquire side that terminalized a card that only needed a
prune (SANE-480).

The event is deliberately narrow in what it can say. Metadata is `{ taskId, surface, repoRelPath?, outcome,
priorState, newState }` — ids and fixed enums only: `surface` is `task` or `workspace-repo`, `repoRelPath` is
the configured member NAME (never a path) and is present only on the workspace surface, `outcome` is `rebased`
today because a refusal writes NO row (a declined candidate is an engine-log warn, not a state change), and
`priorState`/`newState` are the closed pair `out-of-root-dead` -> `in-root`. No path, root prefix, or error
prose ever enters the row; the paths belong in the engine log and the card's History line, which is also where
the operator reads what moved where.

The sweep writes pointers and nothing else — no status, column, pause, error, or externalBlock write, no
lifecycle move, and zero git subprocesses — and every candidate is classified by the same RUFU-537
`classifyWorkspaceWorktreeTeardownPath` predicate before a write is considered: a live directory, a
worktrunk-shaped path, an ambiguous claim, or any teardown veto (paused, merge-pending, live session) is skipped
touched-free. It is registered at startup recovery as well as maintenance batch 2, so a restart does not leave
the dead pointers for the interval to find, and its operator notice is one windowed mailbox message per card per
window, not one per row.

This event sits deliberately OUTSIDE the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts`
locks table-for-table, matching its RUFU-537 siblings: it is documented as prose here, declared in the engine's
`DatabaseMutationType`, and emitted through the FN-9175 bounded seam under the synthetic `self-healing` agent
and run id, so a hostile sink cannot alter the rebase it reports.

### Two acquire-side dispositions on the existing collision event (RUFU-538)

The acquire half adds no new event: it adds two dispositions to the existing `worktree:branch-collision-recovery`
family, because a disposition value on an existing event says the same thing a new event would and a second event
would double the catalogue surface for one decision. Both are emitted at the attach-failure seams of
`NativeWorktreeBackend.create`, bounded to one recovery per acquire:

- `stale-registration-pruned-retry` — the requested branch is registered at a Fusion-managed path outside the
current root whose directory does not exist (the RUFU-537 classifier's `dead-managed-registration` verdict), and
the acquire ran `git worktree prune` at the real repository, verified the registration is gone, and retried the
attach. This is the SANE-480 resolution: the branch was the card's own, known at two addresses, one of them dead
bookkeeping. The disposition is written only when the prune was PROVEN (the post-prune list answers); an entry
that survives prune, an unreadable list, or any other shape writes no disposition and falls through to the
existing ladder. The recovery may issue `git worktree prune` and nothing more — never `worktree remove`, never
`remove --force`, and never a command at a path the code proved only by its shape.
- `adopted-superseded-root-checkout` — the destination the CURRENT layout derives already hosts the requested
branch at the same tip (measured directly: the path exists, its symbolic-ref names the branch, and both tips are
equal), so the acquire adopts it idempotently instead of destroying it. Adoption is wired only at the
attach-failure seams, so an ordinary fresh acquire keeps the existing ladder byte-for-byte; a tip mismatch is
never adopted.

Neither disposition carries a path, a root prefix, a branch name, or an error sentence in its metadata: the
metadata is the fixed ids-and-enums shape the rest of the family carries, and the addresses ride the engine log
and the card's History line. `live-foreign` and `refused-foreign-unmerged` remain reachable for a conflict that
survives this reading — RUFU-568's foreign-history protection is unchanged — and the conservative shapes the
rebase sweep and these arms refuse (a live directory, a worktrunk-shaped path, an ambiguous claim, a sibling
card's group segment) are the same table documented in `docs/workspaces.md`.

### The self-healing pass that died silently (RUFU-898)

`sweep:pass-failure` records one pass-level abort of a self-healing maintenance sweep, and
`sweep:candidate-failure` records one card whose own repair threw inside a sweep that carried on. Both are
authored by `emitSweepFailureAudit` (`packages/engine/src/self-healing/sweep-failure-audit.ts`), a thin
wrapper over the FN-9175 bounded seam (`emitBoundedRunAudit`, never `createRunAuditor`), so telemetry can
never become a recovery pass's lifecycle dependency: an absent, throwing, rejecting, or hanging sink leaves
the pass's return value, its card writes, and its History lines identical.

A sweep that catches its own exception logs one console line and returns `0`. On the board that is
byte-identical to a healthy pass that found no work, so the only thing an operator could observe was "the
cards never moved", and the only way to learn a recovery pass had died was to open the daemon console. Two
instances were measured before this was written, and both were already documented as *fixed* — as test
failures. RUFU-405's own note in `no-verdict-review-stall-park.test.ts` records that a missing store seam
threw, this sweep's outer catch collapsed the whole pass into one log line, and three assertions silently
lost their meaning "with no visible cause"; the card repaired the test fake and left the product's silence
in place. RUFU-470's sweep then arrived with the same shape one day later: a card whose release seam threw
was neither recovered (`task:reconcile-abandoned-planning`) nor declined (`-session-no-action`), because
that family's nine-code refusal vocabulary has no code meaning "this candidate threw" — by design, a
throwing candidate never reaches a decision.

The two events stay separate because the two states are not interchangeable. A pass-level abort means zero
cards were reached; a candidate failure means the pass is still working and exactly one named card is not.
`sweep:pass-failure` therefore carries `sweep`, `outcome: "aborted"`, and `candidateFailureCount` — the
count of candidate rows this same pass already wrote, which is what distinguishes an early abort (`0`) from
a pass that died after doing damage. Its `target` is the sweep name and it carries **no** `taskId`: a pass
spans every card on the board, so naming one card would be a false claim about which one died. A retention
reader that skips a row with no task is the correct reading of that row, and no card is the subject of a
whole-board crash. `sweep:candidate-failure` carries `sweep`, `taskId`, and `stage`, with `target` equal to
the card id.

`sweep` is keyed on the **method** name (`recover-review-tasks-with-failed-pre-merge-steps`), not the
maintenance-batch registration name (`reconcile-review-revival`), because the method name is the string a
reader greps. It is a closed literal union (`SWEEP_FAILURE_SWEEPS`) rather than a free string, as is
`stage` (`SWEEP_FAILURE_STAGES`: `candidate-repair`, `revive`, `no-verdict-recovery`, `continuation-repair`);
the metadata builder accepts neither field as a free string, so a call site cannot coin a code by typos.

A third member joined the family under RUFU-616: `reconcile-stranded-workflow-continuations`, the pass that
is the only owner able to retire a `running` continuation whose lease nobody holds. Its addition came from
a measured silence rather than a hypothesis — on the production board this project's
`workflowWorkItem:reconcile-stranded-*` rows stop dead at 2026-11-25T10:56Z while 157 of its own aged rows
stayed due and other projects went on emitting their reclaim rows — and every verdict row this pass writes
sits at the END of the per-item `try`, so a pass that threw mid-loop lost the action and the evidence of
the attempt together and answered the scheduler with `return 0`. The pass's stage is `continuation-repair`
(one row per stranded continuation whose classifier, re-seed, deferral-episode write, or audit row threw);
its pass-level row counts how many rows it had already charged. This member matters more than the other
two because of what it guards: an unreadable planning claim is only half of RUFU-616, and a reclaim pass
nobody can see is indistinguishable from a board with nothing to reclaim.

Since RUFU-776 this member is also the durable record for a permanently failing continuation row: the
sweep's repeated-failure bound writes a `retryAfter`/`deferredSince`/`lastError` stamp on the row itself
(see "Stranded workflow continuation reclaim" above), but when the row's own transition write is what
throws, no stamp can land, and this per-window row is then the only evidence the row keeps failing —
bounded by the six-hour bucket, never silenced, and the row deliberately stays due.

RUFU-1368 gave this member a **cause and an owner**, after measuring 85 `sweep:candidate-failure` rows in
one four-hour window with no surface a human reads that named either. The cause is a third closed key on
the candidate row: `cause`, drawn from `SWEEP_FAILURE_CAUSES` (`task-read`, `verdict-evaluation`,
`row-transition`, `audit-emit`, `unattributed`), naming WHICH seam inside the arm threw. It is assigned by
construction, never read from prose: the per-item body wraps each risky await in a labelling helper that
sets the label before the operation and clears it after the operation SUCCEEDS, so a throw leaves the
label of the seam that actually died. `unattributed` is an honest absence — a throw no labelled seam
carried — and a row carrying it tells the reader the vocabulary needs one more member. The key is emitted
only when the caller named one: the other sweeps' candidate rows are unchanged, and an absent `cause`
means "this caller did not attribute", never "nothing attributed". `sweepFailureMetadata` still takes no
error parameter, so the no-prose guarantee above is unchanged.

The owner is the **card itself**: `workflow_work_items.task_id` is a cascade foreign key, so a candidate
is always a live card row, and the card carries the ownership. One History line per `(node, cause)` per
six-hour window is written through the duck-typed `logEntryOnce` seam (`retry-refusal-log.ts`'s precedent,
with a `logEntry` fallback and a bounded write race): it names what the pass could not do and what it did
instead, and names no repair command an agent cannot perform. A bare `logEntry` was rejected here — this
sweep's own history records a card accumulating 782 identical recovery lines under it. The console keeps
its evidence but rides the same bound: the per-candidate warn is gated on the episode claim
`emitSweepFailureAudit` returns (one warn per `(sweep, card, stage, window)`, identical repeats demoted to
debug), plus one aggregate warn per pass naming the count. The audit row's per-candidate-per-window
cadence is unchanged, and no window, threshold, or retry was widened to quiet the storm.

What this class still does NOT claim: that the failure recovered, and that the aggregate
`sweep:pass-failure` reporting reaches a human. Who reads the pass-level row is RUFU-1285's open decision
and is deliberately not duplicated here. The intake arithmetic is also worth recording: the 85 rows were
per-candidate-per-window rows across projects and engine restarts (99 `store:open` rows over 14 pids in
one four-hour window re-claim the in-process memo), not candidates multiplied by passes — the dedupe key
already bucketed per window, so the volume was distinct failing candidates and restarts, one of each
per episode.

The instrumented body is `reconcileStrandedContinuationsFrom`, and the registered sweep name is a one-line
caller of it (RUFU-616 step 5). That indirection exists because a second entry point needed the same
fences: `settleStrandedContinuationsForTask(taskId)` lets the boundary that just proved a session is dead —
the stuck-session kill, which disposes a runtime and used to leave the card's `running` row behind — hand
ONE card to this pass instead of growing a second reclaim with its own guards. The per-card entry issues no
whole-board due query, so it cannot reach another card's row, and it keeps the store's due-gate, so a row
the deferral ladder is legitimately hiding stays hidden. Nothing about the rows changed for it: the same
`workflowWorkItem:reconcile-stranded-*` vocabulary, the same `sweep:pass-failure` /
`sweep:candidate-failure` arms, because which boundary triggered a verdict is not a new fact about the
row. One consequence for readers of the family's structural witness: it must read the method that holds
the emits, not the delegator, or it certifies instrumentation it is not looking at.

Error class, message, stack, filesystem paths, and SQL fragments never enter either row. The seam accepts
the caught value as `unknown` and reads nothing from it — a structural claim, so it is proven behaviorally:
`sweep-failure-audit.test.ts` injects an error whose sentence contains a plausible path, an SQL fragment,
and a token, then asserts the emitted row deep-equals the three-key shape and that none of those substrings
appears anywhere in the serialized row. The console line keeps the sentence, exactly as RUFU-273's
`recovery-threw` precedent does.

Dedup is RUFU-318's bucket, keyed by the shared core `WEDGE_RENOTIFY_COOLDOWN_MS` (6 hours) and not by a
copy of that constant: the window's bucket is part of the key, so an expired entry expires by key shape
rather than needing an expiry table. Claim order is prune-then-check — a pass that dies every maintenance
poll for a week stays bounded at four records a day rather than growing the memo forever — and the memo is
in-process per `SelfHealingManager`, the same honest bound the neighbouring refusal dedupe carries.
`sweep:candidate-failure` is keyed by `(card, window)`, so two broken cards produce two rows and one broken
card produces one per window, never one per pass.

These events are a **third fact** and are deliberately added to no existing `-no-action` reason vocabulary.
That vocabulary means "this card was examined and a decision was reached"; these rows mean "the examination
or its repair died", and folding a death into a decision is precisely the laundering this file keeps
refusing. The nearest neighbour is `reviewRemediationDeclineCode`'s `recovery-threw`, which narrates the
CARD — and fires only in the half where no other owner narrated its own hand-off, which is exactly the half
that left the arm with no row at all. That is why the sweep-level row is unconditional for the arm.

To extend the family: any other self-healing pass with a swallow-and-continue catch calls the same two
helpers, and the whole job is adding its method name to `SWEEP_FAILURE_SWEEPS` and its arm to
`SWEEP_FAILURE_STAGES`. A new sweep never joins an existing sweep's vocabulary, and the window bound is a
property of the family, so it is not re-measurable per sweep — the property `sweep-failure-audit.test.ts`
proves is that a third sweep joining the family inherits the bound without restating it.

Both rows sit deliberately OUTSIDE the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts`
locks table-for-table against the category tables above (47 documentation rows, 47 catalogue events — a
48th documentation row without a catalogue entry breaks that test): a pass that died is not a step every
card is expected to pass through, and a catalogue row would imply one. They are declared in the engine's
`DatabaseMutationType` because their emitter reaches the sink through the engine's bounded seam. The `sweep:`
prefix is also disjoint from every prefix already in use, which is what lets a harness that counts *all*
audit rows for a sweep keep its expectations — RUFU-405 had to annotate exactly such a count (`reclaimRows`)
because a new row inside `reconcileAbandonedPlanningSessions` renumbered it.

### A board that stopped advancing entirely (RUFU-1203)

`task:board-stagnation-notice` and `task:board-stagnation-quiescent` are the two halves of one question — *did the
board as a whole stop moving, and what did the operator get told about it?* — and they exist so that question is
answerable from one query instead of from a human polling the board. Both are authored by the
`reconcile-board-stagnation` sweep (`SelfHealingManager.reconcileBoardStagnation`, registered in **startup recovery**
and **maintenance batch 1**) over the FN-9175 bounded seam, under the synthetic `self-healing` agent id, run id
`generateSyntheticRunId("reconcile-board-stagnation", <event>)`, domain `database`, and the fixed `target`
sentinel `board-stagnation` (the row is already project-scoped by its own table; repeating the project id would
name nothing an operator queries on, and the refusal path is precisely where that id is unprovable).

The measured case is **RUFU-408**: a card standing in `todo` with `status: "queued"` and a live
`wipAdmissionStall` episode that the admission lane re-stamped on every pass, while five commits sat on its branch
with nothing landing them. Every alert that could have spoken is gated in a way that misses that shape — a wedge
descriptor needs a card whose own state its classifiers will name (`describeTaskWedge` refuses any card whose status
is not `failed`; `describeTaskWedgeFromStallReason` refuses any card carrying a status string at all), the standing
review-stall discovery is review-lane-only by construction, and each of the notification authority's four progress
legs read `queued` in `todo` as *movement* and cancelled the armed wedge as resolved. The operator-visible output of
the whole episode was zero, and the card's branch work was invisible from the board.

**What makes a freeze provable, and what makes an idle board silent.** The premise is aggregate, reads only the
durable per-move `task:move` rows (never `columnMovedAt`, which a same-column metadata rewrite refreshes and which
every engine-downtime reconciliation bulk-bumps), and is conjunctive over two disjoint destination classes: no move
into a `complete`-role lane inside the completion window (default 24 h) **and** no move whose destination is neither
an intake/hold lane nor an already-complete/review lane inside the advance window (default 72 h). Counting an
arrival into intake or hold would be self-refuting — that arrival *is* the withheld crossing the notice reports, so
the premise could never fire (the RUFU-898 silent-sweep shape); counting a re-entry into a lane a card already
occupies would let one occupant's churn mute the freeze of every other card (RUFU-442's "a bound whose key moves
each cycle is not a bound" in its opposite direction). A third conjunct keeps an idle or empty board quiet: at least
one card must carry a **live withheld-admission episode**, read through core's single
`liveWithheldAdmissionEpisode` predicate, so a genuinely empty board answers `no-live-withheld-episode` and says
nothing. Every card is re-read through `getTask` rather than trusted from a slim list row, because a slim row is not
guaranteed to carry `sourceMetadata` and an episode read off one would leave the premise inert in production while
every injected-fake test stayed green.

**Metadata** is ids/counts/fixed enums only. The notice row carries `outcome` (`delivered | suppressed | unavailable | refused`
— the closed delivery set; `refused` is a blank project id and carries `refusalReason`). `delivered` and `suppressed`
are two different operator facts, not two spellings of one: they are the `inserted` and `deduped` arms of
`deliverMailboxMessageOnce` (RUFU-408 widened that seam off the single `delivered` literal precisely so a consumer
could tell a fresh hand-off from a key it already holds), and mapping `deduped` to `delivered` would make the row
claim an announcement nobody received — the same lie as RUFU-365's "looked delivered, reached nobody". A seam value
that names no arm is reported `unavailable`, so an unprovable announcement stays re-deliverable tomorrow rather than
consuming the day's slot. The mapping is a `Record<MailboxNoticeOutcome, …>`, so a future arm added to the shared
union is a compile error at this site instead of a silent default. `withheldCount`,
`withheldTaskIds` (capped at five), `episodeKinds`, `strandedCount`, `strandedTaskIds` (capped at five),
`completionHours`, `advanceHours`, `longestWaitHours`, `advanceWitnessExcludedCount`, and
`strandedProbeTruncated`. The `-quiescent` row carries `reason`, `withheldCount`, and
`advanceWitnessExcludedCount`, where `reason` is the closed vocabulary `advance-window-progress`,
`complete-window-progress`, `no-live-withheld-episode`, `withheld-population-suppressed`,
`progress-witness-unavailable`, `lane-vocabulary-unreadable` — the last two being *refusals to conclude*, not
measurements of health, which is why a pass that could not read its witness never reports a quiet board. Notice
text, episode payload, card prose, branch names, and error strings never enter either row: the sentences an operator
acts on live on the Mailbox message and in the engine log.

**The bound is a stable signature, not the metadata.** One row is written per `(event, signature, window)`, where
the window is RUFU-318's bucket over the shared core `WEDGE_RENOTIFY_COOLDOWN_MS` (never a copied six-hour literal),
prune-then-check, with per-store state so a restart does not re-open a closed episode. The signature is
**caller-supplied and built from stable fields only** (outcome/event kind, withheld count, the sorted capped ids,
episode kinds, stranded count, the two windows). It is not derived from the metadata blob, and that is the whole
point: the notice row's `longestWaitHours` grows on every pass by construction, so a metadata-derived key would
make every maintenance pass a first pass and the bound would be inert on its own population — RUFU-442/RUFU-523's
measured failure is a bound whose key moves each cycle. Suppression is inherited rather than restated: both
registrations sit behind the `globalPause || enginePaused` gates upstream, so a paused engine emits nothing;
`autoMerge: false` and operator holds suppress per card through the same
`evaluateOverseerHumanControl` predicate the overseer withholds itself with (answered as
`withheld-population-suppressed`, never as a notice row, because nothing was attempted); and the feature ships with
`boardStagnationAlertingEnabled` **false**, so a default deployment performs no read and writes no row at all.

**The row is not the alert.** The alert is one Mailbox message per project per UTC day, written by
`createBoardStagnationNoticeSender` (`packages/engine/src/notification/board-stagnation-notice.ts`) calling
`deliverMailboxMessageOnce` **directly** — never `notifyTaskWedge`, `notifyTaskStallWedge`, or
`maybeNotifyTaskWedge`, whose `hasProgressed` / `isTaskProgressing` / recovery-owner legs are the four cancellers
that swallowed the per-card wedge for exactly this population. An aggregate alert routed through that authority
would have been swallowed by the same legs. Delivery is idempotent on
`board-stagnation:v1:<projectId>:<YYYY-MM-DD>`, and an outcome of `unavailable` (a mailbox outage) does **not**
consume the day's slot, because a notice that never arrived and a notice already sent would otherwise look
identical to the operator the next day. The sweep is report-only: it moves no card, boosts nothing, retries nothing,
and releases no lease — per-card wedge arming is delegated to `NotificationService`, which remains the sole
dispatch authority (RUFU-180), and the stranded-delivery line is enrichment computed after the premise has already
fired, using the tri-state branch-presence leaf plus RUFU-1170's per-branch delivery classifier (a proven `0` is
**not** stranded — ancestry distance reads a squash-landed branch as forever undelivered — and `unknown` is never
absence and is skipped).

Both events sit deliberately **outside** the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table: a board-wide alert is not a step every card is expected to
pass through, and a documentation **table row** for it would fail that test — this section is prose for exactly that
reason, and the exclusion is also stated in the union's own JSDoc (`packages/core/src/types/audit/run-audit.ts`)
so the omission cannot read as an oversight.

### The sweep that could not prove its project root (RUFU-804)

`worktree:repo-root-refused` records one self-healing pass that ran **zero** git commands because it could not
prove its registered project root is a Git repository. It is authored in
`SelfHealingManager.surfaceRepoRootRefusal` (`packages/engine/src/self-healing.ts`) over the FN-9175 bounded
seam (`emitBoundedRunAudit`), with the fixed agent id `self-healing`, the fixed synthetic run id
`repo-root-probe`, and the git domain.

The event exists because two states used to produce identical evidence. Measured on one continuous production
era (daemon pid 4051354 on :4040, boot 2026-10-28 09:31:39Z, 473,765 log lines read at 11:04Z, era continuity
proven by health `uptime` 5,443 s against process `etimes` 5,457 s), the stale-active-branch reclaim sweep
logged `Stale active branch reclaim sweep failed: Command failed: git branch --list 'fusion/*'` followed by
`fatal: not a git repository` plus the `GIT_DISCOVERY_ACROSS_FILESYSTEM not set` line, **7 times — exactly once
per sweep invocation** — while its own success line `Reclaimed <n> stale active fusion branch(es) with no
usable worktree` appeared **0 times** (the bare substring `Reclaimed` matches 21 lines in the same era, all
belonging to two other sweeps, so the needle is not form-dead). `Worktree prune failed: Command failed: git
worktree prune` appeared **2 times** from the same missing precondition. The mechanism was reproduced with a
control: both commands fail at the workspace root `saneca-ws` and succeed in its member
`saneca-ws/lager-manager`, so the failing root is a **workspace folder that is not itself a repository while
its members are**. Because the reclaim sweep's whole per-card loop sat inside one `try`, the first git call
threw before any candidate was examined and the broad catch returned `0` — writing no reclaim row and no
History line. A reader therefore could not distinguish "the sweep ran and found nothing to reclaim" from "the
sweep could not look at all", which is the distinction an operator needs in order to act.

One event serves the whole root-git family; sweep identity is a fixed metadata enum (`sweep`:
`stale-active-branch-reclaim` | `maintenance-worktree-prune`) rather than a second event name — the
single-event style the orphaned-git-child no-action pair already uses — so a reviewer has one refusal
vocabulary to query. The metadata is a closed set of ids, counts and fixed enums only: `sweep`, `reason`
(`missing-root` | `not-repo` | `dubious-ownership` | `git-missing` | `timeout` | `unknown`), `rootState`
(`present` | `missing`), `candidateTaskCount` (the cards whose stale `worktree`/`branch` pointer could **not**
be reclaimed, counted from task rows and never from git), and `outcome: "refused"`. `target` is the fixed
sentinel `project-repo-root`.

`missing-root` is deliberately distinguishable from `git-missing`, and the order of the two probe steps is what
buys it: existence is checked **before** detection, because the shared classifier maps a missing working
directory to `ENOENT` → `git-missing` — a false claim that the git binary is missing, which would send the
operator to reinstall git instead of to fix the project registration.

The repository path, git's stderr, the detection sentence and the command line never enter `target` or
metadata. That is not a redaction policy applied after the fact: the operator sentence that *may* name the path
is produced by the probe (`operatorMessage`) and is handed only to the repeat-suppressed daemon log, which is
the last statement in the surfacing helper. The path has no route into the audit call at all, and
`self-healing-repo-root-refusal.test.ts` asserts the emitted row deep-equals the five-key shape with neither a
path nor an error substring present.

Emission is bounded, not per-pass: a row accompanies the pass whenever at least one durable per-card History
line was actually appended by the RUFU-643 once-seam, and otherwise fires once per manager lifetime through a
per-sweep latch that re-arms on a pass that proves the root — so a root that breaks again after being fixed is
news again. The latch is keyed **per sweep**, because two sweeps refusing inside one maintenance batch are two
distinct facts and a single shared latch made the second refusal silent again, which is the exact evidence gap
this event removes. Zero-candidate refusals are the normal case for the prune pass, which runs at the hourly
churn cadence, so an unbounded row would be an audit flood for one repeated fact. The in-process latch is never
the only bound — the durable per-card once-seam is what survives the supervised dashboard restarts that defeat
in-memory gates.

These rows sit deliberately OUTSIDE the curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts`
locks table-for-table against the category tables above: a sweep that could not inspect its own project root is
not a step every card is expected to pass through, and a documentation **table row** for it would fail that
test — this section is prose for exactly that reason.

### The prompt-mode step that ran out of its budget (RUFU-684)

`task:workflow-step-timeout` records one PROMPT-MODE workflow-step session attempt that reached its
per-attempt budget and was disposed — one row per attempt, so a step that times out twice writes two rows,
never one row about the step. The emitter is the timeout branch of `executeWorkflowStep`
(`packages/engine/src/executor/execute-workflow-step.ts`), and the write is DETACHED:
`void emitBoundedRunAudit(...)` over the FN-9175 bounded seam, never an await. A step that has already
burned its budget must be disposed at once, so a stalled audit sink may not delay that disposal, and the
two-attempt fail-closed contract must not become a consumer of telemetry health. `workflow-step-timeout-run-audit.test.ts`
proves the promise behaviorally: absent, throwing, rejecting, hanging, late-resolving, and late-rejecting
sinks all leave the returned disposition, the session disposal, and the secondary-attempt decision
byte-identical, and raise no unhandled rejection.

The event exists because the class was invisible rather than rare. Before it, the only artifact of a timeout
was a `logEntry` line, and `tasks.log` is capped with its overflow deleted — the retention census this card
opened with read the surviving mirrors and found 361 primary timeouts across 95 cards in the retained agent
logs against ZERO durable rows, i.e. a lower bound, not a rate. On the same board the surviving History
windows held 456 timeout lines and 298 second-attempt re-arms while the durable `tasks.workflowStepResults`
carried the canonical timeout sentence in one row, because an expired primary that the secondary rescued
then approves leaves no terminal trace at all. Nothing countable survived: neither the rate, nor its
distribution by lane, nor whether a timeout is common or pathological, could be answered after retention.

Metadata is a closed ids/counts/fixed-enum set: `{ taskId, lane, workflowStepId, attemptKind, budgetMs,
phase, outcome }`, plus `repoRelPath` on the per-repository workspace review path, which opens one session
per repository and so legitimately writes several rows in one episode — without that key a two-repository
timeout would count as one. `lane` is the shared six-value vocabulary of
`packages/core/src/workflows/workflow-step-timeout-lane.ts` (`plan-review`, `code-review`,
`browser-verification`, `post-merge-verification`, `completion-summary`, `other-prompt-step`),
and `attemptKind` is `primary`,
`same-model-retry`, or `configured-fallback` — the same three attempts the retry contract names, so "timed
out once" and "timed out twice" are distinguishable without reading prose. `outcome` says which side of the
fail-closed bound the row sits on: `attempt-remaining` for a timed-out primary (one documented attempt is
still unspent — it is NOT a claim that a second session was created, since a graph cancellation can still
intervene) and `budget-exhausted` for a timed-out secondary. `other-prompt-step` is the residual
bucket, not a purely non-review one: a prompt step with no built-in identity of its own (an
author-declared review such as `Docs review`, or a built-in remediation prompt node such as
`Browser Verification Remediation`) still carries the review budget whenever review-ness comes from
the name/metadata predicate, so its rows stay in the residual under the review knob. Prompt text,
model output, review notes, findings, fingerprints, and the engine's own timeout sentence never enter
the row.

`lane`, `workflowStepId`, `budgetMs` and `attemptKind` are exactly what `scripts/workflow-step-timeout-census.mjs`
needs to answer the question that motivated the card, and the census reads the same classifier through
`@fusion/core` rather than re-deriving it: a census script cannot import the engine's executor, so an
engine-only predicate would leave the measurement and the budget decision spelling the lanes differently by
construction. `phase` is the node's own `pre-merge`/`post-merge`, or `unspecified` when the caller had none
— defaulting an absent phase to `pre-merge` would turn an unknown into a claim about which side of the
merge the attempt ran on. When no run context is available (per-repository workspace reviews, resumed runs,
non-run callers) the row still lands under the synthetic identity `workflow-step-timeout` with run id
`workflow-step-timeout:<taskId>:<workflowStepId>:<attemptKind>`, following RUFU-259's
`task-comment-delivery` and FN-8600's synthetic `triage` precedent: a row that only survived when a run
happened to be trackable would leave the population this event was created to count exactly as invisible as
it was before.

The row sits deliberately OUTSIDE the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table against the category tables above — a timeout is not a
step every card is expected to pass through, and a catalogue row would imply one. This is the same placement
as RUFU-531's `task:review-verdict-recorded`, RUFU-279's `memory:*` trio, and RUFU-462's
`runtime:heap-ceiling`: documented here in prose, declared in the engine's `DatabaseMutationType`, kept out
of the locked tables. To count the class, group the rows by lane and attempt kind:

```sql
SELECT metadata->>'lane', metadata->>'attemptKind', count(*)
FROM run_audit_events
WHERE mutation_type = 'task:workflow-step-timeout'
GROUP BY 1, 2
ORDER BY 3 DESC;
```

### The merge node that died with no owner (RUFU-834)

A card can reach `in-review` with both pre-merge gates approved, `status` NULL, `error` empty,
`mergeRetries` 0, and its `merge` workflow work item `failed`, and then be driven by nobody. `failed` is a
verdict, not a queue position: the continuation drain claims `runnable`/`retrying` only,
`stranded-continuation-reclaim` refuses terminal states by design, RUFU-308's `execution-rearm` guards both
the WIP lane and the `step-execute` node, and the gate owners (FN-8492, FN-9243, FN-279) re-seed a gate and
never a merge. Measured on RunFusion: RUFU-293 sat that way for 14 days with zero `merge*` audit rows in a
two-hour sample while 104 cards waited on `file-scope:RUFU-293` — 144 `held` rows across three such cards.
The card looked healthy on every field a status gate reads, which is why no revival lane ever claimed it.

`reconcileInertMergeNode` (`packages/engine/src/self-healing.ts`) → `attemptMergeRearm`
(`packages/engine/src/executor/merge-rearm.ts`) is that shape's re-entry owner, and it writes four rows.
They are listed as prose, not as a table: the lock-step test that keeps `docs/run-audit.md` and the curated
catalogue table-for-table reads a documented event out of any row whose leading cell is a backticked event
name, so a table here would be a false claim of membership in that curated set. RUFU-684's
`task:workflow-step-timeout`, RUFU-462's `runtime:heap-ceiling` and RUFU-279's `memory:*` trio are
documented the same way for the same reason.

- `task:merge-rearmed` — one re-arm granted. Metadata `{ taskId, nodeId, reason, attempt, attemptLimit,
  evidence, outcome: "rearmed" }`.
- `task:merge-rearm-exhausted` — the one-shot terminal park. Metadata `{ taskId, nodeId, attempt, refusal,
  attemptLimit, refusalLimit, column, outcome: "parked" }`, read off the row that was just fenced so the
  sentence never reports a snapshot from before the spend.
- `task:reconcile-inert-merge-node` — the sweep granted this card its re-entry. Metadata `{ taskId, column,
  nodeId, code: "eligible", outcome: "rearmed" }`.
- `task:reconcile-inert-merge-node-no-action` — the sweep examined and withheld this card. Metadata
  `{ taskId, column, nodeId, code, outcome: "no-action" }`.

`reason` is the fixed `inert-failed-merge-node`, and `evidence` is the fixed `occupied` — the checkout
prover's only granting verdict, expressed as the enum and never as a path, a diff, or a SHA. `code` on the
withheld row is the refusal verdict from the closed `MergeRarmVerdict` vocabulary in
`packages/engine/src/executor/merge-rearm.ts` — `not-review-lane`, `active-work-exists`, `live-session`,
`no-failed-merge-item`, `failure-belongs-to-gate`, `gate-not-approved`, `merge-blocker-present`,
`human-merge-hold`, `auto-merge-withheld`, `already-landed`, `no-own-work`, `lease-held-by-other`,
`workspace-owned-elsewhere`, `suppressed-paused`, `too-young`, `sentinel-already-parked`, and — since
RUFU-1222 — `stale-claim` (and `eligible`, which appears only on the granting row). `stale-claim` is the
half of `live-session` that used to be invisible: a `running` row whose lease expired without renewal,
whose owner is `reconcile-expired-work-item-claims` below and not this sweep — so one query answers "why is this card still inert" instead of
requiring the engine log. The `-no-action` row is memoised per `(card, code)` on the manager the way RUFU-356
memoises its own: a sustained refusal stays countable without re-announcing every pass, while a card that
starts refusing for a NEW reason still announces itself. A lost race is neither — it emits no row, because
the next pass re-examines it and a row would say nothing actionable.

Like RUFU-531's `task:review-verdict-recorded`, RUFU-279's `memory:*` trio, RUFU-462's
`runtime:heap-ceiling` and RUFU-684's `task:workflow-step-timeout`, these four are deliberately outside the
curated delivery-pipeline catalogue that `run-audit-catalogue.test.ts` locks table-for-table: a re-arm is
not a step every card passes through, and a catalogue row would imply it is. All four go through the
FN-9175 bounded seam (`emitBoundedRunAudit`, never `createRunAuditor`), and
`merge-rearm-budget.test.ts` proves the sink cannot veto the ladder — an absent, throwing, rejecting,
pending, late-resolving or late-rejecting sink leaves the outcome, the attempt count, the seed count and
the single park notice identical.

The row is the ONLY durable trace that a re-entry was granted, for the same reason RUFU-308's
`task:execution-rearmed` pair exists: an execution re-arm writes no lifecycle row. It installs a
`retrying` continuation under a due-gated `retryAfter` through
`replaceActiveTaskWorkflowContinuation` and clears the failure marker
(`{ status: null, error: null }`), and it touches no `column`, no `paused`, no `mergeRetries`, no
`mergeConfirmed` and no `mergeDetails`. That last exclusion is load-bearing and is why the budget lives on
`sourceMetadata[mergeRearmEpisode]`: `cleanupMergeStateForReverification` legitimately nulls
`mergeDetails` and zeroes `mergeRetries` on the stale-merge-state path, so a ladder stored there would be
wiped by an unrelated repair and the ceiling would silently reset to unlimited (RUFU-1027's shape). The
episode is keyed by a signature over the card's merge frontier — task id, selected workflow, the sorted
merge-region node ids, and whether the pre-merge gates are satisfied — so a genuinely changed question
starts a fresh budget while an unchanged one cannot buy attempts by waiting. Manual Retry clears the
episode in the same statement that zeroes the legacy counters (`buildManualRetryResetPatch`), which is what
keeps Retry an exit.

To count the class:

```sql
SELECT metadata->>'outcome', metadata->>'code', count(*)
FROM run_audit_events
WHERE mutation_type IN ('task:reconcile-inert-merge-node', 'task:reconcile-inert-merge-node-no-action')
GROUP BY 1, 2
ORDER BY 3 DESC;
```

### The claim nobody was renewing (RUFU-1222)

`workflow_work_items` recorded WHO held a claim and UNTIL WHEN, and nothing read the second half. Measured
2026-11-25 18:58Z: of 150 `state='running'` rows, **119 carried a `lease_expires_at` that had already
passed** (worst 70 days), while the 4 claims held by live executor sessions carried **no expiry at all**.
Every recovery lane asks a liveness question and refuses on any positive leg — the auto-merge sweep
(`Auto-merge sweep holding RUFU-981: live-session (graph owns the merge decision)`), the review dispatch
reap (`withheld reason=live-in-process-session`), FN-8492's orphaned-pending pass — so 119 false claims
smothered the 4 real ones and the fleet recorded `moves/30m=0` that no ledger query could explain.

`reconcile-expired-work-item-claims` (`packages/engine/src/self-healing/expired-claim-reconciliation.ts`,
registered in startup recovery AND maintenance batch 1) owns the answer. The lease selects WHO gets
verified; the verdict comes from reality — `inspectLaneLegLocal` for the leg (RUFU-425), `createUnmergedCommit-
Probe` for delivery, and the recorded `workflowStepResults` row for a verdict. Verification never reads the
table it is deciding, which is what would make this loop circular. Exactly four dispositions exist (RUFU-691
added the fourth; the first three are RUFU-1222's):

- **proven nothing left behind** → the claim is retired by compare-and-set on the exact lease that was
  verified, landing `failed` with the deciding proof in `last_error`;
- **undelivered work proven to exist** → retired the same way, and `failed` is precisely the state the
  owning lane's releaser consumes (`execution-rearm` RUFU-308, `merge-rearm` RUFU-834, the review re-seed
  seams each refuse a `running` row), so retiring IS the hand-off and no lane state is invented;
- **not provable** → a named park (`externalBlock.code = WORK_ITEM_CLAIM_PROOF_UNAVAILABLE`) plus one
  Mailbox notice per card per window. Silence was the defect;
- **the card is gone** (`card-absent`, RUFU-691) → retired by the same compare-and-set with zero git, before
  any leg probe or delivery tier runs, because the card whose work would be measured no longer exists. This
  branch exists because of what its absence did to the queue, not because a tombstone is interesting: the
  candidate list is ordered by the claim's own `created_at` and cut at `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS`
  (10), and the old cheap gate answered a deleted card with `candidate-gate` and wrote nothing — so the same
  rows were re-selected ahead of everything younger on every pass, forever. Measured read-only on production
  2026-12-02T21:2xZ: 41 lease-lapsed `task` claims, and the **12 oldest were all claims of soft-deleted cards**
  (oldest created 2026-09-16). They ate the whole budget every pass; the other 29 cards were `deferred`
  permanently, among them RUFU-1015 at rank 27, whose dead `browser-verification` claim made `merge-rearm`
  refuse it with `stale-claim` 73 times in six hours while that lane named THIS sweep as the owner. A budget
  whose head never drains is not a bound, it is a queue-jumper. An operator pause is deliberately NOT part of
  this branch: a paused card's claim has a named exit (the operator's Retry), and a claim is never
  dispositioned behind a human hold. No History line is written here — a soft-deleted row refuses the write
  and a vanished card has no reader — so this audit row is the entire trace, and `proof: card-absent` names
  why no History exists.

### The planner-log freshness leg (RUFU-1325)

Before the sweep decides anything about a **planning-lane** claim — a `running` `kind:"task"` row whose
`lease_owner` starts with `triage:` or with the planning-continuation-dispatch prefix — it consults the
planner's own agent-log freshness through the SAME production reader the abandoned-planning sweep consumes
(`createAgentLogLaneActivityReader(store, "triage")`, wired via `SelfHealingOptions.getPlanningSessionLast-
ActivityAt`), and the SAME shared 40-minute silence floor (`PLANNER_LOG_SILENCE_FLOOR_MS`, one literal with
`SelfHealingManager.ABANDONED_PLANNING_SESSION_SILENCE_MS`). The measured failure (RUFU-1154, 2026-12-03): a
live planner with a 14-second-old agent-log row sat on a claim whose last renewal write was 2h07m earlier,
because the renewal failure was a host condition inside the engine process; the sweep's verdict for that row
shape (`lane-leg-clean`) cannot distinguish "still working" from "never started", and the in-process liveness
triple is provably blind to a worktree-less planner (FN-299). Three answers, all evidence-based — `state=running`
is never liveness:

- **fresh** (newest triage-lane row inside the floor) → the sweep withholds: outcome `live-planner-log`,
  zero git probes, zero writes of any kind — no retire, no park, no History, no audit row. It is an internal
  pass outcome like `live-session`, so the `task:work-item-claim-reconciled` row vocabulary is UNCHANGED;
- **silent** (past the floor) → the existing evidence/verdict flow runs unchanged: a dead holder is still
  reclaimed (the RUFU-1222 population never regresses; the leg grants no immunity);
- **unprovable** (`undefined`: reader unwired, absent method, throwing read, empty log, unparseable newest
  row) → withhold via the existing `candidate-gate` outcome. Unprovable is never a closed claim (RUFU-476).

The leg sits after the cheap guards (tombstone, pause, in-process liveness, durable re-read, standing fence)
and before `gatherClaimEvidence`, so a withheld candidate consumes no proof budget beyond being counted
`processed` (RUFU-1298/RUFU-1344 accounting). No new run-audit event type exists: the withheld outcome writes
nothing. The same freshness leg guards the seed seam (`seedPreReleasePlanReviewContinuation`) as an optional
injected dep — fresh or unprovable refuses with the existing `active-continuation` bail, silent proceeds.

### What a budget refusal does NOT write (RUFU-1344)

The pass has two ways to stop early and they are deliberately not the same fact. Running out of the per-candidate
bound (`EXPIRED_CLAIM_CANDIDATE_BOUND_MS`) abandons that candidate's proof and writes nothing at all: no audit
row, no History line, no fence, no `sourceMetadata`. The pass reports it in its log line as `N abandoned past the
<candMs>ms per-candidate bound` and, when it stopped on its scan bound, names up to
`EXPIRED_CLAIM_EXAMINED_IDS_REPORT_CAP` claim ids it actually entered — which is what distinguishes "slow" from
"never reached" for an operator reading the daemon log. So `candidate-unpaid` is a member of the pass's internal
`outcomes` list and is NOT a member of this event's `outcome` metadata vocabulary, and a query for
`task:work-item-claim-reconciled` rows will never show it. That asymmetry is the point: our budget is a property
of the pass, not a disposition of the claim, and inventing a per-claim row for it would make a slow probe look
like a verdict about the card.

One row per resolution: `task:work-item-claim-reconciled`. Metadata is ids/counts/fixed enums only —
`{ taskId, workItemId, nodeId, leaseOutcome, leaseStalenessMs, proof, outcome, source }`. `proof` comes from
the closed set `delivery-contained | gate-verdict-recorded | lane-leg-clean | unmerged-branch-work |
proof-unavailable | card-absent`; `outcome` from `retired-clean | retired-requeued | parked | already-parked |
live-session | lease-renewed | already-settled | candidate-gate | measurement-failed | retired-tombstone`
(RUFU-691: `retired-tombstone` counts toward the pass's `resolved` total); `leaseOutcome` is the
classifier's `live | lapsed | unattributed` (or `unattributed` for a claim that never carried an expiry,
whose `leaseStalenessMs` is then `null` — never a zero). The refusal sentence lives on the card's History
line and the Mailbox notice; no leg path, branch name, or git output enters the row. Like RUFU-834's four
rows it is deliberately outside the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table, and it goes through the FN-9175 bounded seam.

Forbidden by construction, and where each lives: no pid appears anywhere in the module (pid reuse would be
a false death); `unknown` is never `absent` — `borrowed-toplevel`, `unmeasurable`, a `null` probe, and an
unreadable verdict all park; a git fact is never even TAKEN at a leg that is not the card's own checkout;
and a named branch whose probe could not run is never read as zero commits, so delivered work is never
re-dispatched and undelivered work is never closed.

**When the sweep is allowed to run, and what one pass may cost (RUFU-1256).** The step is registered twice —
ungated in startup recovery, gated in maintenance batch 1 — and its gate is now its OWN cadence,
`WORK_ITEM_CLAIM_RECONCILE_INTERVAL_MS` (5 minutes), not the hourly `gitWorktreeChurnDue` flag it inherited
at ship time. That flag was never this sweep's clock: on the deployed host the 2026-11-29 09:00–18:00 window
logged **23 firings of this step that threw before examining a candidate and exactly one pass that survived a
whole maintenance cycle** (`candidates=45 retired=16 parked=0`), while 37 `plan` claims sat `running` on a
lease that had expired over 90 minutes earlier and starved planning admission. `Maintenance cycle skipped`
counted zero that day, so the starvation was the shared gate and the step's own failures, not a wedged cycle.
The surviving pass is also why the cadence cannot ship alone: that step trips the batch-1 watchdog on its own
— 60 `has not completed` lines named it since 2026-11-28, the longest at **600 078 ms** of one step's wall
clock. A tighter trigger over an unbounded per-candidate cost is how RUFU-076's git storm is rebuilt, so two
bounds travel with the cadence:

- **One page per pass.** At most `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS` (10) candidates reach proof; the rest
  are reported as `deferred` on the step's log line. The worst-case sustained cost is 10 × (60/5) = 120 proof
  passes an hour — below the 200-candidate page the hourly flag already allowed in a single pass — and the
  measured 37-row backlog drains in 4 passes (~20 minutes), the same order as the 20 minutes at which a lease
  makes a claim a candidate at all.
- **A standing fence costs nothing.** A card already carrying `WORK_ITEM_CLAIM_PROOF_UNAVAILABLE` is answered
  *before* `gatherClaimEvidence`: zero leg probes, zero git, zero writes to the work-item row, and its
  `already-parked` row re-asserted once per `WEDGE_RENOTIFY_COOLDOWN_MS` window instead of once per pass.
  Measured on the deployed host before the change, that row ran 334 rows in 4 days (~84 a day, 10–14 per
  pass) for ~12 standing fences — all of it re-deriving a verdict nobody had acted on. At the new cadence an
  unwindowed row would be 12 × 12 = 144 rows an hour (the RUFU-393 shape); windowed, each fence re-asserts at
  most four times a day.

Neither bound decides anything: they choose how much of the backlog one pass looks at, never what a claim is
worth, and no metadata key, outcome value, or occupancy read was added — `deferred` is log truth on the
batch-1 step line. So the cadence delivers the **retirable** bucket and nothing else: `proof` of
`delivery-contained | gate-verdict-recorded | lane-leg-clean` with `outcome` `retired-clean | retired-requeued`
is what stops a card holding admission. The **fenced** bucket (`outcome` `parked | already-parked`) stays
operator-only: the work-item row deliberately remains `running` on its expired lease until a human acts, and
**operator Retry on the parked card is the only door** — it clears `externalBlock`, after which proof resumes
on the next pass and the claim can be retired normally. A cadence that could lift a fence would be this same
sweep re-deciding a park a human has not yet answered, and `already-parked` is never a retirement. Judging
this sweep on the aggregate lease-expired row count is therefore wrong by construction: query it split by
whether the owning card carries the fence, and expect a nonzero fenced residual as the correct steady state.

```sql
-- Was the fleet's stall the false-claim kind, and what decided each claim?
SELECT metadata->>'proof', metadata->>'outcome', count(*), max(created_at)
FROM run_audit_events
WHERE mutation_type = 'task:work-item-claim-reconciled'
GROUP BY 1, 2 ORDER BY 3 DESC;
```

`task_reviewer_runs` carried the same disease with no attribution at all — no owner, no lease, no claiming
run id — which is why 15 `running` attempts older than six hours could not be answered. Migration 0100 adds
`claim_run_id`, `lease_owner`, and `lease_expires_at` (TEXT, like this table's other time columns);
`openReviewerRun` arms them, and completion or supersession DROPS the window while keeping the attribution.
`reconcile-stranded-reviewer-runs` gained the durable leg: a row whose lease is still ahead of the clock is
reported `lease-defended` and left alone, because the in-process triple cannot see a review owned by
another engine instance. Its existing row grew `leaseOwner`, `claimRunId`, `leaseStalenessMs`, and
`leaseUnattributed` (ids, one age, one boolean) and the `outcome` vocabulary gained `lease-defended`. Rows
written before the migration read as unattributed and are classified by the same proof of death as before —
the DDL invalidates nothing.

**The same row, read at the other moment (clause 6, 2026-11-28).** The pair above records what a dead claim
WAS decided to be; it is written by a sweep, and a sweep runs on a cadence. The measurement that motivated
the addendum is from the rows around it, re-read 2026-11-28T07:23Z against the live board: **135 `running`
claims whose lease had already lapsed and 28 more with no expiry whose row clock was older than the
90-minute floor, against 2 live claims and 6 fresh claims with no expiry written** — 121 of those dead
claims sitting on cards still in `todo`. The declination side is `task:reconcile-unclaimed-graph-work-no-action`
(541 rows of `withheld / owned-elsewhere / owner=hold-release-sweep` in two days) and
`task:hold-release-starved` (`unevaluatedCount` 372 today, 999 yesterday), with
`scheduler:pass-stalled` reporting `inFlightMs` 606000 against the 600000 guard. The armed partition of a
release pass is ordered before any of that is decided, so a dead claim cost an admission slot long before
any sweep could name it dead.

Clause 6 adds **no event and no metadata key**: it arms the claim read with the same lease decision, so the
rows above keep meaning the same thing, and the `task:hold-release-starved` / `task:planning-window-outcome`
rows are what a falling `unevaluatedCount` would show up in. Two honesty bounds on this paragraph, both
measured rather than assumed. `dispatchedCount` is 0 on every day of the retained window, and today's
`task:planning-window-outcome` rows are `pausedSkipCount`-dominant (89 of 90 passes) with
`claimRefusedCount` = 0 (it was 543 on 2026-11-23) — so this change is NOT credited with throughput relief
on this board, and the sentence "the fleet dispatched nothing because of dead claims" is unsupported by the
rows. And `task:work-item-claim-reconciled` has **zero** rows here: the reconciliation half of this card has
never been deployed, so the sweep-side numbers above stay the pre-change picture until a merge.

### A card closed on a human's word, not on gate evidence (RUFU-1144)

`task:closed-outside-workflow` records one accepted outside-workflow closure: a card whose work was
delivered outside the Fusion workflow, landed in the `complete` column its OWN workflow declares, with no
reviewer verdict, no merge record, and no gate row fabricated anywhere. `task:closed-outside-workflow-refused`
records the pass that declined to write that record. Both are emitted through `emitBoundedRunAudit`, and
both are deliberately OUTSIDE the curated delivery-pipeline catalogue: a closure is the assertion that the
delivery pipeline did NOT run, so filing it there would let a closure read as a delivery record.

Metadata is ids/counts/fixed enums only: `actorKind` (`operator` | `agent`), `kind`
(`delivered-outside-workflow`), `refusalCode` (the closed refusal vocabulary) on a refusal,
`fromColumn`, `toColumn`, `legVerdictCounts` (a count per leg-verdict enum), and — on the
delivery-gate refusal and on an accepted closure — `proofTier` (`own-commit-contained` |
`attributed-trunk-commit` | `content-probe` | `none`) and `proofSharedTip` (boolean). Since RUFU-1269
the row also names the authorization provenance it accepted: `authorizationVia`
(`comment` | `approval-request` | `operator-chat-message`) and `authorizationOrigin` — the closed
comment-origin enum (`operator-terminal` | `board-http` | `agent-shell` | `agent-session` |
`external-sync` | `unknown`) on the comment arm, `approval-request` or `operator-chat-message` on the
other two arms, and the offending origin on an `authorization-origin-unauthenticated` refusal.
Residual risk, stated not papered over: `board-http` proves a holder of the board's shared bearer
token, not a human (there is no dashboard login, RUFU-1108) — which is exactly why the origin is
recorded visibly on the record, the row, and the card's History line instead of the claim being
trusted. The CLI stamp fails closed as well (code-review remediation on RUFU-1269): `operator-terminal`
requires a positive interactive-terminal proof (a real TTY on both standard streams, no agent marker),
and a shell that stripped the session-marker env vars without a terminal stamps `unknown`, which the
gate refuses — stripped markers alone are caller-controlled and prove nothing. There is no `ClosureAuditMetadata` or `refusedRunAuditMetadata` type and no `outcome`/`closureKind`/
`dischargedGateCount`/`checkoutProof` key: those names were documented here before they ever shipped
and the code never wrote them. Nothing else is representable by construction — the metadata block is
closed and prose-free.

Since RUFU-1279 the closure additionally requires a three-tier DELIVERY PROOF, and the row says which
tier proved it. The leg gate alone ("nothing undelivered is here") is not a delivery proof: the engine
cuts `fusion/<id>` from the trunk at acquisition, so a branch that never received a commit has its tip
equal to a trunk commit — containment is true by construction — while this project lands by squash, so
a card that DID deliver has own commits that are NOT ancestors of the trunk. The tiers, in order:

1. `own-commit-contained` — the card's recorded branch carries its own commit(s) above the RECORDED
   creation base, is contained in the resolved trunk, its reflog answers with at least one `commit`
   selector, and its tip is not the tip of another card's branch.
2. `attributed-trunk-commit` — a commit in the bounded 500-commit trunk window is structurally
   attributed to the card id (a configured attribution trailer on its own body line, or a task-id
   subject prefix with an ID boundary), and is not simultaneously the tip of another card's branch —
   one commit cannot discharge two cards.
3. `content-probe` — the actor NAMED the deliverable (`trunkPath` in the trunk tree, `trunkLiteral`
   found by `git grep -F`, or a `cardDocumentKey` returning content); a probe nobody named proves
   nothing.

When only branch containment or "0 commits ahead" was true, the attempt refuses with
`delivery-proof-branch-tautology` (`proofTier: "none"`) and the card stays parked: containment alone
is the tautology this disposition was built to stop certifying. `proofSharedTip: true` marks the
shape where the would-be proof commit is also another card's branch tip.

The split is the whole point. The **reason** prose — the operator's `reason`, the checkout path, the gate
findings, the refusal sentence — lives on the card's History line and the HTTP/tool response, never in
run-audit, because a card's delivery story is written for the operator who reads cards, while the audit row
exists so "how many cards closed this way, and by whom?" stays a query. A refusal row therefore names a
`refusalCode` from the existing closed refusal vocabulary, not the sentence; the sentence is deterministic from
`(code, taskId)` via `describeOutsideWorkflowClosureRefusal`, so the two surfaces cannot disagree about why
a closure was refused.

Two consumers make the row more than telemetry. `readOutsideWorkflowClosure` is the ONE place a closure
record is parsed with validation, so no consumer can trust raw JSON at the metadata key; and
`getTaskMergeBlocker` reads it to discharge exactly one arm — the `missing` pre-merge gate arm — and nothing
else. A card that carries a valid closure but a dirty checkout, a pause, a `failed` status, an incomplete
step, or a gate that answered `REVISE` still refuses to merge, and a malformed record is a refusal rather
than an absence.

### The marker whose decision was already made (RUFU-1070)

`DUPLICATE: <id>` in a card's PROMPT.md or title is a decision an operator already made, so the class that
consumed it had, until this section's change, no terminal disposition at all when the named canonical was
still live work. Triage logged a redirect and handed the card to `finalizeApprovedTask`, whose disposition
write goes through `updatePlanningStateIfStillCurrent` → `isTaskStillInPlanningStage(liveTask)` — called
with its DEFAULT planner column, the legacy `"triage"`. The "a planner column never counts as advanced"
shortcut fires only on an exact column match, so a card resting in `todo` fails it, and with no execution
stamps to consult the last arm decides: a non-empty parsed step list reads as advanced, the write is
refused, and `status: null` stays in a planner lane. Discovery re-admits a planner-lane card with a null
status every pass, so the card re-decided the same marker forever. Measured on production: RUFU-722 against
live canonical RUFU-697 emitted its redirect line every ~5 minutes for hours, each pass consuming a
planning-admission slot, until an operator deleted the card by hand (RUFU-1070 is the fix card, not the
card that looped).

Both doors that consume the marker — triage's `resolution === "prompt"` arm and self-healing's
`resolveExplicitDuplicateMarkerTasks` — now call one closure primitive
(`applyLiveCanonicalDuplicateClosure`, `packages/engine/src/duplicate-marker-clear.ts`) which emits:

- `task:duplicate-closed` — one row per closure episode. Metadata `{ taskId, canonicalId, outcome, reason,
  column }`. `outcome` is `closed` (the terminal `DUPLICATE_CLOSED:` disposition landed) or `withheld` (the
  FN-8356 `duplicate-decision-required` pause was kept instead). `reason` carries `explicit-marker-live-canonical`
  on a closure and `canonical-points-back` on the withhold (the canonical's own marker or structured lineage
  names this card back — the RUFU-566 mutual-marker pair). The withhold is the one refusal that still earns a
  disposition, because a card left undecided in a planner lane with a standing marker re-decides every poll.

Every OTHER non-admission refuses without writing anything and without an audit row: `already-closed`,
`user-paused`, `paused`, `canonical-inactive`, `canonical-self`, `not-in-planner-lane`,
`execution-stamps-postdate-arrival`, `write-refused`. Those name a card that is already held, already
explained, or already someone else's, so the row would be re-encountered by every maintenance pass and say
nothing new; `logDuplicateClosureRefusal` names the fixed code on the planning log once per
(card, code) per process instead, which is what "a refusal that announces itself per poll is the noise this
class is being removed for" costs. `canonical-self` is screened a full step earlier by both doors, so the
predicate's refusal of it is defence in depth, and `write-refused` — a fenced-write failure on a card this
predicate authorised — is the one refusal that arguably deserves its own row and does not have one yet.

The row is written for a closure or for either withhold; both are one row per episode. `refused` is the loud half of the
contract: every non-admission (card already closed, not in its own workflow's planner lanes, paused, the
canonical is this card itself, the canonical is inactive, the canonical points back, execution stamps that
postdate the card's arrival, the fenced write said no) leaves the card byte-identical and says which code
refused it, because a silent refusal here is the shape this card exists to remove.

`closed` is bounded by the accepted write rather than a timer: the next pass re-reads the row, finds the
closure already standing, is refused `already-closed`, and emits nothing — so one closure produces exactly
one row and one History line at any poll cadence, with no memoisation key to expire. Emission goes through
the FN-9175 bounded seam (`emitBoundedRunAudit`), so an absent, throwing, or hanging sink cannot alter or
delay the closure it reports.

Like RUFU-684's `task:workflow-step-timeout`, RUFU-462's `runtime:heap-ceiling` and RUFU-279's `memory:*`
trio, this event is deliberately outside the curated delivery-pipeline catalogue that
`run-audit-catalogue.test.ts` locks table-for-table: a duplicate closure is not a step every card passes
through, and a catalogue row would imply it is. Nothing else about the class is new to run-audit — the
canonical id also rides the card's History line, and `sourceMetadata.duplicateOfTaskIds` remains the durable
structured pointer. No path, marker text, spec text, verdict, or error sentence from either card enters the
row.

```sql
-- Closures and refusals, so "why did this card get closed as a duplicate" and "why was it not closed"
-- answer from one query.
SELECT metadata->>'outcome', metadata->>'reason', count(*)
FROM run_audit_events
WHERE mutation_type = 'task:duplicate-closed'
GROUP BY 1, 2
ORDER BY 3 DESC;
```

### The post-merge gate that never reported, and nobody said so (RUFU-465)

`task:post-merge-gate-unreported` records one landed review card whose required post-merge verification gate
has no report that counts, and for which no pass is already queued. It is written by the report-only sweep
`reconcile-unreported-post-merge-gate` (`packages/engine/src/self-healing/unreported-post-merge-gate.ts` plus
its method on `SelfHealingManager`), registered in startup recovery and in maintenance batch 1.

The class had no witness of any kind. Every owner that could act on it declines for a defensible reason of its
own: the re-check authority answers *not yet* while the card's own re-check is not due; the terminal-review arm
returns without dispatching when a required gate has already refused; and the re-seed's four surfaces —
auto-merge, self-healing, manual reconcile, and the CLI/dashboard route behind it — all stop at a card whose
`status` is already `failed`, which is precisely the disposition the auto-replan arm writes. Each refusal is
correct in isolation and, folded together, they leave a card that is neither repaired nor counted. A wedge
nobody reports is indistinguishable from a healthy board, so this row exists to make the population countable
rather than to fix it.

Three properties are load-bearing and all are pinned by tests:

- **The sweep reports and nothing else.** It writes no column, no status, no pause, no stall field, and sends
  no notification — it makes no task-row write at all. Because it runs at every engine start and on every
  maintenance tick, a single field write would make it an unowned second authority over review-lane lifecycle.
  `recoveryDue` is *reported* rather than used as an admission filter so one query answers "how many of these
  are due and still unclaimed" without the sweep ever acting on the answer.
- **Admission requires a LANDING and otherwise ignores `status`.** Post-merge evidence is owed only after a
  delivery, so the sweep admits a card whose `mergeDetails.mergeConfirmed` is `true` and no other: the sibling
  post-merge consumers all establish the landing first, and these gate states are only ever read as a MERGE
  blocker. Landedness is also the cost bound — the per-card delivery-surface probe forks `git show-ref` and
  `git merge-base`, so admitting ordinary in-review cards would cost every one of them a probe each tick.
  Beyond that fence the pass takes no disposition position at all: a `failed` card is the population this
  exists to see, and excluding one status is how an ownerless class survives the fix that was supposed to end
  it. Suppressions are the opposite shape — a deliberate allow-list: a terminal-until-human park (an operator's
  own explanation, read through `isTaskParkedAgainstRediscovery` rather than the `status` mirror RUFU-648
  records as untrustworthy), a satisfied gate, an operator-waived skip (a human answered the gate question),
  and a runnable, unclaimed successor for that exact gate (a pass is already queued, so reporting it would
  count sweeps instead of wedges). An **unreadable ledger suppresses nothing**: silencing the only record of a
  wedge whenever the read itself failed would report a healthy board at exactly the moment the board became
  unreadable.
- **Only the two no-answer states are findings.** The sweep reads core's decision about the card rather than
  reading result rows itself, so its vocabulary is exactly `missing` (no row, or RUFU-375's honest not-run
  carrier — the same absence downstream) and `pending` (dispatched, never answered). A `failed`/`REVISE`, an
  unwaived `skipped`, or a non-approval verdict is a report that EXISTS, and each has an owner: the re-seed
  lane, the convergence ladder, FN-8492's orphaned-pending rewrite, FN-7720's waiver. Naming them here would
  make a witness a second, unowned claimant over a card another lane is already working, and would inflate the
  count with cards that are refused rather than unheard.

The cadence bound is measured off the **finding's own age**, not a wall-clock bucket: the dedupe key divides
the elapsed wait by the window, so a wedge produces one row per additional window of waiting and a card that
has sat for a month does not announce once per calendar bucket forever. The age is the card's own durable claim
on the report — its landing stamp, falling back to `updatedAt` and `createdAt` — because a never-run gate has
no row clock, and an age of `0` would pin the bucket at `:0` and silently reduce "one row per window" to "one
row per engine lifetime". The register is process-local by design (the durable record is the audit row itself)
and it is **pruned, not only added to**: a key survives while a pass keeps re-observing that finding on a card
it examined, and is dropped the moment the card's debt is gone, so a card that resolved and later regressed is
nameable again instead of permanently mute after its first record. Metadata is ids, counts, and fixed enums
only, and because the row is written from a card that legitimately carries reviewer prose in its gate rows, the
allow-list is asserted key-by-key rather than requested:
`{ taskId; column; workflowStepId; state: missing | pending; taskStatus; ageMs; recoveryDue: due | not-due |
unknown; unreportedGateCount }`. Verdict notes, prompt text, error sentences, and paths are unrepresentable.
The unreported-gate count is measured over core's own per-gate requirement statuses — the same authority the
merge door consults — so the sweep can never hold a second opinion about what the workflow owes; counting result
rows instead would credit a healthy card for a gate that never wrote a row.

Like the RUFU-898 sweep-failure family and RUFU-462's boot heap ceiling, this event is deliberately **outside**
the curated delivery-pipeline catalogue: a report-only maintenance sweep is not a delivery-pipeline step, and a
catalogue row would imply it is.

```sql
-- How many cards are waiting on an unreported post-merge gate, and does an acting recovery agree?
SELECT metadata->>'recoveryDue', metadata->>'state', metadata->>'taskStatus', count(*)
FROM run_audit_events
WHERE mutation_type = 'task:post-merge-gate-unreported'
GROUP BY 1, 2, 3
ORDER BY 4 DESC;
```

### The post-merge exemption that released a card, and said so (RUFU-1391)

`task:post-merge-gate-exempted` records one audited release of a required post-merge gate by core's
requirement ladder, emitted by the exemption block in `packages/engine/src/merge/auto-merge-finalization.ts`
through the FN-9175 bounded seam.

RUFU-654 measured the gap this row closes: a landed card (`mergeConfirmed: true`, the landing commit an
ancestor of the integration tip, branch and worktree already cleaned) merged with a zero-row post-merge
gate, its finalize passes never re-seeded it, and the exemption that released it left no run-audit record
anywhere — the only live symptom was a completion-claim refusal repeating on the finalize lane's own cadence
past the merge-retry ceiling. "Why did this card merge without a post-merge report?" was unanswerable after
the fact, and the one durable trace of the answer (a card History sentence) sits under a log that later
rolls up. Core's ladder already answers the question — `getPostMergeEvidenceGateStatuses()` names the gate as
`not-applicable` with a closed `notApplicableReason` — and the decision already consumes it; what was missing
was the record of the release.

Two outcomes, one event:

- **`outcome: "exempted"`** — the ladder's own answer, recorded verbatim: `{ taskId; column; workflowStepId;
  notApplicableReason: producer-unreachable | no-evidence-reporter | workspace | delivery-shape; surface:
  ref-absent | ref-merged | ref-divergent | unknown | unreadable; mergeConfirmed; outcome }`. The git surface
  and landing confirmation are the producer-surface observation the blocker already consumed, so the row and
  the card's History sentence (kept byte-identical for the census-named `producer-unreachable` state) quote
  one measurement. A release the ladder exempted for a reason other than `producer-unreachable` records the
  row alone: the History sentence stays pinned to the state its prose actually describes.
- **`outcome: "withheld"`** — the paired twin for a pass whose observation is conclusive (the delivery surface
  says the producer can never answer for this card) but whose gate set is unidentifiable: the card's own
  workflow IR could not be resolved, because a failed or malformed selection read degrades to the default
coding graph instead of throwing, and an exemption read against that degraded graph would name a gate set the
card's own workflow may never have declared. Metadata: `{ taskId; column; outcome: "withheld"; reason:
  "ir-unresolvable"; surface; mergeConfirmed }` — no gate it could not identify. A withheld pass writes no
  History sentence, grants nothing, denies nothing, and keeps today's behavior byte-identical. A card that
  legitimately rides the default graph because it has no workflow selection at all is resolved against that
  graph like any other card and is never withheld.

Cadence reuses the sibling diagnostic's bound (the `task:post-merge-gate-unreported` window): one row per
(card, gate, reason, surface) episode per 6-hour window of the card's own landing age, never one row per
finalize pass at the poll rate. The bucket advances only when the card's own waiting advances, so a card
whose gate finally reports stops producing rows by stopping to be exempted, and the register is
process-local like the sibling's — a restart re-announces the current bucket once.

Emission is best-effort (FN-9175): an absent, throwing, or hanging sink can never alter or delay
finalization. Metadata is ids/enums/booleans only; the gate row's notes, verdict prose, blocker sentences,
and error text are unrepresentable by construction.

Like the RUFU-465 unreported-gate witness above, this event is deliberately **outside** the curated
delivery-pipeline catalogue: an exemption is the absence of a delivery step, not a delivery step, and a
catalogue row would imply it is.

```sql
-- Which exemptions released which gates, and is any release withheld?
SELECT metadata->>'outcome', metadata->>'notApplicableReason', metadata->>'surface', count(*)
FROM run_audit_events
WHERE mutation_type = 'task:post-merge-gate-exempted'
GROUP BY 1, 2, 3
ORDER BY 4 DESC;
```

### The built-in role that was provisioned, healed, or refused (RUFU-701)

Built-in workflow-role provisioning was, until this section existed, a **write path with no evidence at all**.
`AgentStore.provisionBuiltinWorkflowRoleAgents` decided who owns each role from two `metadata` jsonb keys, and
its own loser-demoting step deleted those two keys. Once a project lost them wholesale the next `init()`
counted zero owners and created a fresh agent per role under display names the project already held — and the
init after that repeated it. Measured on one project: **80 rows across the five built-in names, roughly 75 of
them carrying neither key, created in 14 batches of exactly five between 2026-10-03T15:26Z and
2026-10-06T13:12Z.** A run-audit query over that window for agent creation returned nothing, and no log line
mentioned it, so the board read healthy for eight weeks. The absence was the finding; this section is the
record that replaced the absence.

Two events carry the provisioning decision, both emitted by `AgentStore` under the synthetic agent id
`builtin-provisioning` (never `"system"`, which authenticates real mutations elsewhere, and never an agent id
that could belong to a real agent):

`agent:builtin-provisioned` — provisioning created a **new row** to own a role. This is the only event that
means "a new agent object exists", so the duplicate-set question is answered by its count alone. It is written
only after the `nothing shares this display name` branch proved `sameNameRowCount == 0`.

`agent:builtin-ownership-repair` — every ownership decision that was not a plain create: `re-adopted` (a
provably-demoted built-in regained its role claim with no new row), `refused-operator-owned` (something else
wears that exact display name, so the role was left unowned rather than duplicated), `demoted-duplicate` (this
row lost a role it previously owned), and `provisioning-refused` (provisioning declined and said why). The
event covers several decisions on purpose: **the absence of `agent:builtin-provisioned` for a role that still
has exactly one owner is the proof that the heal happened without creating an agent**, and that proof is only
readable if the heal itself is recorded.

Both rows carry ids, counts, and fixed enums only — `path` (`workflow-role` | `memory-keeper`), `role`,
`outcome`, `ownershipSource`, `agentId`, `ownerAgentId`, and the three same-name measurements
`sameNameRowCount` / `sameNameNonEphemeralCount` / `sameNameWithoutOwnershipCount`. No display names, no
`metadata` payloads, no error prose. The counts are written for refusals too — that is the point — while the
pre-existing collision helpers used `findAgentByName`, which **excludes ephemeral task workers**, so an
ephemeral row wearing the name was invisible to the guard and unreportable. The three counts are the first
durable evidence of that shape, and the non-obvious field is
`sameNameWithoutOwnershipCount`: it is what distinguishes "the ownership was lost" from "this name was never
the engine's to begin with".

**Two placement facts, both of which break something if moved.** The rows are emitted **after** the
`transactionImmediate` that holds `pg_advisory_xact_lock(...)` has settled, never inside it. Provisioning runs
on the lock-holding connection (FN-8764); `recordRunAuditEvent(layer, …)` opens its **own**
`transactionImmediate` on a second pooled connection, so emitting inside the lock reproduces the exact pool
exhaustion that fix removed (the ceiling was then `DEFAULT_POOL_MAX = 3`, raised to 10 by RUFU-483 - see
[The sink drain](#the-sink-drain-how-a-best-effort-row-is-queued-counted-and-spilled-rufu-453) for how to read the
live value: the lock holder can never finish and every DB-backed route
queues forever behind it). The alternative inside-the-transaction writer,
`recordRunAuditEventWithinTransaction(tx, …)`, is the other wrong answer — a refused audit insert would roll
back the provisioning writes, making telemetry a lifecycle dependency in the opposite direction. Outcomes are
therefore **collected** in the transaction and emitted after it, which accepts a real trade-off: the row is not
atomic with the create, and a process dying in between loses it. That is the cheaper failure, because the
defect being removed is that the event was unanswerable at all, not that it was occasionally missing. Emission
uses the FN-9177 bounded core seam, so an absent, throwing, rejecting, or hanging sink cannot change a
provisioning outcome — measured before that discipline existed, reading `backendProjectId` from the emit path
turned an unbound test store into a thrown error out of provisioning, which is precisely the class the seam
forbids.

Like the RUFU-898 sweep-failure family, RUFU-462's boot heap ceiling, and RUFU-279's `memory:*` trio, both
events are deliberately **outside** the curated delivery-pipeline catalogue: provisioning is store startup, not
a delivery-pipeline step a human clicks through, and a catalogue row would imply it is. `run-audit-catalogue.test.ts`
locks that catalogue table-for-table against this document, so **a table row added here for either event breaks
the engine gate** — this is prose on purpose, and
`packages/core/src/agents/__tests__/builtin-role-audit-catalogue-exclusion.test.ts` pins the exclusion, the
exported literals, and the prose-only documentation together.

```sql
-- Was this project's built-in set created, healed, or refused — and how many times?
SELECT mutation_type, metadata->>'path', metadata->>'role', metadata->>'outcome',
       metadata->>'ownershipSource', metadata->>'sameNameRowCount', count(*)
FROM run_audit_events
WHERE mutation_type IN ('agent:builtin-provisioned', 'agent:builtin-ownership-repair')
GROUP BY 1, 2, 3, 4, 5, 6
ORDER BY 7 DESC;

-- The bug class as one number: roles that gained a NEW row more than once.
SELECT metadata->>'role', count(*) AS created
FROM run_audit_events
WHERE mutation_type = 'agent:builtin-provisioned'
GROUP BY 1 HAVING count(*) > 1;
```

### The completion claim that cited evidence this repository cannot find (RUFU-484)

A completion summary is an **unverified document**. Until this section existed, a card that said "commit
976a2034d and commit 59c633591 landed on main; see `packages/engine/src/prompts/heartbeat.ts`" was believed on
its own prose: the SHAs were never resolved with git, the cited path was never checked against the integration
ref, and the card advanced. RUFU-355 is the reproduced shape, and the fabricated citations in the sentence
above are its own words, replayed as a fixture here rather than paraphrased. Nothing was lying about intent -
the failure is that **no lane ever asked git**, so a hallucinated SHA, a copy-pasted neighbour's commit, and a
genuine landing produced identical board states.

One event records the asking: **`task:completion-claim-evidence-refused`**, written only by
`packages/engine/src/merge/completion-claim-evidence-guard.ts` under the synthetic agent id
`completion-claim-evidence-guard` (never `"system"`, which authenticates real mutations elsewhere) with the
synthetic run id `completion-claim-evidence:<taskId>`. No real agent runs here, so no real agent is blamed.

**Two doors ask two different questions, and the difference is the whole design.** Door A sits in `fn_task_done`
(`executor/create-task-done-tool.ts`, after `getTaskCompletionBlocker`, before the verdict providers) and asks
only **do the cited commit objects exist?** Door B sits in `merge/auto-merge-finalization.ts` - the single
finalize primitive all seven merge lanes converge on, after the zero-commit and default-branch landing doors
and before `getPostMergeFinalizeBlocker` - and asks **is this delivery corroborated?**, because that is the
moment delivery is believed.

Door A must not ask door B's question. Under this repository's `directMergeCommitStrategy="always-squash"`
default, the commits a card cites while it is still on `fusion/<id>` are **never ancestors of the integration
ref** - the landing is a squash, so the pre-squash objects are unreachable by construction, exactly the fact
KTD-3 in `merge/workspace-land-predicate.ts` exists to stop a land-proof from mis-reading. An ancestry demand at
intake would therefore refuse every honest completion in the project, and the harness proves the opposite
arm: a real commit that exists on no integration ref passes door A.

Door B walks a three-rung ladder and stops at the first corroboration, so an honest squash-landed card is never
refused for the shape of its own landing:

1. **Existence** - `cat-file -e <sha>^{commit}`. A SHA naming no commit object is refused by name; this is the
   one code (`sha-unresolvable`) that is blocking at BOTH doors, and it is not weakened by rungs B and C.
2. **Reachability** - `merge-base --is-ancestor <sha> refs/heads/<integration ref>` or the recorded
   `mergeDetails.commitSha`. Cheap, and TRUE for a merge-commit land.
3. **Squash landing proof** - `findProvenLandedCommit` (the shared predicate, deliberately reused rather than
   re-implemented, so the door cannot disagree with the land-proof about what "landed" means), then
   `getCommitTaskOwnership` to prove the cited commit is **this card's** work through the configured
   `Fusion-Task-Id` trailer or a task-ID subject prefix. A prose mention of the id is not ownership - that is
   the 2026-05-23 misattribution class this repo already refuses elsewhere - so `owned: false` keeps the
   refusal. Cited paths are corroborated against `git cat-file -e <ref>:<path>`, then the landing's recorded
   `mergeDetails.landedFiles`, then the ignore index, because a card instructed to write a forensic artifact
   under `.fusion/tasks/**` can never have that path on `main`.

A path citation is the one rung whose input is prose, so it is the rung that refuses honest claims. A summary
names a file the way an author reads it in an editor — the trailing segments, without the package prefix — and
it is markdown, so the citation can arrive wrapped in emphasis or inline-code markers. Two widenings landed
against measured wedges, and neither weakens the fabrication door:

- **Suffix against the landing's own proof** (RUFU-1345, measured on RUFU-625 and RUFU-653): exactly one entry
  of the DEDUPLICATED union of `mergeDetails.landedFiles` and the recorded landed commit's file list, ending
  with the cited segments at a path boundary, corroborates as `path-landed-via-suffix` (non-blocking). Several
  DISTINCT entries is `path-suffix-ambiguous` and refuses, because the claim then names no single file. The two
  lists are the same paths on a real land (`git show --name-only <landedSha>` matched the recorded
  `landedFiles` byte-for-byte on RUFU-528's 28-file squash), so an un-deduplicated union counted every
  deliverable twice and turned the citation this rung exists to excuse into the blocking arm — measured
  2026-12-06 on RUFU-528, six of ten refused citations. The match is bound to the
  landing's proof and never to the repository at large — a free-path match would let a citation name another
  card's file, the RUFU-484 misattribution class in a new costume.
- **A citation no proof list of THIS landing can name, on a card whose landing IS proven** (RUFU-1345, measured
  on RUFU-707 and RUFU-625): `landedFiles` is the squash's net delta against an integration ref that may already
  carry this card's earlier work — RUFU-707 landed three files on 2026-12-07 while its own `e80a71c3d4`
  (2026-10-22) had already put the six production sites and both guard tests on `main` — so a summary that
  truthfully describes the whole delivery cites files that are delivered yet appear in NO proof list of the
  landing being finalized. When rung 4 finds nothing, the door asks the integration ref's own tracked tree:
  exactly one tracked file ending with the cited segments corroborates as
  `path-corroborated-on-integration-ref`, and one doing so after the language's own import-extension resolution
  (a `.js`/`.jsx`/`.mjs`/`.cjs` specifier naming a tracked `.ts`/`.tsx`/`.mts`/`.cts` source — the shape
  `execution/step-session-executor.js` is written in) corroborates as
  `path-extension-variant-on-integration-ref`. Both are non-blocking and counted. The bound that keeps this out
  of the misattribution class is NOT the wording of the claim but rung C: the arm is reachable only when
  `findProvenLandedCommit` has already proven THIS card's landing on this ref, so the ref is never somebody
  else's delivery; a card whose landing is not proven keeps the full refusal. Two distinct tracked matches stay
  blocking as `path-suffix-ambiguous`, with a refusal sentence that names the ref as the ambiguous set, and a
  path the ref cannot name at all stays blocking. Every arm has its own count on the row
  (`pathLandedViaSuffixCount`, `pathSuffixAmbiguousCount`, `pathLandedViaRefSuffixCount`,
  `pathUnmatchedOnNoOpLandingCount`, `pathCorroboratedOnIntegrationRefCount`,
  `pathExtensionVariantOnIntegrationRefCount`), because the honest success metric for a widened rung is the
  blocking count FALLING while the arms stay countable — never the rung going silent.
- **A landing git proved to be a no-op** (RUFU-780, measured at `merge_retries` 3, re-refused twice after the
  rung above was already deployed): `mergeDetails.noOpMerge` with `mergeConfirmed` is git's own statement that
  the branch added nothing to the integration ref, and such a landing records NEITHER `commitSha` NOR
  `landedFiles` — so there is no per-card proof to match against and every citation refuses forever, on a
  summary that is persisted at completion and re-read byte-for-byte on every re-probe. The citation is therefore
  corroborated against the integration ref's tracked tree (`ls-tree -r --name-only`, asked lazily, once per
  finalize): a unique segment-boundary match is `path-landed-via-ref-suffix`, and what the tree cannot name is
  `path-unmatched-on-noop-landing`. Both are non-blocking and countable, because the delivery verdict for a
  no-op landing comes from containment, which the merge lane already proved, and an unmatched path there is a
  defect in the summary's wording rather than evidence of an undelivered card.

A landing git did NOT prove to be a no-op keeps the full refusal (`path-not-on-integration-ref`), the RUFU-355
shape — a summary citing commits and a path with no merge record behind it — is not a proven no-op, and a
fabricated SHA keeps blocking force under every landing shape. Citation hygiene is part of the same honesty:
markdown emphasis and inline-code markers are stripped from token edges (RUFU-780 reached git as
``**`packages/cli/src/commands/task-text-intake.ts``), and a token carrying a quote or a comma is not treated as
a path at all — an argv literal like `["task","comment","--body","./notes.md"]` is a code sample, and no tracked
path in this repository contains either character.

FNXC:CompletionClaimEvidence 2026-12-07-09:25 (RUFU-654, measured in production): **a command's argument list
is not a delivery claim.** A runner keyword in a line (`pnpm`, `npm`, `vitest`, `tsc`, …) ends what that line
may cite, because the text after it is how to *do* something, not what this card *delivered*. RUFU-654 landed
one test file, had `mergeConfirmed: true`, and sat `in-review / failed / merge_retries=3` for over three hours
re-refused at 04:51Z, 04:52Z and 07:55Z over this sentence in its closing summary:

> ci inventar regenerovat (`FUSION_UPDATE_MERGE_INVENTORY=1 pnpm --filter @fusion/engine exec vitest run
> src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts`)

The harvested citation was that command's package-relative argument, so every rung of the path arm — literal
ref check, `landedFiles`, the ignorable check, the proof-entry suffix match — correctly answered "this card did
not deliver that file", and the refusal was unimpeachable about a claim the card never made. RUFU-780 was
refused on the identical shape (`Verified with pnpm … vitest run a b c`), so the suppression replaces a tested
expectation rather than filling a gap. The cost is named: a deliverable mentioned *only* after a runner keyword
on the same line is not harvested, so a claim must name its file before naming the command that proves it, and
that pairing is asserted in `completion-claim-evidence-guard.test.ts` so an inert door is caught. Suppression is
positional and never a package-root resolution — resolving `src/…` against each workspace package would accept
a file the card never touched, which is the misattribution class the suffix match exists to refuse.

FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654, operator choice A, measured on board
`proj_9326d74a133b421a`): **a path citation counts as a delivery claim only when the card declared it in its
own `## File Scope`.** RUFU-654's persisted closing summary harvested 8 path citations; measured against the
card's declared scope, 5 were files the card merely READ while diagnosing, 1 was a docs file, 1 was in its
declared scope but untouched, and only 1 (`dcc960826f`, `Fusion-Task-Id: RUFU-654`) was actually delivered.
Every rung of the path arm correctly answered "this card did not deliver that" — the refusal was unimpeachable
about a claim the card never made, the same class the command-argument suppression above removes for one line
shape. The door therefore anchors the path arm to the card's declared scope: a cited path outside the
declaration (an exact path, a declared parent directory, or a glob match — deliberately narrower than the
merger's `matchesScope`, which would also let a same-directory sibling ride the declaration) is not a claim,
so it is neither corroborated nor refused. The three-rung ladder and `getCommitTaskOwnership` are unchanged
for the claims the card DID make, and the SHA arm is untouched: a cited commit stays claimed and corroborated
under every scope shape. The anchor **fails closed**: `scopeOverride === true`, an absent or empty scope
section, or an unreadable scope read means no anchor at all, and the door keeps harvesting and corroborating
every path exactly as before — an empty scope never becomes "nothing to check". The scope list is read through
the same store seam the squash file-scope invariant uses (`store.parseFileScopeFromPrompt`, i.e. the card's
own `PROMPT.md` through the shared classifier), never a second regex. Suppressed non-claims are counted, never
silent: the row carries `pathOutsideDeclaredScopeCount`, and zero is the value every unanchored resolution
reports.

**What a refusal is, and is not.** It is a **human wait**, the same disposition the neighbouring zero-commit
and landing-truth doors produce: `blocked` out of the finalize primitive, the tool's in-place refusal shape at
intake. It writes **no `status`, no `column`, no `mergeDetails`**, merges nothing, approves nothing, bypasses
nothing, and moves nothing backward. The sentence names each offending citation together with the rung that
failed, so a reader can tell "does not resolve in this repository" from "a real commit, but not this card's
proven landed work". Because the card's own History is the only evidence
`evaluateCompletedPromotionFailureProvenance` consults when a stranded-completed sweep decides whether to
promote - it scans log actions and never `task.error` - the class token
`completion-claim-evidence-unproven:` is written there, through `logDiagnosticOnce`.

**The two halves carry different bounds, on purpose** (the RUFU-662 split). The audit row is written on **every**
refused attempt, so a card that re-finalizes against a wedge stays countable per attempt. The card-facing half -
the History line and the Mailbox notice - is window-deduped per `(card, claim fingerprint)` over the shared
`WEDGE_RENOTIFY_COOLDOWN_MS`, because auto-merge finalization runs on a retry schedule and an undeduped sentence
per attempt is the RUFU-372 shape (~3/min/card) landing in the card's own history. The dedupe key carries the
claim fingerprint rather than the card id, so a **corrected** claim that is refused again is a new episode and
announces itself instead of being swallowed by the previous one.

**A probe that cannot answer abstains, and says so.** `execFile` rejects a git failure with `signal: null`, so
"git says no" and "git could not be asked" are separated by the exit `code` being numeric - the first version of
this guard keyed on `signal` and therefore failed OPEN on every negative answer, which is the exact hole
RUFU-425 documents at the lane legs. Timeout, spawn failure, a path that is not its own `--show-toplevel`, and
a missing integration ref each resolve to `retry`: the lane proceeds on today's rules, and the row records
`outcome: "deferred"` with one of five fixed reason codes. A workspace card is skipped at door B outright - its
root is not a repository, and the per-repo land proof is the authority there.

Metadata is **ids, counts, and closed enums only**: `taskId`, `source`
(`claim-intake` | `delivery-finalize`), `outcome` (`refused` | `deferred`), `claimFingerprint`,
`citedShaCount`, `citedPathCount`, the five per-code counts, `shaOnIntegrationRefCount`,
`squashCorroboratedCount`, `blockingFindingCount`, `refusedShas` and `refusedPaths` (each capped at 10),
`notice`, and `integrationRef`. The last is a ref NAME, and it is deliberate: which ref was consulted is the
question a diagnostic answer needs, and RUFU-396 already carries `baseBranch` for the same reason. Claim prose,
commit subjects, diff text, and git's own error sentences belong to the card's History line and never to this
table. Both doors use the FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot turn a
refusal into a pass or a pass into a refusal.

Like the RUFU-898 sweep-failure family and RUFU-701's provisioning pair, this event is **outside** the curated
delivery-pipeline catalogue: a validation door is not a pipeline step an operator clicks through, and
`run-audit-catalogue.test.ts` locks that catalogue table-for-table against this document, so a table row added
here would break the engine gate. This is prose on purpose.

```sql
-- Which completion claims were refused, and by which rung?
SELECT metadata->>'source', metadata->>'outcome', metadata->>'reason',
       (metadata->>'shaUnresolvableCount')::int       AS sha_nowhere,
       (metadata->>'shaNotOnIntegrationRefCount')::int AS sha_uncorroborated,
       (metadata->>'pathNotOnIntegrationRefCount')::int AS path_missing,
       count(*)
FROM run_audit_events
WHERE mutation_type = 'task:completion-claim-evidence-refused'
GROUP BY 1, 2, 3, 4, 5, 6, 7
ORDER BY 8 DESC;

-- The aggregate the RUFU-355 class needs: one card, many attempts, how many rungs disagreed.
SELECT task_id,
       count(*) FILTER (WHERE metadata->>'outcome' = 'refused')   AS refused_attempts,
       count(*) FILTER (WHERE metadata->>'outcome' = 'deferred')  AS abstentions,
       max((metadata->>'squashCorroboratedCount')::int)           AS best_squash_corroboration
FROM run_audit_events
WHERE mutation_type = 'task:completion-claim-evidence-refused'
GROUP BY 1
ORDER BY 2 DESC;
```

### Maintenance bound refusals (RUFU-1247)

RUFU-1298 shipped the enforcement half of the maintenance-starvation class — a per-step wall bound, a
per-batch budget, and a rotating cursor — with the visibility half (watchdog log line, `notReached=` /
`withheld=` batch fragment). Every refusal was LOG-ONLY, and the journal is not a queryable surface: an
operator cannot ask "how often did the budget withhold step N across projects this week" of `journalctl`,
and log rotation erases the evidence that a sweep the repair queue depends on never ran. This family
makes each refusal of waiting countable. Both events are authored by
`packages/engine/src/self-healing/maintenance-bound-audit.ts`:

- `maintenance:step-deadline-exceeded` — one row per step that hit its wall bound and was handed back
  (the orphan keeps running; the next pass defers it until the orphan settles). Metadata: `phase`
  (`batch-1` / `batch-2` / `startup` — the startup walk routes through the SAME seam since RUFU-1247
  Step 4), `step` (closed-vocabulary identifier from the step list), `boundMs`, `projectId`,
  `outcome: "handed-back"`. `target` is the step name; no card is attributable to a maintenance bound.
- `maintenance:batch-budget-exceeded` — one row per batch that ended on its budget cut with steps
  reported `notReached`. Metadata: `phase`, `notReached`, `totalSteps`, `budgetMs`, `withheldStepNames`
  (capped at six), `projectId`, `outcome: "budget-cut"`. The withheld steps are exactly the steps whose
  own `-no-action` rows are absent — the shape RUFU-225 proved unreadable from row absence alone, which
  is why the cut is a row and not an inference.

Step names are fixed identifiers declared by the step lists, never prose; refusal sentences, error text,
and project paths never enter a row. Emission is the FN-9175 bounded seam: an absent, throwing, hanging,
or late-settling sink cannot alter, delay, or fail the batch that overran. Dedupe is by cadence, not by
window: the deferral guard allows at most one hand-back episode per step per maintenance cycle, so a
sustained stall costs one row per cycle — the same bound the batch line carries.

Like the RUFU-898 sweep-failure family, these events are **outside** the curated delivery-pipeline
catalogue: a maintenance bound refusal is not a delivery-pipeline step, and
`run-audit-catalogue.test.ts` locks the catalogue table-for-table against this document's table rows.
This is prose on purpose.

```sql
-- Which maintenance steps keep overrunning, and on which phases?
SELECT metadata->>'phase', metadata->>'step', count(*), max((metadata->>'boundMs')::int) AS bound
FROM run_audit_events
WHERE mutation_type = 'maintenance:step-deadline-exceeded'
GROUP BY 1, 2
ORDER BY 3 DESC;

-- Which batches ended on their budget cut, and what did the cut withhold?
SELECT metadata->>'projectId', metadata->>'phase',
       (metadata->>'notReached')::int AS withheld,
       metadata->>'withheldStepNames'
FROM run_audit_events
WHERE mutation_type = 'maintenance:batch-budget-exceeded'
ORDER BY 3 DESC;
```

## One live heartbeat dispatch per agent (RUFU-941)

`agent:heartbeat-dispatch-contention` records one dispatch-contention EPISODE per agent: a heartbeat
wake arrived while the agent's lane was provably live, and the named ceiling
(`agent.runtimeConfig.maxConcurrentRuns`, effective value clamped to at least 1) decided its fate.
`outcome: "refused"` means the wake handed the live run's identity back and opened nothing;
`outcome: "overlap-admitted"` means a raised ceiling admitted a second dispatch — overlaps become
countable, never silent. It exists because the same agent held two concurrently live dispatches
(measured 2026-11-10 on `agent-ce645ede`: 36 dispatches, 14 overlaps, tightest start gap 6 s, one
tick 600 s against a ~300 s interval) and the mid-session terminations those overlaps produced were
readable only from two runlog files that under-report duration, never from a durable row.

Metadata is a closed set of ids, counts, and fixed enums only: `outcome` (`refused` |
`overlap-admitted`), `ceiling` (the effective value the decision used), `liveDispatchCount`, optional
`liveRunId`, optional `refusedSource` (the refused wake's invocation-source enum value),
`overlapAgeBucket` (fixed age band of the live run at the decision: `lt-1m` | `1m-10m` | `10m-60m` |
`gt-60m` | `unknown` when the row could not be read), optional `overlapVerdict` (the closed
ownership-verdict kind from `heartbeat-run-ownership.ts` when the decision came through the reap
authority), `storeReadOutcome` (`ok` | `failed`), and `contentionCount` — the episode's first sample,
the RUFU-442 shape: a fluctuating count folded into wait identity would turn one sustained contention
into a row per poll.

Error prose, run rows, wake payloads, agent display names, and prompt text never enter the row.
Target is the `agentId` with a synthetic `heartbeat-dispatch-contention:<agentId>` run id, so the row
is answerable per agent without a display-name join — this card's invariant is per `agentId`, never
per display name.

One row is written per (agent, outcome) EPISODE, bounded by a 5-minute refresh floor per process:
the first contention of an episode always announces itself and a sustained episode re-announces at
most once per floor, mirroring the `agent:assignment-wake-suppressed` precedent. Emission is the
FN-9175 bounded seam, so an absent, throwing, rejecting, or hanging sink cannot alter, delay, or
replace the refusal, the admission, or the hand-back the row reports — telemetry must never become
the dispatch decision it measures.

This event is **deliberately outside** the curated delivery-pipeline catalogue: dispatch contention
is a heartbeat-mechanics fact about an agent's own lane, not a delivery-stage verdict, and
`run-audit-catalogue.test.ts` locks the catalogue table-for-table against this document's table
rows. This is prose on purpose, the same exclusion the memory and runtime diagnostics carry.

```sql
-- Which agents contend, how often, and does the ceiling admit or refuse?
SELECT metadata->>'outcome' AS outcome, count(*) AS episodes,
       max((metadata->>'contentionCount')::int) AS largest_episode
FROM run_audit_events
WHERE mutation_type = 'agent:heartbeat-dispatch-contention'
  AND timestamp::timestamptz > now() - interval '24 hours'
GROUP BY 1;

-- Per-agent contention with the effective ceiling that decided it.
SELECT target AS agent_id, metadata->>'ceiling' AS ceiling,
       metadata->>'overlapAgeBucket' AS age_bucket, count(*)
FROM run_audit_events
WHERE mutation_type = 'agent:heartbeat-dispatch-contention'
GROUP BY 1, 2, 3
ORDER BY 4 DESC;
```

## The member checkout a reclaimed workspace lost (RUFU-677)

`worktree:workspace-member-worktree-restored` records each verdict of the workspace member-restore fence
(`SelfHealingManager.restoreWorkspaceMemberWorktrees`), the single recovery owner shared by the
`reconcileWorkspaceMemberWorktreeRestorations` sweep and the operator verb
`fn task workspace-restore <id>`. Before this fence a reclaimed member worktree had no recovery owner at
all: the merge door named `workspace-member-worktree-missing:<member>` and nothing could supply it.

Metadata is ids and fixed enums only — `{ taskId, repoRelPath, outcome, refusalCode? }`, where
`repoRelPath` names the member repository (the same identifier class `worktree:workspace-repo-acquire-reclaimed`
and `worktree:workspace-root-member-reused` already carry; `"*"` for a card-level refusal), `outcome` is
`restored` | `refused` | `skipped`, and `refusalCode` is one of the closed nine (`task-not-workspace`,
`no-member-entries`, `entry-missing`, `user-paused`, `acquire-lease-held`, `member-branch-absent`,
`unsafe-worktree-path`, `worktree-live`, `git-failed`). The derived member path rides the operator's
terminal output and the card's History line, never the row; refusal sentences and error text never enter
the metadata. One row per member per verdict.

The fence performs git + record work only and preserves the branch: it attaches the card's existing
`fusion/<id>` ref at the derived member path and refuses with `member-branch-absent` rather than
re-deriving a branch from base when that ref is gone. Emission is the FN-9175 bounded seam under the
synthetic `workspace-restore` (manual verb) or `self-healing` (sweep) agent id, so an absent, throwing,
hanging, or late-settling sink cannot alter, delay, or fail the restore.

Like RUFU-595's isolation refusal and RUFU-485's deterministic-spec park, this event is deliberately
**outside** the curated delivery-pipeline catalogue: it records a recovery of board state, not a
delivery-pipeline step, so `run-audit-catalogue.test.ts` has no table row to lock against it and no row
was added. This is prose on purpose.

```sql
-- Which members were refused restoration, and why?
SELECT metadata->>'repoRelPath', metadata->>'refusalCode', count(*)
FROM run_audit_events
WHERE mutation_type = 'worktree:workspace-member-worktree-restored'
  AND metadata->>'outcome' = 'refused'
GROUP BY 1, 2
ORDER BY count(*) DESC;
```

### The review a gate never dispatched (RUFU-905)

A pre-merge content-review node (Code Review, `reviewKind: "code"`) is withheld before dispatch whenever
the card's own step-execute ledger still carries a non-terminal expected instance (`pending`,
`in-progress`, or `rework`). The admission asks the merge door's own proof helper
(`evaluatePreMergeReviewGateImplementationAdmission` over `evaluateForeachMergeProof`), so the gate and
the boundary answer from one computation and can never disagree. On refusal the executor writes one
terminal `skipped` gate row carrying `notRunReason: "step-execution-incomplete"`, names the missing
instance ids on the card's History line, and traverses the success edge — the merge boundary still
refuses the merge over the same ledger with the same sentence.

`task:review-gate-withheld` records exactly one withheld dispatch. Metadata is ids/counts/fixed outcome
only: `taskId`, `workflowStepId`, `missingInstanceCount`, `missingInstanceIds` (capped at eight;
structural identifiers, never prose), and `outcome: "withheld"`. The refusal sentence and the gate row
carry the detail; review content, step titles, and error text never enter the row. Emission is the
FN-9175 bounded seam (`emitBoundedRunAudit` from `packages/engine/src/executor/execute-workflow-graph.ts`,
agentId `executor`): an absent, throwing, rejecting, or hanging sink cannot alter the withhold, the
History line, or the traversal.

Like the RUFU-898 sweep-failure family, this event is **outside** the curated delivery-pipeline
catalogue: a withheld dispatch is a refusal that produced no review, not a delivery-pipeline step, and
`run-audit-catalogue.test.ts` locks the catalogue table-for-table against this document's table rows.
This is prose on purpose.

```sql
-- Which cards keep getting their pre-merge Code Review withheld, and by how much ledger?
SELECT target, metadata->>'workflowStepId' AS step,
       (metadata->>'missingInstanceCount')::int AS missing,
       metadata->>'missingInstanceIds', count(*), max(created_at) AS last
FROM run_audit_events
WHERE mutation_type = 'task:review-gate-withheld'
GROUP BY target, step, missing, metadata->>'missingInstanceIds'
ORDER BY count(*) DESC;
```

## The review-input base disagreement a lane used to resolve silently (RUFU-734)

`task:review-input-base-drift` records the ONE disagreement this card removes: the base frozen with a
content-review approval (`WorkflowStepResult.reviewInputBaseSha`) and the base the merge door
freshly resolves for the same head disagree. Before RUFU-734 each lane re-derived the review input git
base independently and never recorded it with the approval, so the same head carried two fingerprints
depending on which base a lane happened to resolve (a behind `origin/main` against an advanced local
integration branch was the measured shape), and the card parked forever behind
`AUTO_MERGE_RETRY_REJECTED: ... task has a pre-merge approval recorded against different content`.

The event is a **platform defect signal with an owner, never a merge blocker**: the door's own
classification (`stale-content` / `unprovable-content`, `STALE_CONTENT_APPROVAL_BLOCKER`) is
byte-identical, the recovery lane (`routeStaleSingularApprovalBackToReview`, RUFU-343) owns any park,
and no fabricated verdict or waiver path exists.

Two outcomes, a closed enum, and nothing else:

- `base-moved` — the recorded base and the freshly resolved base are both known and differ. Metadata:
  `taskId`, optional `workflowStepId`, `recordedBaseSha`, `resolvedBaseSha`, `resolvedProvenance` (the
  authority's closed provenance enum), `outcome`.
- `recorded-base-unresolvable` — the recorded base could no longer be re-measured in the checkout.
  Same keys minus `resolvedBaseSha`.

**Absence is never drift.** A legacy approval row with no recorded base runs today's derivation and
emits nothing; only a row that RECORDED a base and a door that measured a different one produce a row.

Bounds: ONE row per `(card, gate, recorded/resolved pair)` episode with a 15-minute refresh floor and
a 256-entry cap, plus ONE History line through the once-seam with the matching dedupe key. Metadata is
ids/SHAs/fixed enums only — no diff, no file list, no error prose, no remote URL. Emission is the
FN-9175 bounded seam (`emitBoundedRunAudit`, agentId `review-base-authority`, synthetic runId
`review-input-base-drift:<taskId>`, domain `git`, `target` = the task id): an absent, throwing,
rejecting, or hanging sink cannot change the door's answer, delay it, or suppress the History half.

Like the other review-lane diagnostics above, this event is deliberately OUTSIDE the curated
delivery-pipeline catalogue (a base disagreement is not a delivery-pipeline step), so it is documented
here as prose and `run-audit-catalogue.test.ts`'s table-for-table lock stays green.

```sql
-- Which cards are hitting base disagreements, and which pair of bases is doing it?
SELECT target, metadata->>'workflowStepId' AS step,
       metadata->>'recordedBaseSha' AS recorded,
       metadata->>'resolvedBaseSha' AS resolved,
       metadata->>'outcome' AS outcome,
       count(*), max(created_at) AS last
FROM run_audit_events
WHERE mutation_type = 'task:review-input-base-drift'
GROUP BY target, step, recorded, resolved, outcome
ORDER BY count(*) DESC;
```

## The switch that left the card on a node the target graph never declared (RUFU-1068)

`task:workflow-switch-continuation` records one apply-step retirement: a workflow switch committed, and
the card's active `kind:"task"` continuation was still standing on a node the TARGET workflow's IR does
not declare. Before RUFU-1068 both switch seams reconciled the column only; a continuation naming e.g.
`plan-review` survived the switch into a workflow that declares no `plan-review`, every downstream
placement consumer ignored the row (debug-log only), and the card sat non-dispatchable with zero
evidence anywhere — the measured 48-minute silence on card RUFU-1061, with no `wipAdmissionStall`, no
`task:workflow-run-suspended`, and no `overlapBlockedBy` edge. "A switch after which nothing happens" is
now a queryable class with this name, not an empty state.

When it fires: exactly once per switch that retired at least one continuation row, through
`emitBoundedRunAuditWithOutcome` (awaited, mirroring the sibling `task:workflow-switch-torn`):
`agentId: "system"`, `runId: workflow-switch-continuation-<taskId>`, `domain: "database"`, `target` =
the task id; a non-recorded bounded outcome is announced on the module log, never persisted as prose.
A switch that retired nothing — the no-op, the legal switch between two IRs sharing node ids, and the
reconciling seam's second (delegated) call — emits NOTHING, so the no-evidence pair is the healthy
shape and the evidence flood cannot happen.

Metadata is a CLOSED set: `workflowId`, `fromColumn`, `targetColumn`, `retiredCount`, `keptCount`,
`undeclaredNodeIds` (capped at 8), `pinCleared`, `outcome` (`retired`), `source`
(`select` | `select-and-reconcile`). Node ids are ids; verdict text, error prose, and payload text
never enter the row. One matching History sentence on the card is written only when a retirement
landed.

It complements `task:workflow-switch-torn` (the sibling column-reconciliation abort: the re-home
failed and the switch was refused) rather than duplicating it — torn means the switch did NOT commit,
continuation means the switch committed and a graph position had to be dropped so the card re-enters
through the one placement authority (`resolveResumePlacement`, engine-side). The row never repoints a
continuation: core has no second placement authority. Like the other post-merge and lane diagnostics
here, this event is deliberately OUTSIDE the curated delivery-pipeline catalogue (which
`run-audit-catalogue.test.ts` locks table-for-table), so it is documented as prose and the lock stays
green.

```sql
-- Which switches dropped a graph position, and on which nodes?
SELECT target, metadata->>'workflowId' AS workflow,
       metadata->>'source' AS source,
       metadata->'undeclaredNodeIds' AS dropped_nodes,
       metadata->>'pinCleared' AS pin_cleared, max(created_at) AS last
FROM run_audit_events
WHERE mutation_type = 'task:workflow-switch-continuation'
GROUP BY target, workflow, source, dropped_nodes, pin_cleared
ORDER BY last DESC;
```

## The governed root rename a boot used to answer with a second board (RUFU-590)

`project:workspace-root-renamed` records the COMPLETION of a governed project-root rename — the
one event that proves the durable pointer rebase finished, not merely that a filesystem move ran.
A moved root without this row is indistinguishable from an unmanaged `mv` after the fact: every
persisted pointer (per-card `worktree` paths, task mirrors, git worktree links, per-node path
mappings, the registry row) would have been left behind, and the next store boot over the unknown
root would mint a path-derived fallback partition — a second, silent copy of the board.

Metadata is ids, counts and fixed enums only: `projectId`, `outcome` (`renamed`), `mode` (`moved`
| `reconciled`), `movedTaskCount`, `rebasedPointerCount`, `rebasedMappingCount`,
`repairedWorktreeCount`, and `postVerified`. Paths never enter the row — they live in the response,
the CLI stdout, and the intent record's durable home (`.fusion/recovery/project-rename.json`,
cleared only after post-verification succeeds). Emission uses the core bounded seam, so an absent,
throwing, rejecting, hanging or late-settling sink cannot alter the rename.

Like RUFU-279's `memory:*` trio this event is deliberately outside the curated delivery-pipeline
catalogue; it is documented here as prose, and `run-audit-catalogue.test.ts`'s table-for-table lock
does not claim it.

## The engine start failure a board used to call connected (RUFU-1268)

`project:engine-start-failed` records that a project's engine could not start: the process that
attempted the start mirrored the failure into the durable per-project row
`central.project_engine_start_failure`, and the board lane - the `/api/engine/status` handler, the
one place that resolves the durable record for a project - reports it through this row. Before the
record existed, a failed start was a warn line in the engine process's journal only; the board
answered `connected: true` for the dead project, because `lanesRunning` is derived from task rows
whose very presence (`merging` / `merging-pr` leftovers) had aborted the start.

Metadata is ids/counts/fixed enums only: `projectId`, `stage` (the closed `EngineStartStage`
vocabulary: `registry-read` | `working-directory` | `startup-concurrency` | `singleton-acquire` |
`runtime-start` | `started-hook` | `complete`), `timedOut`, `failureCount`, and the writer's
`host` and `pid`. The failure MESSAGE is operator-facing prose - it rides the Mailbox item's
content and the log line, never this row.

The bound is two latches, one per repeat channel. The audit row is written once per distinct
`(projectId, failedAt)` PER PROCESS through a module-level latch (`packages/dashboard/src/engine-start-failure-notice.ts`),
so a 10-second banner poll (`POLL_INTERVAL_MS = 10000` in `useEngineStatus.ts`) against a standing
record cannot turn one failed attempt into hundreds of rows, while a NEW attempt (a new `at`) is a
new countable row - which is what makes the streak countable after the fact. The Mailbox notice is
bounded separately to one item per project per UTC day through the idempotent `sendMessageOnce`
seam with the deterministic key `engine-start-failed:<projectId>:<day-bucket>`, the same one-shot
channel RUFU-462's heap-ceiling notice uses. Emission is the FN-9175 bounded core seam, so an
absent, throwing, rejecting, or hanging sink cannot alter the status read that observed the
failure, and nothing in the notice path is a lifecycle dependency.

Deliberately NOT present: no wedge descriptor and no reuse of the generic `terminal-failed` wedge
key. RUFU-485 and RUFU-288 both record what reusing that key costs - automatic recovery claims a
work item it can only re-refuse, and the one alert that named the fix is withheld. This is a
per-project condition with no work item, so it gets neither; the operator surfaces are the status
payload (`connected: false`, `reason: "start-failed"`, populated `lastStartFailure`), the banner,
the Mailbox item, and this row.

Honest-case silence is part of the contract: a project that is merely idle, paused, or whose engine
is intentionally not running has no record, and no record produces no row, no Mailbox item, and no
log warn. `EngineAlreadyRunningError` - positive proof another process owns the project's engine -
never records a failure, so a live engine can never be reported as dead.

Like RUFU-462's `runtime:heap-ceiling` and RUFU-595's `project:isolation-mode-refused` this event
is deliberately outside the curated delivery-pipeline catalogue: it is a project-lane advisory with
no delivery surface, and `run-audit-catalogue.test.ts` locks that table table-for-table against
this document's table rows - so this section is prose, and the exclusion is intentional.

<!--
FNXC:QueueBoostAgentTools 2026-12-18-07:30 (RUFU-1089):
Prose, not a catalogue row: the boost attempt is a coordination-lane event with no delivery-pipeline
role, and run-audit-catalogue.test.ts locks the catalogue table table-for-table against this
document's table rows - so an event outside the catalogue must never appear as one.
-->
## The queue-boost attempt an agent surface made answerable (RUFU-1089)

Before RUFU-1089 the only writer of a task's dispatch rank was reachable from exactly one surface
(the dashboard Boost route), so an agent that reordered a card left no trace anyone could query and
an operator could not tell "the boost never landed" from "the boost landed and nothing moved". The
coordination surfaces now share one service (`applyQueueBoostAsAgent`,
`packages/core/src/task-store/queue-boost-service.ts`) that emits `task:queue-boost-attempt` once
per attempt through the FN-9177 bounded core seam — an absent, throwing, rejecting, or hanging sink
can never alter the granted result or the refusal sentence the caller sees.

Metadata is a closed set of ids, counts, and fixed enums only: `taskId`, `outcome` (from
`granted` / `idempotent` / `repaired-encoding` / `refused`), `principalKind` (from `operator` /
`agent`), `bound` (boolean: the agent principal carried a bound card),
`refusalReason` (the writer's closed vocabulary — `not-found` / `deleted` / `active` /
`scope-changed` / `no-queue` — plus the service's own `foreign-card`, present only on refusal),
`located` (boolean: the writer located the card), and `cardsAhead` / `cardsBehind` (the queue
window the granted rank landed in). The rank payload itself, the requestId, commit prose, and error
text never enter the row: the sequence the writer drew lives on the task row, and the refusal
sentence lives on the tool result the caller reads.

One row per attempt, exactly: a requestId replay reports `idempotent` and writes its own row (the
writer burned no sequence), a refused attempt writes its row with the refusal reason, and the
service adds no second audit surface around the writer. The event is deliberately outside the
curated delivery-pipeline catalogue — it is a coordination-lane advisory with no merge, review, or
delivery role — so this section is prose, and `run-audit-catalogue.test.ts` keeps that exclusion
from being mistaken for a missing table row.

### Assigned-agent lane down (RUFU-1224)

`task:assigned-agent-lane-down` records one accepted change to a card's public statement that **the durable
agent owning it is not running**. Metadata is exactly `taskId`, `agentId`, `agentState`, `pauseReason`,
`outcome`, and `source`; `outcome` is the closed set `published` / `refreshed` / `withdrawn`, and `pauseReason`
is the agent's recorded code (`error-retry-exhausted`, `error-unrecoverable`, or the operator's own pause code),
never `lastError`, a provider response body, a path, a card title, or free-text error prose. It is written by
the self-healing sweep `reconcile-assigned-agent-lane-down` through the FN-9175 bounded seam, so an absent,
throwing, rejecting, or hanging sink cannot stop the announcement, and it is intentionally outside the curated
delivery-pipeline event catalogue — this row describes an *agent*, surfaced on a *card*, and the delivery
pipeline did not fail.

The cause it replaces was invisible rather than mislabelled. A card assigned to a durable agent parked at
`error-retry-exhausted` sat in `todo` with room in its column, and the only account the board offered read as a
capacity wait, so the operator was sent to a column limit that was not the problem while the lane that had to
be started sat unreferenced. The card side now derives its own stall code (`assigned-agent-lane-down`) from an
episode the sweep owns, earns the card face in every board mode, and re-announces at most once per imported
refresh floor — one History line and one row per published record, not per poll. The mailbox notice is
authored per `(owner, recorded reason, window)` through the idempotent `sendMessageOnce` seam rather than the
`NotificationService` wedge path, because a card resting in a hold lane is classified as having progressed and
would have its wedge cleared before anyone read it; correspondingly `STALL_WEDGE_ACTIONS["assigned-agent-lane-down"]`
is `null`, which states that *this door cannot deliver*, not that the cause never alerts.

Two rules bound what the sweep may do, and both are asserted rather than intended:

- **It never touches the agent.** No `updateAgentState`, no pause clear, no unpause, no reset of a spent retry
  budget, no reassignment, no column move. Repairing a lane whose retries are exhausted is operator Retry on
  the Agents panel (RUFU-7884); an automatic unpause would burn the budget that exhaustion park exists to
  protect and delete the evidence the operator was about to act on. The sweep test instruments every write
  method on the roster fake, so the contract survives a future edit that "just" clears a pause.
- **A missing or unreadable roster withholds the whole pass.** "Lane down" and "I do not know who owns this
  lane" are different statements, and the second is not allowed to render as the first.

To count the class:

```sql
SELECT metadata->>'outcome', metadata->>'agentState', metadata->>'pauseReason', count(*)
FROM run_audit_events
WHERE mutation_type = 'task:assigned-agent-lane-down'
GROUP BY 1, 2, 3
ORDER BY 4 DESC;
```
