/**
 * FNXC:CodeOrganization 2026-07-20-10:00:
 * Run-audit domain types peeled from types.ts.
 */

// ── Run Audit Types ───────────────────────────────────────────────────────────

/** Domain categories for run-audit events.
 *  - "database": TaskStore mutations (task updates, comments, etc.)
 *  - "git": Git operations (commits, branches, merges)
 *  - "filesystem": File system mutations (file reads/writes, attachments)
 *  - "sandbox": Sandbox backend lifecycle events for user-configured command execution */
export type RunAuditDomain = "database" | "git" | "filesystem" | "sandbox";

export type RunAuditMutationType =
  | "mergeQueue:enqueue"
  | "mergeQueue:lease-acquired"
  | "mergeQueue:lease-released"
  | "mergeQueue:lease-expired"
  | "task:handoff"
  | "task:handoff-invariant-violation"
  /*
  FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
  `task:intake-budget-folded` records one fold of an autonomous creator's surplus intake finding onto
  an existing open card instead of minting a new row. Metadata is closed and prose-free: `taskId`
  (the annotated card), `creatorSourceType`, `openCount`, `budget`, `outcome`. The excerpt text lives
  on the card's `sourceMetadata.intakeEvidence` entry and History line, NEVER in the row.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue (`DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`)
  and documented as prose in docs/run-audit.md → Intake hygiene: `run-audit-catalogue.test.ts` locks
  that table table-for-table against the curated array, and recent observability families land as
  prose for exactly that reason.
  */
  | "task:intake-budget-folded"
  /*
  FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
  `task:intake-ttl-retired` records one retirement of a never-executed intake card by the
  `reconcile-stale-intake-cards` sweep. Metadata is ids/counts/fixed enums only: `taskId`, `ageDays`,
  `ttlDays`, `sourceType` (the retired card's creator bucket), `outcome` (`"retired"`). Titles,
  descriptions, and paths never enter the row. The delete's `callerKind: "engine"` attribution lives
  in the `deleteTask` `auditContext` of the soft-delete seam, NOT in this row's metadata - a reader
  of this event must not hunt for a `callerKind` key here. Like its sibling above it is
  prose-documented in docs/run-audit.md and deliberately outside the curated delivery-pipeline
  catalogue.
  */
  | "task:intake-ttl-retired"
  /*
  FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
  `task:stored-text-charset-refused` records one refused stored-text write (comment, steering, comment
  rewrite, new memory content) and `task:stored-text-charset-observed` records one REPORT-mode finding
  (title, description, engine-lifecycle, external-origin, whole-file memory rewrite) where the text was
  stored byte-identical and only announced. Both are emitted through the FN-9177 bounded core seam and
  are deliberately OUTSIDE the curated delivery-pipeline catalogue
  (`DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`), documented as prose in docs/run-audit.md.

  METADATA IS CLOSED AND PROSE-FREE: `taskId`, `surface`, `field`, `mode`, `authorKind`,
  `disallowedCodePointCount`, `disallowedCodePoints` (U+XXXX labels, capped at 20), `scriptNames`
  (capped), `noticeDelivered`. The scanned text, its substrings, the rejection sentence and the
  offender characters NEVER enter the row: the audit store is readable by anything with query access,
  and the operator-visible refusal sentence travels on the thrown error and the History line instead.
  */
  | "task:stored-text-charset-refused"
  | "task:stored-text-charset-observed"
  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
  A card closed as delivered outside the Fusion workflow. `task:closed-outside-workflow` is written once
  per accepted closure, `task:closed-outside-workflow-refused` once per refused attempt, both through the
  FN-9175 bounded seam so telemetry can never alter or delay the crossing it reports.

  METADATA IS CLOSED AND PROSE-FREE: `actorKind`, `kind`, `refusalCode`, `fromColumn`, `toColumn`,
  `legVerdictCounts` (a count per leg-verdict enum), and — on the delivery-gate refusal and on an
  accepted closure — `proofTier` (`own-commit-contained` | `attributed-trunk-commit` | `content-probe`
  | `none`) and `proofSharedTip` (boolean: the proof commit was also the tip of another card's
  branch). The operator's reason lives on the card's History line and on the durable record, NEVER in
  a row: the reason is the one free-text field this disposition accepts, and the audit store is
  readable by anything with query access. The authorization reference is likewise absent here — it is
  an id on the record, resolvable from the card. The proof sha, probed path, and probed literal are
  likewise record/History-line facts, never row keys.

  Both events are deliberately OUTSIDE the curated delivery-pipeline catalogue (`DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`),
  like RUFU-279's `memory:*` trio and RUFU-462's `runtime:heap-ceiling`, and are documented as prose in
  docs/run-audit.md → Outside-workflow closure.
  */
  | "task:closed-outside-workflow"
  | "task:closed-outside-workflow-refused"
  /*
  FNXC:ApprovalHoldMoveClear 2026-09-25-11:12 (RUFU-297 defect A):
  `task:move-cleared-approval-hold` is emitted post-commit by `moveTaskInternal` when a user-driven
  move out of a review lane clears an approval hold whose evidence the reopen hooks just destroyed
  (or the gated-session pause shape that move supersedes). Metadata: { priorStatus, awaitingApprovalReason
  (the reason-code enum, or "none" for the bare marker), fromColumn, toColumn, moveSource, outcome:
  "cleared" } — status, a fixed code, columns, and a fixed outcome; never hold prose or error text. The row is
  the audit proof of the hold/evidence pair invariant at the move seam; its ABSENCE next to a
  step-wiping review exit is what distinguishes defect A from a legitimate hold-preserving move
  (plan-approval release, graph remediation, preserveStatus, userPaused).
  */
  | "task:move-cleared-approval-hold"
  /*
  FNXC:CompleteColumnGateEvidence 2026-10-11-20:10 (RUFU-406):
  `task:move-refused-complete-column-gate-evidence` is emitted once per refused move into a `complete`
  column: an operator-attributed move (board drag, `fn task move`, or a direct store call that declared
  itself a user move) whose required workflow gates carry no approving evidence — zero rows, `pending`, a
  failed/`REVISE` row, or a `skipped` row with no audited bypass. Measured 2026-09-29: RUFU-389 and RUFU-337
  reached the terminal lane exactly this way and left no row behind, because the pre-existing invariant
  consulted only the merge BLOCKER, which an `in-progress -> done` move never reads.
  Metadata: { rejectionCode, toColumn, moveSource, moveCallerSurface, callerSessionId (only when a session
  marker proved it), gateCount, gateFindings ( `lane:gateId:state` triples, capped at 8) } — a fixed code,
  a column, fixed caller/gate-state enums, and counts. Never gate prose, reviewer findings, verdict text,
  file paths, or the refusal sentence (that lives on the card's History line). Emitted through the FN-9177
  bounded seam, so an absent, throwing, or hanging sink cannot change the refusal.
  */
  | "task:move-refused-complete-column-gate-evidence"
  /*
  FNXC:CompleteLaneBoundary 2026-11-08-13:36 (RUFU-349):
  `task:column-entry-refused-complete-column` is emitted by the graph's column boundary once per node
  entry that would have moved a card FORWARD into a complete-trait column. That move was the mechanism
  behind 21 `done` cards whose required post-merge gate reported `failed/REVISE` or had no result row:
  node entry writes the node's column before any verdict exists, and once the card stands in the
  complete lane the finalizer's evidence fences short-circuit, so a later REVISE cannot retract it.
  The refusal is STRUCTURAL and never consults the gate-evidence classifier, so this row deliberately
  carries NO gate-finding count — an evidence count here would be an unbacked field. Deliberately
  outside the curated delivery-pipeline catalogue (`docs/run-audit.md` documents it in prose, as
  RUFU-338/RUFU-346/RUFU-768 do).

  FNXC:CompleteLaneBoundary 2026-11-08-15:16 (RUFU-349, Code Review finding P2):
  Metadata: { taskId, workflowId, nodeId, fromColumn, toColumn, code } — one card, one graph, two columns,
  and the fixed code `complete-column-node-entry-refusal`. An earlier revision of this block promised
  `targetColumnTrait`, `phase`, `moveSource`, and `lifecycleReason`, which the emitter never writes: a
  documented field nobody writes is worse than an undocumented one, because the next operator queries it,
  gets zero rows, and concludes the refusal never happened. `code` is a constant here — its value is the
  point, since it distinguishes this structural refusal from the evidence refusal a mover gets — and the
  node's `config.phase` and the target's trait are readable from the graph the row already names.
  Never IR text, node config, prompts, gate findings, or the refusal sentence.
  */
  | "task:column-entry-refused-complete-column"
  /*
  FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516):
  `task:column-entry-refused-review-role` is emitted once per REFUSED crossing of a graph node entry
  into a review-role column whose delivery proof measured zero own commits with no accepted written
  justification — the RUFU-290 shape, where the graph was the only mover and the execute seam (the one
  place that knows whether the executor delivered anything) was never consulted. The sibling doors
  (the handoff-to-review guard and the graph-failure arm for a card outside the review lane) emit the
  SAME mutation type with a `gate` discriminator, so one query counts the whole refusal class.

  Two metadata shapes, both ids/fixed-code only:
  - boundary door: { taskId, workflowId, nodeId, fromColumn, toColumn, code } — one card, one graph,
    the refusing node, two columns, and the proof's single refusal code `no-commits-no-claim`.
  - handoff / graph-failure doors: { taskId, gate (`handoff-to-review` | `graph-failure`), code }.
  `code` is a closed set with exactly one value today; its presence is the point — it distinguishes a
  delivery-proof refusal from the complete-lane structural refusal above. The refusal SENTENCE, the
  owner/remedy text, git output, paths, and gate findings never enter this row; the sentence lives on
  the card's History line (one windowed `logEntryOnce` line per card+code) and the engine log. Like
  its complete-column sibling, this row is deliberately OUTSIDE the curated delivery-pipeline
  catalogue — `docs/run-audit.md` documents it in prose, as RUFU-338/RUFU-346/RUFU-768 do. Emitted
  through the FN-9175 bounded seam, so an absent, throwing, or hanging sink cannot change the refusal.
  */
  | "task:column-entry-refused-review-role"
  /*
  FNXC:CompleteLaneBoundary 2026-11-08-13:36 (RUFU-349):
  `task:complete-lane-gate-evidence-finding` is emitted by the report-only
  `reconcile-complete-lane-gate-evidence` sweep for a merge-confirmed card ALREADY in a complete-trait
  column whose required gate evidence refuses or is still owed. Lifecycle containment forbids moving
  those cards backward and no verdict may be fabricated, so the repair is operator visibility, and
  before this sweep `fn task reconcile` answered them with `not-in-review`, which names nothing true.
  Deliberately outside the curated catalogue; documented as prose in `docs/run-audit.md`.

  FNXC:CompleteLaneBoundary 2026-11-08-15:16 (RUFU-349, Code Review finding P2):
  Metadata: { taskId, column, workflowId, lane, state, gateCount, recordCount, outcome } — ids, counts,
  and two closed enums taken from the shipped classifier's own vocabulary (`lane` pre-merge/post-merge,
  `state` missing/in-flight/not-approved/unwaived-skip). The row is NOT unconditional: it is emitted only
  for a pass whose key-level `sourceMetadata.completeLaneEvidenceEpisode` write was accepted, because that
  episode is what bounds the row and a bound that can be bypassed by a refused write is decorative (the
  RUFU-393 rule). `recordCount` is how a standing condition is seen ageing rather than vanishing. The
  mailbox notice is a separate, per-(card, state, UTC-day) write and is deliberately not reported back
  into this row — a mailbox outage must not change what was recorded, so `noticeDelivered` is not a field.
  Gate findings, verdict text, reviewer prose, and the refusal sentence never enter this row; the sentence
  lives on the card's History line and the notice.
  */
  | "task:complete-lane-gate-evidence-finding"
  | "overseer:intervention"
  /*
  FNXC:VanishedTaskDetection 2026-09-24-00:40 (RUFU-283):
  `task:vanished-approved-work` is emitted once per operator-visible finding by the
  `reconcile-vanished-task-dirs` sweep. Metadata: { taskId, reason, branchRef, unmergedCommitCount,
  gateApproved, salvageTarget } — ids, a fixed reason enum, counts and one derived ref; never mirror
  content, prompt text, log prose or error text.

  FNXC:VanishedWorkAuditDedupe 2026-11-20-11:37 (RUFU-523) is what makes "once per finding" above true.
  The claim shipped in RUFU-283 while the finding loop had no bound and wrote a row on EVERY maintenance
  pass: measured 2026-10-03 against production, 939 rows over 125 distinct tasks in 7.5 h, 64 rows in one
  15-minute window, so a count of rows was a count of sweeps — and counting rows is the first query every
  operator and agent reaches for. The row is now bounded by `notification/vanished-work-audit-notice.ts`:
  signature `reason|branchRef|unmergedCommitCount|gateApproved` — only fields stable while the finding
  stands, which is RUFU-442's lesson after its first cut put a churning field in its signature — and a
  `WEDGE_RENOTIFY_COOLDOWN_MS` window, the same 6 h the mailbox key buckets by, so the durable row and the
  operator notice re-announce a standing finding on one clock. First report is unconditional; a changed
  signature or an expired window reports again; state is per store and never a lifecycle dependency; the
  per-pass summary is untouched. The sibling refusal family
  (`task:auto-merge-finalize-column-mismatch-no-action`) was already bounded at its own funnel
  (`merge/finalization-refusal-notice.ts`, RUFU-431/RUFU-386) on a key DERIVED FROM THIS ROW's
  discriminating metadata — `previousColumn, targetColumn, commitSha, status, blockedBy,
  overlapBlockedBy, reason` — deliberately FINER than a (task, reason, phase, column) tuple, because a
  coarser key merges genuinely different refusals of one card and masks the lane/status/blocker transition.

  The literal names the class the operator must never lose silently (approved work with an unmerged
  branch), which is why it stays even though the sweep also reports the neighbouring classes: `reason`
  carries the surviving taxonomy (`row-missing-branch-unmerged`, `row-missing-branch-missing`, and
  `state-unresolved` when the branch could not be probed; `row-tombstoned-branch-unmerged` for the
  RUFU-225 net — since RUFU-555 (consolidated with RUFU-437) a tombstone or archive id is silent
  unless its branch holds unmerged commits, and `unmergedCommitCount: null` never makes a tombstone an
  alarm) and `gateApproved` says whether a
  gate actually approved the card. Do not read a row with `gateApproved: false` as a false positive — it
  is the same disappearance, just not yet an approved one.

  FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
  `unmergedCommitCount` keeps its key, its type and its tri-state, and its MEANING was wrong. It used to
  be `git rev-list --count <branch> --not <base>` — an ancestry distance no squash-landed branch can ever
  fall to, which is this project's default landing path — so delivered cards were filed as lost work
  (measured 2026-11-22T23:31Z: 2 false of 6 findings). `createUnmergedCommitProbe` now proves delivery per
  BRANCH, and the row reads accordingly: `null` = a read the verdict needed could not run (never collapse
  it into `0`), `0` = the content is PROVEN on the integration branch, a positive = commits genuinely not
  proven delivered. The key list above gained nothing and lost nothing; the tri-state already had the room
  for a delivery claim, and renaming a persisted fixed enum is not this row's business. A proven `0` still
  writes this row (its signature legitimately changed) and sends no mailbox notice. One row is written per (finding signature,
  cooldown window) — RUFU-523 — and only the alarming reasons also raise a mailbox notice: the two
  tombstone classes with no proven unmerged commit stay audit-only, so "nobody was paged" and "nothing was
  recorded" remain distinguishable from this table alone.

  `task:row-purged-for-resurrection` is the mandatory pre-write for a tombstone hard-delete on the
  resurrection path, so a purged id is always attributable. Metadata: { taskId, operation,
  allowResurrection, forceResurrect, deletedAtPresent, purgedWorkflowStepCount }. Both are written
  transactionally with the mutation they describe, which is what makes the purge fail closed.
  */
  /*
  FNXC:PlanningAdmissionStall 2026-09-25-19:31 (RUFU-273 Step 3):
  The planning-admission stall pair, one row per outcome of a `reconcile-planning-admission-stall` pass.
  `stalled` NOMINATES a card (its row now carries an episode code); `stalled-no-action` is a candidate the
  pass examined and deliberately left alone, with `outcome` naming why (`premise-held`,
  `recovery-backoff`, `triage-owned`, `already-named`). Without the second row "the sweep ran and had
  nothing to say" is indistinguishable from "the sweep never ran" — the same ambiguity RUFU-297 removed
  for approval holds. Metadata is ids/counts/fixed codes only: `taskId`, `column`, `code`, `ageMs`,
  `staleBranchCommitCount`, `outcome`, `scannedCount`. The branch is represented by its COMMIT COUNT,
  never a tip sha, and no spec text or blocker prose enters either row.
  */
  | "task:planning-admission-stalled"
  | "task:planning-admission-stalled-no-action"
  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
  One row per receiptless-`queued` marker this pass cleared, and one per card it examined and deliberately
  left standing. The class had NO record at all before this: the reported card carried the marker for 42 days
  while the badge authority deferred on it, so neither the chip nor the sweep ever named it, and "nobody
  expected to clear it" was uncountable — the same ambiguity RUFU-297 removed for approval holds. The pair is
  what makes the silence queryable in both directions: a pass that ran and found nothing must be
  distinguishable from a pass that never ran.

  Metadata is a CLOSED set of ids, counts and fixed enums — { taskId, column, code, outcome, ageMs,
  thresholdMs } — where `code` is `marker-cleared | not-aged | off-planning-lane | receipted |
  pending-overlap-wait | dependency-waiting | workspace-card | executing | recovery-scheduled |
  triage-claimed | capacity-refused | raced | age-unmeasurable` and `outcome` is `cleared | no-action`.
  The six ownership codes after `pending-overlap-wait` exist so one query answers "why is this card still
  queued": each names the lane that holds it, and each is measured against the same shared verdict or reader
  that lane writes through, so the two authorities cannot disagree. `ageMs` and
  `thresholdMs` are REQUIRED on a refusal because together they are the evidence the refusal was made from,
  and each is measured BEFORE this pass's own write (RUFU-350's rule: a post-write clock reports the row the
  write just touched). The branch name, the worktree path, the marker's provenance, and any error text are
  deliberately absent — a stored sentence trusted as evidence is the defect this family keeps re-measuring.
  */
  | "task:reconcile-unowned-queued-marker"
  /** Deduped per (card, refusal reason) companion row for a candidate this pass deliberately left standing. Same metadata. */
  | "task:reconcile-unowned-queued-marker-no-action"
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-05:45 (RUFU-807 Step 3):
  One row per pass that left an armed card unevaluated when the hold/release sweep hit its deadline. The
  release sweep already logged `budget-truncated unevaluated=700` on every pass for 14 hours, and that line
  was the ONLY record: the central count was answerable but no query could name which cards, and no card
  could say it. This row is the per-card half — it is written when the card's own `holdReleaseStarvation`
  episode is accepted, so the refresh floor inside the write decider is what bounds the row rate (at most 4
  per card per hour, RUFU-273/RUFU-393's rule) rather than one row per pass per deferred card forever.
  Metadata is ids/counts/fixed enums only: `taskId`, `column`, `code`, `stallCount`, `unevaluatedCount`,
  `oldestDeferredAgeMs`, and nothing else — no `armedAheadCount`, because which OTHER cards were deferred is
  a count here, never a list, and a card-by-card rendering of a 700-card tail is unrepresentable by design.
  Prompt text, blocker sentences, and error prose never enter the row.
  */
  | "task:hold-release-starved"
  /*
  FNXC:BoardStagnationAlert 2026-12-03-10:40 (RUFU-1203 Step 2):
  The two board-stagnation rows, declared here because this is the union that already declares the withheld-admission
  starvation row they pair with. `task:board-stagnation-notice` records one aggregate premise pass that reached a
  delivery decision, and its `outcome` is the closed delivery set `delivered | unavailable | refused` (a blank project
  id refuses the key and records `refusalReason`); a pass that MEASURED the premise false, or refused to conclude it,
  is the `-quiescent` row's population, which names the failed conjunct or suppression — a withheld population held
  by an operator is `withheld-population-suppressed` there, never a notice row, because nothing was attempted.
  `task:board-stagnation-quiescent` records a pass that measured the premise FALSE or REFUSED to conclude, naming which
  conjunct failed. The measured incident (RUFU-408: `todo` + `status: "queued"` + a live `wipAdmissionStall` episode,
  every wedge leg reading the card as having moved) wrote NOTHING an operator could see, so both the healthy refusal
  and the fired alert must answer to ONE query — a pass
  that emitted neither row is indistinguishable from a sweep that never ran.

  Both are deliberately OUTSIDE the curated delivery-pipeline catalogue (a board-wide alert is not a delivery-pipeline
  step), documented as prose in `docs/run-audit.md` in RUFU-898's shape, because `run-audit-catalogue.test.ts` locks
  that table table-for-table and an unlisted family must say so here or the exclusion reads as an oversight. Metadata
  is ids/counts/fixed enums only: windows, counts, up to five capped ids, and the failed-conjunct enum. Notice text,
  episode display copy and error strings live on the Mailbox message and in the engine log, never in `runAuditEvents`.
  */
  | "task:board-stagnation-notice"
  | "task:board-stagnation-quiescent"
  /*
  FNXC:CommentDelivery 2026-09-27-17:36 (RUFU-259):
  `task:comment-delivery` records one comment's routing attempt and `task:comment-delivery-unowned` the
  one case where no agent could be resolved at all. Before these rows existed a comment could be dropped
  (an `on-heartbeat` recipient skipped by the wake path, or a card nobody owns) while the write surface
  still answered 200, so nothing in the system distinguished "steering landed" from "steering
  evaporated". Metadata is ids/counts/fixed enums only (`source`, `kind`, `commentId`, `via`, `outcome`,
  `unroutedReason`, `skippedRungs`, `poolSize`, `messageStoreAvailable`, optional
  `messageId`/`noticeDelivered`); the comment body is operator prose and is never recorded.
  RUFU-816 adds ONE additive key to this closed set: `intent`, the fixed enum ("note" | "spec-change")
  the write surface carried - machine-readable proof the intent crossed the surface boundary, never
  prose. The pre-existing keys and their meanings are unchanged.
  */
  | "task:comment-delivery"
  | "task:comment-delivery-unowned"
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  `task:spec-change-reentry` records one durable re-entry write of a spec-change request (the inline
  delivery write and the bounded self-healing sweep repair, discriminated by a fixed `source`
  enum), and `task:spec-change-reentry-no-action` records a delivery/sweep pass that examined the
  request and wrote NOTHING, with a fixed `reason` enum (`user-paused`, `live-session`,
  `terminal-lane`, `lane-unknown`, `already-queued`, `plan-never-approved`,
  `store-capability-missing`, `write-failed`, `attempt-budget-exhausted`, `signature-drift`).
  `lane-unknown` is the conservative refusal when the terminal-lane premise could not be measured
  (an unreadable workflow IR): an unmeasured lane is never read as "not terminal" (RUFU-816 code
  review P2). These two are deliberately OUTSIDE
  the curated delivery-pipeline catalogue (a card-state repair is not a delivery-pipeline step),
  documented as prose in `docs/run-audit.md` in the RUFU-300 shape, because
  `run-audit-catalogue.test.ts` locks that table table-for-table and an unlisted family must say so
  here or the exclusion reads as an oversight. Metadata is ids/counts/fixed enums only (`taskId`,
  `column`, `commentId`, `source`, `attempts`, `stalenessMs` where measured, and the fixed
  `outcome`/`reason`); the comment body, the episode's stored prose, and error strings never enter
  these rows.
  */
  | "task:spec-change-reentry"
  | "task:spec-change-reentry-no-action"
  /*
  FNXC:ReviewRemediationDeclineNarration 2026-09-27-06:25 (RUFU-351):
  One row per declined review remediation that a card was narrated for. RUFU-274 sat blocked in review
  with a failed Code Review gate while the revival sweep silently declined to schedule its fix: the
  decline existed nowhere an operator could read it. `code` names the class from a fixed enum
  (`checkout-unavailable`, `revision-budget-zero-or-invalid`, `skipped-without-narration`,
  `recovery-threw`), `gate` is the failed gate's identifier, and `column` is the card's column at
  decline time. Metadata is ids/counts/fixed enums only — `taskId`, `column`, `code`, `gate`,
  `scannedCount`; refusal sentences, findings, reviewer prose, and exception text never enter this row.
  A `superseded` probe emits NO row: a newer round owns the row, so nothing was declined.
  */
  | "task:review-remediation-declined"
  | "task:vanished-approved-work"
  | "task:row-purged-for-resurrection"
  /*
  FNXC:QueueBoostService 2026-12-18-04:46 (RUFU-1089):
  One row per AGENT-SURFACE boost attempt (pi extension, task-scoped heartbeat, coordination
  heartbeat, dashboard chat) through the shared queue-boost service
  (`task-store/queue-boost-service.ts`). The type is declared in CORE because the core seam is the
  emitter: the service owns the authorization rule, the single writer call
  (`store.boostTask` -> `boostTaskImpl`, still the only writer of `queueBoost`), and this one
  bounded emit, so every agent surface inherits the same attribution. The dashboard HTTP route, the
  landed CLI transport (`fn task boost <id>`, commit 20c0e3ccf1) and the auto-fall courtesy keep
  calling `store.boostTask` directly and emit NO row - a deliberate scoping: the rows answer
  "I boosted it and nothing happened" for agent sessions, which had no answer anywhere.

  Metadata is ids/counts/fixed enums only: `taskId`, `outcome` (closed set
  `granted | idempotent | repaired-encoding | refused`), `principalKind` (`operator | agent`),
  `bound` (boolean), optional `refusalReason` (the writer's closed five-value set plus
  `foreign-card`), and `cardsAhead`/`cardsBehind`/`located` counts ONLY on a successful write with
  a measured rank read. No card titles, prose, error text, or reviewer content ever enters the row.
  Emission is the FN-9177 bounded core seam (`emitBoundedRunAudit`), so an absent, throwing,
  rejecting, or hanging sink cannot alter the boost outcome or the refusal the caller sees.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue (RUFU-462's and RUFU-279's
  exclusion): a board-reordering lever is not a delivery-pipeline step, so `docs/run-audit.md`
  documents it in prose and keeps it out of the tables locked to
  `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  */
  | "task:queue-boost-attempt"
  /*
  FNXC:TaskQueueBoostEncoding 2026-12-21-20:52 (RUFU-1250):
  One bounded diagnostic row per non-clean queue-boost shape repair pass. Metadata contains only the
  source, counts, truncated flag, fixed outcome and at most twenty ids per residual class; raw boost
  values never enter the row. Clean and unavailable passes are silent.
  */
  | "task:reconcile-queue-boost-encoding"
  /*
  FNXC:StoreOpenProvenance 2026-10-31-22:15 (RUFU-344):
  `store:open` is written by `initImpl` — the single body behind `TaskStore.init()` — once per store
  open, and its only job is to name the PROCESS that opened the shared project database. FN-7910 is
  the motivating incident: a stale binary opened the store, its init passes evacuated Ideas cards,
  and every row that writer left said only `agentId:"system"`, so the mutation could not be
  attributed afterwards. The stamp is the LAST await of a completed open, so it names the process behind
  the mutations a store makes afterwards; a store open that never completes stamps nothing, because the
  stamp is itself a write on the connection whose stall is being diagnosed — which is why
  `docs/architecture.md` still calls a bare 30 s `[taskstore-boot]` expiry un-attributable.

  Metadata is ids/paths only and exactly these six keys: `pid`, `ppid`, `execPath`, `entry`
  (`process.argv[1]`, `"unknown"` when absent), `cwd`, `nodeVersion`. Nothing content-y is legal here:
  no error text, no log line, no task title, no connection URL that could carry credentials, and no
  extra key — the row is written on every store open (every CLI invocation, every test harness), so
  anything else is multiplied across the whole fleet. `target` carries the bound project id
  (`"unscoped"` when the layer is project-agnostic) because the column is NOT NULL, and `task_id`
  stays NULL because opening a store is not a task mutation.

  Restored, not new: the event shipped in a628a13888 and was lost in 5ae6332563 when the SQLite
  dual-path collapse deleted its `insertRunAuditEventRow` call site while the `AGENTS.md` bullet
  describing it stayed. Tests that read unfiltered `runAuditEvents` must filter by `mutationType`
  instead of asserting exact counts, because one row now appears per store open.
  */
  | "store:open"
  /*
  FNXC:ClusterOwnership 2026-11-23-08:25 (RUFU-929):
  `postgres:cluster-stop-declined` records one embedded-cluster shutdown that the stop
  decision REFUSED — the arm where a process that was allowed to signal a postmaster
  walked away and left it running. RUFU-929 is the reason the row exists: the 4 h 28 m
  outage produced 47 209 `FATAL: the database system is shutting down` lines and no row
  anywhere saying a process had decided to stop a cluster a survivor was still using, so
  both the failure and its fix were uncountable. A refusal is the correct answer often
  enough (an operator pinned `never`, another process holds the claim, the census could
  not be read) that it needs a durable surface, not a console line a repaint erases.

  Metadata is ids/counts/fixed enums/booleans and exactly these keys: `outcome` (fixed
  `declined` — an allowed stop writes no row of its own, its record is the on-disk last-stop
  file), `intent` (`shutdown` | `own-start-rollback`), `action` (`no-signal` |
  `detach-leave-running`), `reason` (the closed `ClusterStopReason` vocabulary), `mode` (the
  resolved operator stop mode), `claimState` (the closed claim-read vocabulary),
  `censusAvailable`, and when a census was read `reach`, `liveClientBackends`,
  `fusionClientBackends`, `ownershipProbeBackends`, plus `localClientsQuiesced` and
  `claimRetained`. `target` is `embedded-cluster:<port>` — the data-directory path is a path
  and never enters this row, which is why the port is the locator. No refusal sentence, no
  census text, no claim token, and no credential-bearing URL is representable here.

  Taskless by nature: the cluster lifecycle belongs to a process, not to a card, so `task_id`
  stays NULL and `agentId` is the synthetic `embedded-postgres` (never `system`, which
  authenticates real mutations). Emitted through the FN-9177 bounded core seam, so an absent,
  throwing, or hanging sink cannot delay or alter the shutdown it is reporting on — a refusal
  path that stalled on telemetry would be the same class of bug this card is fixing.
  */
  | "postgres:cluster-stop-declined"
  /*
  FNXC:BuildProvenance 2026-11-01-03:18 (RUFU-359):
  `build:provenance-stale` is emitted once per boot by `reportBuildProvenance` when the LOADED
  artifact is provably older than the HEAD of the Fusion workspace that owns it, i.e. the operator is
  running an old build. It is the machine-readable twin of the `[engine] build provenance: … STALE`
  boot line, written because a TUI repaint can erase the console line while the fact is still true.
  Metadata is ids/counts/timestamps only and exactly five keys: `bundleMtime`, `headSha`, `headTime`,
  `ageMs`, `commitsBehind` (an integer, or the literal `"unavailable"` when `rev-list` failed — never
  a fake `0`). `target` is the artifact BASENAME, never an absolute path. Remedy text is not metadata:
  the boot line owns the operator-action sentence, and the commit sha is an id, not prose. The row is
  written ONLY on `stale` — `fresh` and `unknown` (ownership unproven, stat failed, toplevel outside
  the verified root, git missing, HEAD unparseable) emit nothing at all, which is what lets a
  package-installed copy under a host project's repository stay row-free instead of warning about
  commits that are not Fusion's. Emitted through the FN-9177 bounded seam, so an absent, throwing, or
  hanging audit sink cannot delay or fail startup.
  */
  | "build:provenance-stale"
  /*
  FNXC:HeapCeilingObservability 2026-10-01-11:34 (RUFU-462):
  One row per boot of a dashboard process whose V8 heap ceiling nobody chose. On the host that motivated
  this event the board was OOM-killed 28 times at 3.90-4.03 GB under the supervisor while `/api/health`
  answered `ok` every time, because the process had been launched without `NODE_OPTIONS` and V8 therefore
  used its ~4.09 GB platform default; no surface named the ceiling, so the condition was only discoverable
  from a body count. Metadata is a byte count, a fixed three-value site enum, and one boolean:
  `{ heapLimitBytes, source, isV8Default }`. The raw `NODE_OPTIONS` string is launch-environment content
  and never enters the row — a connection string in that variable would otherwise be readable by anyone
  with query access to the audit store, and `source` names the SITE rather than its contents.
  Emitted through the FN-9177 bounded core seam, so an absent or hostile audit sink cannot alter boot.
  Deliberately OUTSIDE the curated delivery-pipeline catalogue, the same exclusion RUFU-279's `memory:*`
  trio carries: a process's memory ceiling is not a delivery-pipeline step, so `docs/run-audit.md`
  documents it in prose and keeps it out of the category tables that the catalogue's table-for-table
  lock-step guard compares against `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  */
  | "runtime:heap-ceiling"
  /*
  FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
  One row per distinct failed engine-start attempt the board process observed, mirrored from the
  durable per-project carrier `central.project_engine_start_failure` (written by the engine process
  that attempted the start). The event exists because a failed `engine.start()` used to be a warn
  line in the journal of the process that failed it, while every board surface answered "alive":
  this row is the countable mirror the board lanes could not read before. Metadata is
  ids/counts/fixed enums only and exactly these keys: `projectId`, `stage` (the closed
  `EngineStartFailureStage` vocabulary), `timedOut`, `failureCount`, `host`, `pid`. The failure
  MESSAGE is operator-facing prose stored on the carrier row and in the Mailbox `content`, and never
  enters this row. `agentId` is the synthetic `dashboard-engine-status`; `runId` is
  `project:engine-start-failed:<projectId>:<failedAt>`, which names the attempt without a path. A
  10-second status poll against a standing record collapses to one row per distinct
  `(projectId, failedAt)` per process via the notice seam's latch. Emitted through the FN-9177
  bounded core seam, so an absent, throwing, or hanging sink cannot alter the status read that
  observed it. Deliberately OUTSIDE the curated delivery-pipeline catalogue, the same exclusion
  `runtime:heap-ceiling` carries: a project engine that failed to start is not a delivery-pipeline
  step, so `docs/run-audit.md` documents it in prose and keeps it out of the category tables the
  catalogue's table-for-table lock-step guard compares.
  */
  | "project:engine-start-failed"
  /*
  FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
  One row per supervised dashboard child death, drained from the parent's pending-record file handoff
  by the next child boot (the supervisor parent holds no store and cannot write this row itself). On the
  motivating host the board died 28 times at 3.90-4.03 GB and no surface recorded ANY death: this row is
  the death record. Metadata is ids/counts/fixed enums/byte counts and exactly these keys: `pid`,
  `exitCode`, `signal`, `uptimeMs`, `restartCount`, `wasStopping`, `cause` (fixed
  `crash` | `startup-error` | `crash-loop-give-up` | `recycle`), `episodeId`, `childSample` (the
  pid-matched child self-report or null), `sampleRejection` (the fixed rejection vocabulary or null),
  and the three host-pressure byte counts/counters taken by the parent at record time. Unmeasured
  quantities are null, never 0. `agentId` is the synthetic `dashboard-supervisor` and `runId` is
  `dashboard:child-exit:<pid>:<recordedAt>`, which names the dead process without putting a path in the
  row. Emitted through the FN-9177 bounded core seam, so an absent or hostile sink cannot alter the
  drain or the boot. Deliberately OUTSIDE the curated delivery-pipeline catalogue, the same exclusion
  `runtime:heap-ceiling` carries: a child process death is not a delivery-pipeline step, so
  `docs/run-audit.md` documents it in prose and keeps it out of the category tables the catalogue's
  table-for-table lock-step guard compares.
  */
  | "dashboard:child-exit"
  /*
  FNXC:BoundedShutdown 2026-11-23-07:30 (RUFU-928):
  One row per engaged graceful-shutdown ceiling: the global budget expired, so the process recorded what
  was still outstanding and exited rather than waiting for a step that would not finish. The event exists
  because three production shutdowns on 2026-11-10 (22 min, >150 s, >90 s) each needed `SIGKILL` and none
  could name the step still running: the pending-step census was reachable only through
  `FUSION_DEBUG_SHUTDOWN`, a flag that must be set BEFORE the hang it would diagnose, so on a hang the
  evidence never existed. A ceiling is now unconditional and this row is its countable mirror.

  The AUTHORITATIVE record is the shutdown journal (`<rootDir>/.fusion/logs/shutdown-journal.jsonl`),
  written synchronously before the process leaves; this row is best-effort for two reasons and both are
  load-bearing. First, RUFU-453 buffers an accepted emit below the seam in a 25 ms coalescing window, so
  a row accepted by a process that is exiting may never reach disk - which is precisely why the journal is
  the record and this is the telemetry. Second, the ceiling path is synchronous by contract, so an emit
  that could delay it would be a ceiling the hung step can outrun.

  Metadata is the closed set `launchShape` (fixed enum `dashboard` | `dashboard-ui-only` | `serve` |
  `daemon`), `backendMode` (fixed enum `embedded` | `external`), `budgetMs`, `stepBudgetMs`, `elapsedMs`,
  `reason` (fixed enum `sigterm` | `sigint` | `restart` | `second-signal` | `supervisor-escalation` |
  `programmatic` — the last for a caller that asked for shutdown with no signal at all, which `serve` and
  `daemon` both have),
  `ceilingSource` (fixed enum `default` | `env`), `escalated` (boolean), and the counts and measurements
  `pendingStepCount`, `abandonedStepCount`, `completedStepCount`, `handleCount`, `sessions`,
  `auditSinkQueueDepth`, `heapUsedBytes`, `heapLimitBytes`. Fixed enums, booleans, counts and numeric
  measurements only - and deliberately NOT the step LABELS or the step-name LISTS that the journal does
  carry: run-audit metadata has no byte cap, so a row whose payload is a list of names is the one
  unbounded field in a record whose whole point is that it is written when the process can no longer
  afford unbounded work. The names belong to the byte-capped file, which is also the durable one. The
  heap figures are the opposite case - two fixed-width numbers that let a whole-host query answer "was a
  ceiling engaged by a process that was near its ceiling?" without reading a per-host file. Emitted
  through the FN-9177 bounded core seam, so an absent, throwing, or hanging sink cannot alter the exit it
  is reporting.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue, the same exclusion `runtime:heap-ceiling`
  carries: a process reaching the end of its own life is a process-lifecycle fact, not a delivery-pipeline
  step, and adding it there would lock its key set against a table it does not belong to. Documented as
  prose in `docs/run-audit.md` and in [docs/diagnostics.md](../../../docs/diagnostics.md).
  */
  | "runtime:shutdown-ceiling-engaged"
  /*
  FNXC:ProjectRuntimeOff 2026-11-07-15:56:
  One row per OPERATOR switch of a project's runtime unload switch (`settings.runtimeEnabled`), in
  both directions. The row exists because the switch has no live effect the operator can see: a
  project that silently does nothing is indistinguishable from a dead engine, and the UI badge only
  proves what the browser that set it believes. Metadata is the closed set `projectId`,
  `priorRuntimeEnabled`, `runtimeEnabled`, `source` (fixed enum `operator-api` | `operator-ui` |
  `settings-write`) — ids and fixed booleans/enums only. No project name, no reason text, no lane
  list, and it is emitted through the FN-9177 bounded core seam so an absent or hostile audit sink
  cannot fail the switch it reports. Deliberately OUTSIDE the curated delivery-pipeline catalogue,
  the same exclusion `runtime:heap-ceiling` carries: an operator unloading a project is not a
  delivery-pipeline step. See `docs/run-audit.md` → Project runtime unload.
  */
  | "project:runtime-toggled"
  /*
  FNXC:WorkspaceRenameAudit 2026-12-17-14:25 (RUFU-590):
  One row per COMPLETED governed workspace rename (`renameWorkspaceRoot`), emitted through the
  FN-9177 bounded core seam so an absent or hostile sink cannot fail the rename it reports.
  Metadata is ids, counts and fixed enums only — `projectId`, `outcome` (`renamed`), `mode`
  (`moved` | `reconciled`), `movedTaskCount`, `rebasedPointerCount`, `rebasedMappingCount`,
  `repairedWorktreeCount`, `postVerified`. Paths NEVER enter the row: the old/new roots are the
  operator's business and live in the action response, the CLI stdout, and the on-disk intent
  record. Deliberately OUTSIDE the curated delivery-pipeline catalogue (documented as prose in
  `docs/run-audit.md`): relocating a project root is not a delivery-pipeline step.
  */
  | "project:workspace-root-renamed"
  /*
  FNXC:TaskListReadProjectScope 2026-11-07-05:20 (RUFU-871 slice 2, staged):
  One row per violating READ SITE per 15-minute window when a task LIST read runs on a
  shared-PostgreSQL layer with no bound project — the shape that pulled other projects'
  task/log/steering strings into a one-project process (measured 84.6% of heap, 72 341 copies
  of one foreign sentence). The row is the enumeration the promotion to a hard refusal needs:
  until production traffic shows the violating call-site set empty or every site bound, the
  guard records instead of throwing, because a throw with an unmeasurable blast radius on a
  process that already gets watchdog-killed is a new outage class, not a diagnostic.
  Metadata is `{ reader, backendMode, enforcement }` — a code-site name, two fixed enums — and
  never a task id, row content, or payload text: the defect IS this read pulling other
  projects' content, so a diagnostic that copied it into the audit store would double the leak
  it reports. Emitted through the FN-9177 bounded core seam, so an absent, throwing, or
  hanging sink cannot alter the read it is reporting.
  Deliberately OUTSIDE the curated delivery-pipeline catalogue (RUFU-462's and RUFU-279's
  exclusion): a read-path diagnostic is not a delivery-pipeline step, so `docs/run-audit.md`
  documents it in prose and keeps it out of the tables locked to
  `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  */
  | "task:unbound-list-read"
  /*
  FNXC:ArtifactRetraction 2026-11-11-12:05 (RUFU-433):
  One row per artifact retraction and per operator restore, written at the ONE store seam that touches
  the tombstone columns (`retractArtifactImpl`), so the tool lane, the HTTP route, and the chat lane can
  neither double-emit nor skip it. The event exists because a retraction is deliberately invisible in the
  lifecycle: it moves no card, changes no gate verdict, and deletes nothing, so without this row the
  withdrawal of merge-grade evidence would leave no queryable trace at all — the artifact simply stops
  appearing, which is indistinguishable from it never having been registered.

  Metadata is the closed set `artifactId`, `outcome` (fixed enum `retracted` | `restored`), `actorType`
  (fixed enum `agent` | `user` | `system`), `reasonChars` (a count), and optional `taskId`. Ids, one
  count, and fixed enums only. The reason SENTENCE never enters metadata: it is operator prose and lives
  on the tombstone row and on the parent card's History line. An idempotent repeat (the same actor
  re-retracting) emits no row, because nothing changed.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue (RUFU-462's and RUFU-279's exclusion):
  an artifact registry correction is not a delivery-pipeline step, so `docs/run-audit.md` documents it in
  prose and keeps it out of the tables locked to `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  */
  | "artifact:retracted"
  /*
  FNXC:StashReadAuth 2026-11-12-20:09 (RUFU-994):
  One row per (Stash server, refusal code) per 15-minute window when a Stash memory READ could not be
  served. The event exists because a refused read was indistinguishable from an empty memory store: on
  the host that motivated it, reads drew `401 Missing Authorization header` 2 334 times while writes
  from the same process returned 201, and every read surface — per-turn recall, the proactive cue, the
  Review Read path — fails closed to `[]` / `""` / `false` by design, so the only surviving signal was
  a container log the operator had to grep by hand.

  Metadata is the closed set `endpoint` (fixed enum `keyword-search` | `semantic-search` | `recent-events`
  | `read` | `exists`), `code` (fixed enum `key-unresolved` | `refused-auth` | `refused-capability` |
  `refused-scope` | `rejected-request` | `timeout` | `no-connection` | `unreachable` | `malformed`), `keyResolved`
  (boolean), and `resultCount` (number). Nothing else: neither the key, nor the Stash URL (its userinfo
  can carry credentials and the audit store is readable by anything with query access — FN-9059's rule
  for remote URLs), nor the server's refusal sentence, which is why `target` is the fixed literal
  `stash-memory`. `no-match` — the honest empty answer — deliberately writes no row, so counts mean
  "refusals", not traffic.

  FNXC:StashTransportFailureCodes 2026-12-01-16:54 (RUFU-1160):
  Two reading corrections to this declaration, both of the same class the card fixes in code — a
  declaration that misstates a closed enum.
  1. `code` gains `timeout` (this transport's own bound expired) and `no-connection` (nothing answered
     the connection). `unreachable` remains, narrowed to "failed below the status layer, cause NOT
     attributable": it no longer claims the server is down. A row written BEFORE this card means "any
     transport failure, including a timeout", so a query spanning the split must not read pre-split
     `unreachable` rows as dead servers. No metadata key changed and the event name is unchanged.
  2. `endpoint` listed four ids while `STASH_READ_ENDPOINTS` shipped five — `recent-events`, the lane
     RUFU-1152 added for a query with no terms, was never declared here. A refusal on that lane was
     always writable; the declaration just did not admit it.

  Emitted through the FN-9177 bounded core seam, so an absent, throwing, rejecting, or never-settling
  sink cannot alter, delay, or fail the recall it reports.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue (RUFU-462's, RUFU-279's and RUFU-871's
  exclusion): a memory read diagnostic is not a delivery-pipeline step, so `docs/run-audit.md`
  documents it in prose and keeps it out of the tables locked to `DELIVERY_PIPELINE_RUN_AUDIT_EVENTS`.
  */
  | "memory:stash-read-refused"
  /*
  FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
  A Stash read that had to DROP rows because they belong to another Fusion project. Stash scopes its
  store by OWNER, so every project of one operator is one readable domain and the route honours no
  scope parameter (measured inert 2026-11-19); the client therefore verifies each row's identity and
  refuses what it cannot attribute. Without this event, a card whose recall was answered ONLY by
  foreign rows reported exactly what a card with an empty memory reports: nothing.

  Metadata is the closed set `outcome` (fixed enum `all-own` | `dropped-foreign` |
  `dropped-unidentified`), `matchedCount`, `ownCount`, `droppedForeignCount`,
  `droppedUnidentifiedCount`, `limit` — counts and one fixed class, nothing else. No Stash URL (its
  userinfo can carry credentials), no dropped row's `id`/`uri` or text, and deliberately no
  `endpoint`: the counts are taken after the keyword and semantic branches have been scoped, so an
  endpoint key would attribute a drop to a route we do not distinguish here.

  `all-own` writes NOTHING, the same rule RUFU-994 set for `ok`/`no-match`: a chat lane recalls every
  turn, and routine traffic would bury the drops this event exists to make countable.

  Declared in `@fusion/core` because the reader that emits it is core's memory layer (RUFU-259's
  placement), NOT the engine's `DatabaseMutationType`. Deliberately OUTSIDE the curated
  delivery-pipeline catalogue (RUFU-462's exclusion): a memory read diagnostic is not a
  delivery-pipeline step, so `docs/run-audit.md` documents it in prose.
  */
  | "memory:stash-read-scope"
  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  One row per launch that asked for a fixed port by name (`--port`, `-p`, `PORT`, or an `--interactive`
  choice) and could not have it. The event exists because the pre-existing behaviour was a successful boot:
  the bind failure was caught, `server.listen(0, host)` rebound to a random port, a warn line named nothing,
  and `/api/health` answered ok — so "my deploy took over port 4040" and "a second dashboard is now serving
  39217 against the same database" were the same observation. A refusal with no row would be the same hole
  one level up.

  Metadata is the closed set `port` (number), `host` (the bind interface), `portSource` (fixed enum
  `flag` | `env` | `prompt` | `default`), `holderPid` (the pid the OS socket table named, `null` when no tool
  answered), `stage` (fixed enum `probe` | `holding-page` | `listen`, which observation refused), and
  `outcome` (fixed enum `refused`). Never the holder's command line, a remote URL, or the refusal sentence —
  the sentence is on the card's startup error and in the process's stderr; the row answers "which port, which
  holder, which observation".

  Emitted through the FN-9177 bounded core seam, so an absent or hostile sink cannot alter the exit it
  reports. A refusal raised BEFORE the store opened writes no row by construction — that ordering is the
  point of the guard (no `store:open` provenance, no lanes), which is why `stage` exists: the absence of a
  row beside exit 87 plus a startup error line is the `probe` shape, and the row is the `listen` shape.
  Deliberately OUTSIDE the curated delivery-pipeline catalogue, the exclusion `runtime:heap-ceiling` carries.
  */
  | "dashboard:explicit-port-refused"
  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  One row per launch whose requested `--inspect` never bound. Node prints
  `Starting inspector on 127.0.0.1:9229 failed: address already in use` and continues with exit code 0 and
  NO auto-increment, so a debugging session that silently did not start looked exactly like a healthy boot.
  Detection keys on `inspector.url()`, never on a log scan. Metadata is `port`, `host`, `holderPid`, and
  `outcome: "refused"`.
  */
  | "dashboard:inspector-port-refused"
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  One row per process that asked to start engine lanes against a database whose engine claim another live
  process already holds. This is the row that makes the incident's shape queryable: two lane sets on one
  database produced no error anywhere, because each process health-checked its own listener. Metadata is
  `symbol` (the digest lease key — never `host:port/database`, which is a database identity an audit reader
  does not need), `role` (fixed enum `dashboard` | `serve` | `daemon`), `holderOwnerTaskId` (the
  `pid:<pid>:<role>` owner string the lease row carries, `null` when the lease backend could not answer), and
  `outcome: "refused"`. Hostile sinks cannot alter the refusal: the lease, not the row, decides it.
  */
  | "engine:database-claim-refused"
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  One row per launch that took the operator-opt-out (`--allow-multiple-engines` or
  `FUSION_ALLOW_MULTIPLE_ENGINES=1`) and started lanes beside another owner. The waiver has no visible
  effect on a board that is already serving ok, so without this row "I knew what I was doing" and "two engine
  owners collided by accident" are indistinguishable after the fact. Metadata is `symbol`, `role`,
  `source` (fixed enum `flag` | `env`), and `outcome: "waived"`.
  */
  | "engine:database-claim-waived"
  /*
  FNXC:DatabaseEngineClaim 2026-12-19-07:48 (RUFU-1200):
  One row per runtime engine-claim loss episode, emitted by the CLI guard after a renewal verdict
  proves the process no longer holds the database claim. Metadata is the closed set `symbol`, `role`,
  `outcome` (`lost-to-foreign-owner` | `lapsed-reacquired` | `lease-unaskable`),
  `consecutiveUnrenewedRenewals`, `holderOwnerTaskId`, `leaseMs`, `renewMs`, and `lanesStopped`.
  Never a connection string, parsed URL, host name, error message, or error class: `symbol` is already
  a sha256 digest and the holder is the pid-qualified owner string or null. The row is best-effort and
  never delays or changes the lane disposition. Deliberately OUTSIDE the curated catalogue; documented
  as prose in docs/run-audit.md.
  */
  | "engine:database-claim-lost"
  /*
  FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
  One row each time built-in role provisioning CREATES a new row to own a role. The row exists because
  the creation was previously invisible: saneca accumulated ~80 agents named across the five built-in roles
  in ~15 same-name batches over four days (measured 2026-10-16) and a run-audit query over that window for
  agent creation returned NOTHING, and no engine log line mentioned it — so the board and the audit store
  both read healthy for eight weeks while a project grew a second and third and fourteenth copy of each
  built-in identity. Metadata is ids/counts/fixed enums only: `path` (`workflow-role` | `memory-keeper`),
  `role`, `agentId`, `ownershipSource` (`created`), and the three same-name counts `sameNameRowCount`,
  `sameNameNonEphemeralCount`, `sameNameWithoutOwnershipCount` — the counts are what distinguish a first
  provisioning on a fresh project from a duplicate set appearing. Display names, error prose, and metadata
  JSON never enter the row. Emitted through the FN-9177 bounded core seam AFTER the provisioning advisory-xact
  transaction has settled: `recordRunAuditEvent(layer, …)` opens its own second pooled connection, which is
  the exhaustion FN-8764 removed, while writing INTO that transaction would let a refused audit insert roll
  back the ownership writes. Consequence accepted on the record: the row is not atomic with the create.
  Deliberately OUTSIDE the curated delivery-pipeline catalogue — `docs/run-audit.md` carries it as prose, the
  same exclusion `memory:stash-read-refused` and `runtime:heap-ceiling` carry, because the curated table is
  typed against the engine's `DatabaseMutationType` and a core-emitted diagnostic cannot be declared there.
  */
  | "agent:builtin-provisioned"
  /*
  FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
  One row for every built-in ownership decision that was NOT a plain create: a demoted same-named row
  re-adopted as the owner, a role whose same-named row belongs to the operator and was therefore refused,
  a duplicate provenance owner demoted, or a whole provisioning path that degraded. This is the half that
  makes "where did these 80 agents come from?" answerable, because the incident's mechanism was the store's
  OWN demotion step deleting the two metadata keys that the next init used to decide ownership — a one-way
  strip that left the demoted row permanently unfindable and made the following init create a fresh set.
  Metadata is ids/counts/fixed enums only: `path`, `role`, `outcome` (`re-adopted` | `refused-operator-owned`
  | `demoted-duplicate` | `provisioning-refused`), and as applicable `ownerAgentId`, `agentId`,
  `ownershipSource: "re-adopted"`, and the three same-name counts. `outcome: "re-adopted"` proves the heal
  happened without creating a row; `refused-operator-owned` proves an operator's own agent was neither
  adopted nor duplicated. Bounded seam, emitted after the locking transaction, curated-catalogue exclusion,
  and the non-atomicity trade-off are exactly as documented on `agent:builtin-provisioned` above.
  */
  | "agent:builtin-ownership-repair"
  /*
  FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
  One row per dispatch-contention episode: a heartbeat wake arrived while the agent's lane was
  provably live, and the named ceiling (`agent.runtimeConfig.maxConcurrentRuns`) decided its fate.
  `outcome: "refused"` means the wake handed the live run's identity back and opened nothing; `outcome:
  "overlap-admitted"` means a raised ceiling admitted a second dispatch — overlaps become countable,
  never silent. Metadata is a closed set of ids/counts/fixed enums only: `outcome`, `ceiling`,
  `liveDispatchCount`, optional `liveRunId`, optional `refusedSource` (the invocation-source enum of
  the refused wake), `overlapAgeBucket` (fixed age band of the live run at the decision, `unknown`
  when the row could not be read), optional `overlapVerdict` (the closed ownership-verdict kind),
  `storeReadOutcome`, and `contentionCount` describing the episode's first sample. Error prose, run
  rows, and agent names never enter the row. Deliberately OUTSIDE the curated delivery-pipeline
  catalogue — documented as prose in docs/run-audit.md, the same exclusion the memory and runtime
  diagnostics carry. Emitted through the FN-9175 bounded seam with per-(agent, outcome) episode
  dedupe mirroring `agent:assignment-wake-suppressed`, so a sustained contention never floods the
  store at wake cadence.
  */
  | "agent:heartbeat-dispatch-contention"
  /*
  FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
  One row for a vitest kill that went out while process attribution was NOT in force. RUFU-760 made
  the probe drop a candidate only on positive proof of foreignness, and kept the fail-open direction
  deliberately — an unreadable cwd is not evidence of foreign ownership, so it stays killable. Where
  the proc table cannot be read at all (no procfs on macOS, a restricted container, Windows' early
  return) that fail-open direction means the set the SIGKILL covered is the whole machine, the
  pre-attribution shape. The row makes "how often did we kill machine-wide?" a query instead of a
  guess, on the only path where the operator has no cheaper way to find out than afterwards.

  Metadata is exactly five keys: `source` (fixed enum `dashboard-kill` | `tui-kill` | `tui-auto-kill`
  — which surface pressed the button, including the surface that killed with no button pressed at
  all), `state` (the four-value `VitestAttributionState`, always one of the three degraded values —
  an attributed kill writes NO row), `killedCount`, `candidateCount`, `unattributedCount`. Counts
  describe the FIRST kill of a bound window, not a total: folding a fluctuating count into wait
  identity would make every kill of a sustained episode a new row, the RUFU-442 trap. No pids, no
  cwds, no paths, no error text — the cwd of a spared process is another project's directory and
  belongs in the engine log, never in a store readable by anything with query access.

  Bounded to one row per `(source, state)` per 15-minute refresh floor, per process: the TUI and the
  dashboard each hold their own window, exactly as RUFU-462's per-pid writer does. Emitted through
  the FN-9177 bounded core seam (core, not engine, because this row has both dashboard and CLI
  callers and core cannot import engine), so an absent, throwing, rejecting, hanging or
  late-settling sink cannot alter, delay, or fail the kill it reports.

  Deliberately OUTSIDE the curated delivery-pipeline catalogue, the exclusion
  `runtime:heap-ceiling` carries: a kill-scope diagnostic is not a delivery-pipeline step, and the
  curated table is typed against the engine's `DatabaseMutationType`, which a core-emitted
  diagnostic cannot be declared into. `docs/run-audit.md` therefore carries it as prose, never as a
  `| \`event\` |` table row — `run-audit-catalogue.test.ts` scrapes exactly that row shape.
  */
  | "process:vitest-attribution-unavailable"
  | (string & {});

/** Input for recording a run-audit event. */
export interface RunAuditEventInput {
  /** ISO-8601 timestamp when the event occurred. Defaults to current time if not provided. */
  timestamp?: string;
  /** Task ID associated with this event (if applicable). */
  taskId?: string;
  /** Agent ID that performed the mutation. */
  agentId: string;
  /** Heartbeat run ID that initiated this mutation. */
  runId: string;
  /** The domain/category of the mutation. */
  domain: RunAuditDomain;
  /** Type of mutation (for example "task:update", "task:move", "task:handoff", "task:handoff-invariant-violation", "mergeQueue:enqueue", "git:commit", or "file:write"). */
  mutationType: RunAuditMutationType;
  /** Target of the mutation (e.g., task ID, file path, branch name). */
  target: string;
  /** Optional structured metadata about the mutation (compact, actionable data). */
  metadata?: Record<string, unknown>;
}

/** A persisted run-audit event record. */
export interface RunAuditEvent {
  /** Unique event identifier */
  id: string;
  /** ISO-8601 timestamp when the event occurred */
  timestamp: string;
  /** Task ID associated with this event (if applicable) */
  taskId?: string;
  /** Agent ID that performed the mutation */
  agentId: string;
  /** Heartbeat run ID that initiated this mutation */
  runId: string;
  /*
  FNXC:RunAuditRunIdCap 2026-11-24-20:35 (RUFU-881):
  True when `runId` is a truncated view of a longer stored value. PostgreSQL defines `char_length` in
  characters, the same unit the cap is stated in, so this is a measurement of the stored row, not an
  inference from the returned value's length - which cannot tell a cap-length id that was truncated from a
  cap-length id that was always that long.
  Present only on reads that project it (the async PostgreSQL path); a reader that gets `undefined` is
  reading a store that has never seen an over-long id, which is exactly what the dashboard's "no over-long
  run ids on this board" claim needs to be able to say.
  */
  runIdTruncated?: boolean;
  /** The domain/category of the mutation */
  domain: RunAuditDomain;
  /** Type of mutation (e.g., "task:update", "git:commit", "file:write") */
  mutationType: RunAuditMutationType;
  /** Target of the mutation (e.g., task ID, file path, branch name) */
  target: string;
  /** Optional structured metadata about the mutation */
  metadata?: Record<string, unknown>;
}

/** Filter options for querying run-audit events. */
export interface RunAuditEventFilter {
  /*
  FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881):
  `runId` matches the STORED column with equality, and the read projection does not change that - it bounds
  what comes back, not what a WHERE clause sees. The consequence a caller must know: once the neutraliser has
  shortened a historical row, an exact query for that row's original long id stops matching it. That is not a
  regression to paper over by prefix matching - prefix matching would silently widen every other caller's
  filter - it is the point: the long id no longer exists, and the substitutes that keep working are `taskId`,
  the timestamp range, any `metadata` field, and `metadata.runIdFingerprint`, which is exactly the 16 hex
  characters of the original id's SHA-256 that `applyRunAuditRunIdCap` records at neutralisation time.
  */
  /** Filter by heartbeat run ID (exact match on the stored value - see the note above). */
  runId?: string;
  /** Filter by task ID. */
  taskId?: string;
  /** Filter by agent ID. */
  agentId?: string;
  /** Filter by domain. */
  domain?: RunAuditDomain;
  /** Filter by mutation type. */
  mutationType?: RunAuditMutationType;
  /** Start of time range (inclusive). */
  startTime?: string;
  /** End of time range (inclusive). */
  endTime?: string;
  /** Maximum number of events to return. */
  limit?: number;
  /*
  FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
  Optional partial-result marker channel. The three bounded audit readers (queryRunAuditEvents,
  getActivityLog, getInReviewDurationEvents) apply AUDIT_READER_ROW_CAP in SQL whenever the caller
  asks for nothing or more than the cap; a caller that passes this listener receives the marker
  describing what was capped. The array return shape is unchanged - the marker is a side channel so
  shipped consumers (metrics routes, Command Center) keep answering byte-identically.
  */
  partialResultListener?: AuditReadPartialResultListener;
}

/*
FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
The partial-result marker a bounded audit reader reports to a caller that asked for more than the cap.

`capped` says the applied SQL limit was the cap (the caller requested unbounded or over-cap rows); it does
NOT claim the result is partial. `truncated` is the proof: the reader fetched cap+1 rows in the SAME
projected SELECT (never a second one - the read-surface ratchet forbids it) and more matching rows existed
beyond the cap. A caller that needs to know whether a number is complete reads `truncated`, never
`rowCount === cap`, which cannot tell a full page from a capped one.
*/
export interface AuditReadPartialMarker {
  /** The applied SQL limit was AUDIT_READER_ROW_CAP because the caller requested unbounded or over-cap rows. */
  capped: boolean;
  /** More matching rows existed beyond the cap (proven by the cap+1 fetch); false when the caller's own limit was below the cap. */
  truncated: boolean;
  /** The row cap that was applied. */
  cap: number;
  /** Rows actually returned (never exceeds the cap). */
  rowCount: number;
}

/** Listener shape for the partial-result marker; invoked at most once per bounded read. */
export type AuditReadPartialResultListener = (marker: AuditReadPartialMarker) => void;

